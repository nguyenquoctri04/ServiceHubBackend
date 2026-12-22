import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  ComplianceEventPatterns,
  OutboxService,
  RedisService,
  releaseRedisLock,
  tryAcquireRedisLock,
} from '@app/common';

export interface ExpiryScanResult {
  scanned: number;
  expiringWarned: number;
  expiredLocked: number;
}

@Injectable()
export class LegalDocumentExpiryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LegalDocumentExpiryWorker.name);
  private startupTimer?: NodeJS.Timeout;
  private scanTimer?: NodeJS.Timeout;
  private isScanning = false;
  private readonly processedToday = new Set<string>();
  private lastScanDate?: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxService: OutboxService,
    @Optional() private readonly redisService?: RedisService,
  ) { }

  onModuleInit() {
    // 1. Chạy lần đầu sau 15 giây khởi động
    this.startupTimer = setTimeout(() => {
      void this.scanAndProcessLegalDocuments();
    }, 15 * 1000);
    this.startupTimer.unref();

    // 2. Định kỳ lặp lại mỗi 60 phút
    const intervalMs = parseInt(process.env.LEGAL_DOC_SCAN_INTERVAL_MS || String(60 * 60 * 1000), 10);
    this.scanTimer = setInterval(() => {
      void this.scanAndProcessLegalDocuments();
    }, intervalMs);
    this.scanTimer.unref();

    this.logger.log(`LegalDocumentExpiryWorker đã khởi động (Quét định kỳ mỗi ${intervalMs / 1000}s)`);
  }

  onModuleDestroy() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = undefined;
    }
  }

  private async tryAcquireDistributedLock(lockKey: string, ttlSeconds: number): Promise<string | null> {
    return tryAcquireRedisLock(this.redisService, lockKey, ttlSeconds);
  }

  private async releaseDistributedLock(lockKey: string, token: string | null): Promise<void> {
    return releaseRedisLock(this.redisService, lockKey, token);
  }

  /**
   * Quét toàn bộ giấy tờ pháp lý đã VERIFIED của các Provider (cursor-paginated)
   * Phân loại:
   * 1. Hết hạn (expiryDate <= now) -> Bắn event compliance.document_expired.v1 sang contract-service
   * 2. Sắp hết hạn (0 < daysRemaining <= 30) -> Bắn event compliance.document_expiring.v1 sang contract-service
   */
  async scanAndProcessLegalDocuments(): Promise<ExpiryScanResult> {
    if (this.isScanning) {
      this.logger.debug('Scan đang chạy, bỏ qua lần lặp này.');
      return { scanned: 0, expiringWarned: 0, expiredLocked: 0 };
    }

    const lockKey = 'sh:lock:legal-doc-expiry:scan';
    const lockToken = await this.tryAcquireDistributedLock(lockKey, 120);
    if (!lockToken) {
      return { scanned: 0, expiringWarned: 0, expiredLocked: 0 };
    }

    this.isScanning = true;
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);

    // Reset bộ nhớ đệm chống trùng lặp khi bước sang ngày mới
    if (this.lastScanDate !== todayStr) {
      this.processedToday.clear();
      this.lastScanDate = todayStr;
    }

    const result: ExpiryScanResult = {
      scanned: 0,
      expiringWarned: 0,
      expiredLocked: 0,
    };

    try {
      const BATCH_SIZE = 200;
      const MAX_DOCS_PER_RUN = 5000;
      let cursor: string | undefined = undefined;
      let fetchedCount = 0;
      const latestDocsMap = new Map<string, any>();

      const docTimestamp = (d: any) =>
        new Date(d.issueDate || d.createdAt || 0).getTime();

      while (fetchedCount < MAX_DOCS_PER_RUN) {
        const queryOptions: any = {
          where: {
            verificationStatus: 'VERIFIED',
            expiryDate: { not: null },
            provider: {
              status: 'ACTIVE',
            },
          },
          include: {
            provider: {
              select: {
                id: true,
                providerName: true,
                status: true,
              },
            },
          },
          take: BATCH_SIZE,
          orderBy: { id: 'asc' },
        };

        if (cursor) {
          queryOptions.skip = 1;
          queryOptions.cursor = { id: cursor };
        }

        const batch = await this.prisma.providerLegalDocument.findMany(queryOptions);
        if (!batch || batch.length === 0) break;

        fetchedCount += batch.length;
        for (const doc of batch) {
          const groupKey = `${doc.providerId}_${doc.documentType}`;
          const existing = latestDocsMap.get(groupKey);
          if (!existing || docTimestamp(doc) > docTimestamp(existing)) {
            latestDocsMap.set(groupKey, doc);
          }
        }

        cursor = batch[batch.length - 1].id;
        if (batch.length < BATCH_SIZE) break;
      }

      const activeDocuments = Array.from(latestDocsMap.values());
      result.scanned = activeDocuments.length;

      for (const doc of activeDocuments) {
        if (!doc.expiryDate) continue;

        const expiryTime = new Date(doc.expiryDate).getTime();
        const diffMs = expiryTime - now.getTime();
        const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

        if (diffDays <= 0) {
          // TRƯỜNG HỢP 1: Giấy tờ ĐÃ HẾT HẠN
          const dedupeKey = `expired_${doc.id}_${todayStr}`;
          if (!this.processedToday.has(dedupeKey)) {
            await this.prisma.$transaction(async (tx) => {
              const idempotencyKey = `identity:document-expired:${doc.id}:${doc.expiryDate.toISOString().slice(0, 10)}`;
              const existing = await tx.outboxMessage.findFirst({
                where: { messageKind: 'EVENT', messageType: ComplianceEventPatterns.DOCUMENT_EXPIRED, idempotencyKey },
                select: { id: true },
              });
              if (existing) return;

              const updatedDocument = await tx.providerLegalDocument.update({
                where: { id: doc.id },
                data: { revision: { increment: 1 } },
                select: { revision: true },
              });
              await this.outboxService.publishLocal(tx, {
                aggregateType: 'ProviderLegalDocument',
                aggregateId: doc.id,
                aggregateRevision: updatedDocument.revision,
                orderingKey: doc.providerId,
                subject: `expiry:${doc.id}:${doc.expiryDate.toISOString().slice(0, 10)}:expired`,
                idempotencyKey,
                eventType: ComplianceEventPatterns.DOCUMENT_EXPIRED,
                payload: {
                providerId: doc.providerId,
                providerName: doc.provider?.providerName || 'N/A',
                documentId: doc.id,
                documentType: doc.documentType,
                documentName: doc.documentName || doc.documentType,
                documentNumber: doc.documentNumber || 'N/A',
                expiryDate: doc.expiryDate.toISOString(),
                daysExpired: Math.abs(diffDays),
                },
              });
            });
            this.processedToday.add(dedupeKey);
            this.logger.warn(
              `[LegalDocumentExpiry] Phát hiện giấy tờ hết hạn: Provider ${doc.providerId} (${doc.documentType} - Số: ${doc.documentNumber}). Đã bắn event ${ComplianceEventPatterns.DOCUMENT_EXPIRED}`,
            );
            result.expiredLocked++;
          }
        } else if (diffDays <= 30) {
          // TRƯỜNG HỢP 2: Giấy tờ SẮP HẾT HẠN (trong vòng 30 ngày)
          const dedupeKey = `expiring_${doc.id}_${todayStr}`;
          if (!this.processedToday.has(dedupeKey)) {
            await this.prisma.$transaction(async (tx) => {
              const idempotencyKey = `identity:document-expiring:${doc.id}:${doc.expiryDate.toISOString().slice(0, 10)}:${diffDays}`;
              const existing = await tx.outboxMessage.findFirst({
                where: { messageKind: 'EVENT', messageType: ComplianceEventPatterns.DOCUMENT_EXPIRING, idempotencyKey },
                select: { id: true },
              });
              if (existing) return;

              const updatedDocument = await tx.providerLegalDocument.update({
                where: { id: doc.id },
                data: { revision: { increment: 1 } },
                select: { revision: true },
              });
              await this.outboxService.publishLocal(tx, {
                aggregateType: 'ProviderLegalDocument',
                aggregateId: doc.id,
                aggregateRevision: updatedDocument.revision,
                orderingKey: doc.providerId,
                subject: `expiry:${doc.id}:${doc.expiryDate.toISOString().slice(0, 10)}:warn:${diffDays}`,
                idempotencyKey,
                eventType: ComplianceEventPatterns.DOCUMENT_EXPIRING,
                payload: {
                providerId: doc.providerId,
                providerName: doc.provider?.providerName || 'N/A',
                documentId: doc.id,
                documentType: doc.documentType,
                documentName: doc.documentName || doc.documentType,
                documentNumber: doc.documentNumber || 'N/A',
                expiryDate: doc.expiryDate.toISOString(),
                daysRemaining: diffDays,
                },
              });
            });
            this.processedToday.add(dedupeKey);
            this.logger.log(
              `[LegalDocumentExpiry] Giấy tờ sắp hết hạn sau ${diffDays} ngày: Provider ${doc.providerId} (${doc.documentType}). Đã bắn event ${ComplianceEventPatterns.DOCUMENT_EXPIRING}`,
            );
            result.expiringWarned++;
          }
        }
      }

      this.logger.log(
        `[LegalDocumentExpiry] Quét hoàn tất: ${result.scanned} giấy tờ, ${result.expiringWarned} cảnh báo sắp hết hạn, ${result.expiredLocked} phát hiện đã hết hạn.`,
      );
    } catch (err: any) {
      this.logger.error(`[LegalDocumentExpiry] Lỗi trong quá trình quét: ${err?.message || err}`);
    } finally {
      this.isScanning = false;
      await this.releaseDistributedLock(lockKey, lockToken);
    }

    return result;
  }
}
