import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Inject } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { PrismaService } from '../prisma/prisma.service';
import { ComplianceEventPatterns } from '@app/common';

export interface ExpiryScanResult {
  scanned: number;
  expiringWarned: number;
  expiredLocked: number;
}

@Injectable()
export class LegalDocumentExpiryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LegalDocumentExpiryWorker.name);
  private scanTimer?: NodeJS.Timeout;
  private isScanning = false;
  private readonly processedToday = new Set<string>();
  private lastScanDate?: string;

  constructor(
    private readonly prisma: PrismaService,
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
  ) {}

  onModuleInit() {
    // 1. Chạy lần đầu sau 15 giây khởi động
    setTimeout(() => {
      void this.scanAndProcessLegalDocuments();
    }, 15 * 1000);

    // 2. Định kỳ lặp lại mỗi 60 phút
    const intervalMs = parseInt(process.env.LEGAL_DOC_SCAN_INTERVAL_MS || String(60 * 60 * 1000), 10);
    this.scanTimer = setInterval(() => {
      void this.scanAndProcessLegalDocuments();
    }, intervalMs);
    this.scanTimer.unref();

    this.logger.log(`LegalDocumentExpiryWorker đã khởi động (Quét định kỳ mỗi ${intervalMs / 1000}s)`);
  }

  onModuleDestroy() {
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
    }
  }

  /**
   * Quét toàn bộ giấy tờ pháp lý đã VERIFIED của các Provider
   * Phân loại:
   * 1. Hết hạn (expiryDate <= now) -> Bắn event compliance.document_expired.v1 sang contract-service
   * 2. Sắp hết hạn (0 < daysRemaining <= 30) -> Bắn event compliance.document_expiring.v1 sang contract-service
   */
  async scanAndProcessLegalDocuments(): Promise<ExpiryScanResult> {
    if (this.isScanning) {
      this.logger.debug('Scan đang chạy, bỏ qua lần lặp này.');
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
      const documents = await this.prisma.providerLegalDocument.findMany({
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
        orderBy: [
          { issueDate: 'desc' },
          { createdAt: 'desc' },
        ],
      });

      // Lọc lấy bản ghi mới nhất cho mỗi cặp (providerId, documentType).
      // Tránh trường hợp giấy tờ cũ trong lịch sử đã hết hạn kích hoạt cảnh báo sai
      // khi Provider đã nộp và được duyệt giấy tờ mới gia hạn cùng loại.
      const latestDocsMap = new Map<string, typeof documents[0]>();
      for (const doc of documents) {
        const groupKey = `${doc.providerId}_${doc.documentType}`;
        if (!latestDocsMap.has(groupKey)) {
          latestDocsMap.set(groupKey, doc);
        }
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
            this.processedToday.add(dedupeKey);

            const payload = {
              id: `exp_${doc.id}_${todayStr}`,
              eventType: ComplianceEventPatterns.DOCUMENT_EXPIRED,
              source: 'identity-service',
              orderingKey: doc.providerId,
              timestamp: now.toISOString(),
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
            };

            this.contractClient.emit(ComplianceEventPatterns.DOCUMENT_EXPIRED, payload);
            this.logger.warn(
              `[LegalDocumentExpiry] Phát hiện giấy tờ hết hạn: Provider ${doc.providerId} (${doc.documentType} - Số: ${doc.documentNumber}). Đã bắn event ${ComplianceEventPatterns.DOCUMENT_EXPIRED}`,
            );
            result.expiredLocked++;
          }
        } else if (diffDays <= 30) {
          // TRƯỜNG HỢP 2: Giấy tờ SẮP HẾT HẠN (trong vòng 30 ngày)
          const dedupeKey = `expiring_${doc.id}_${todayStr}`;
          if (!this.processedToday.has(dedupeKey)) {
            this.processedToday.add(dedupeKey);

            const payload = {
              id: `warn_${doc.id}_${todayStr}`,
              eventType: ComplianceEventPatterns.DOCUMENT_EXPIRING,
              source: 'identity-service',
              orderingKey: doc.providerId,
              timestamp: now.toISOString(),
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
            };

            this.contractClient.emit(ComplianceEventPatterns.DOCUMENT_EXPIRING, payload);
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
    }

    return result;
  }
}
