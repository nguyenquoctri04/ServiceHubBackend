import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Inject, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { PrismaService } from '../prisma/prisma.service';
import {
  ReliabilityRetentionService,
  OutboxService,
  BillingEventPatterns,
  ProviderContractPatterns,
  SecureRpcService,
  RedisService,
  tryAcquireRedisLock,
  releaseRedisLock,
} from '@app/common';

@Injectable()
export class BillingMaintenanceWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingMaintenanceWorker.name);
  private purgeTimer?: NodeJS.Timeout;
  private reconcileStartupTimer?: NodeJS.Timeout;
  private reconcileTimer?: NodeJS.Timeout;
  private overdueStartupTimer?: NodeJS.Timeout;
  private overdueTimer?: NodeJS.Timeout;
  private isPurging = false;
  private isReconciling = false;
  private isCheckingOverdue = false;
  private lastPurgeDate?: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly retentionService: ReliabilityRetentionService,
    private readonly outboxService: OutboxService,
    private readonly secureRpc: SecureRpcService,
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  onModuleInit() {
    // 1. Kiểm tra dọn dẹp định kỳ mỗi 60 phút (thực thi lúc 02:00)
    this.purgeTimer = setInterval(() => {
      void this.checkAndPurge();
    }, 60 * 60 * 1000);
    this.purgeTimer.unref();

    // 2. Chạy đối soát chéo mỗi 30 phút (lần đầu sau 1 phút khởi động)
    this.reconcileStartupTimer = setTimeout(() => {
      void this.reconcileStaleInvoices();
    }, 60 * 1000);
    this.reconcileStartupTimer.unref();

    this.reconcileTimer = setInterval(() => {
      void this.reconcileStaleInvoices();
    }, 30 * 60 * 1000);
    this.reconcileTimer.unref();

    // 3. Quét và cập nhật hóa đơn quá hạn mỗi 15 phút (lần đầu sau 30 giây khởi động)
    this.overdueStartupTimer = setTimeout(() => {
      void this.markOverdueInvoices();
    }, 30 * 1000);
    this.overdueStartupTimer.unref();

    this.overdueTimer = setInterval(() => {
      void this.markOverdueInvoices();
    }, 15 * 60 * 1000);
    this.overdueTimer.unref();

    this.logger.log(
      'BillingMaintenanceWorker đã khởi động (Retention: hàng ngày lúc 02:00, Reconciliation: 30m/lần, OverdueCheck: 15m/lần)',
    );
  }

  onModuleDestroy() {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    if (this.reconcileStartupTimer) clearTimeout(this.reconcileStartupTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.overdueStartupTimer) clearTimeout(this.overdueStartupTimer);
    if (this.overdueTimer) clearInterval(this.overdueTimer);
  }

  private async tryAcquireDistributedLock(lockKey: string, ttlSeconds: number): Promise<string | null> {
    return tryAcquireRedisLock(this.redisService, lockKey, ttlSeconds);
  }

  private async releaseDistributedLock(lockKey: string, token: string | null): Promise<void> {
    return releaseRedisLock(this.redisService, lockKey, token);
  }

  /**
   * Kiểm tra và thực thi dọn dẹp lúc 02:00 sáng hàng ngày
   */
  async checkAndPurge() {
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    const currentHour = now.getHours();

    // Chạy khi đến khung giờ 2 AM và hôm nay chưa chạy
    if (currentHour === 2 && this.lastPurgeDate !== todayStr) {
      if (this.isPurging) return;
      this.isPurging = true;
      try {
        this.logger.log('[Retention] Bắt đầu dọn dẹp định kỳ 02:00 Outbox và Inbox cũ > 7 ngày...');
        const result = await this.retentionService.purgeOldRecords(this.prisma, {
          olderThanDays: 7,
          batchSize: 1000,
        });
        this.lastPurgeDate = todayStr;
        this.logger.log(`[Retention] Dọn dẹp hoàn tất: ${result.purgedOutbox} Outbox, ${result.purgedInbox} Inbox.`);
      } catch (err: any) {
        this.logger.error(`[Retention] Lỗi dọn dẹp: ${err?.message || err}`);
      } finally {
        this.isPurging = false;
      }
    }
  }

  /**
   * P-7: Đối soát chéo các hóa đơn PAID nhưng hợp đồng chưa ACTIVE sau 15 phút.
   * Xử lý theo vòng lặp cursor batching (BATCH_SIZE = 50, MAX_ITEMS_PER_RUN = 500)
   * để không bị kẹt ở 50 bản ghi đầu tiên khi có backlog lớn.
   */
  async reconcileStaleInvoices() {
    if (this.isReconciling) return;
    this.isReconciling = true;

    try {
      const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
      const BATCH_SIZE = 50;
      const MAX_ITEMS_PER_RUN = 500;
      let cursor: string | undefined = undefined;
      let totalProcessed = 0;
      const contractCache = new Map<string, any>();

      while (totalProcessed < MAX_ITEMS_PER_RUN) {
        const queryOptions: any = {
          where: {
            status: 'PAID',
            contractId: { not: null },
            updatedAt: { lt: fifteenMinutesAgo },
          },
          take: BATCH_SIZE,
          orderBy: { id: 'asc' },
        };

        if (cursor) {
          queryOptions.skip = 1;
          queryOptions.cursor = { id: cursor };
        }

        const staleInvoices = await this.prisma.invoice.findMany(queryOptions);

        if (!staleInvoices || staleInvoices.length === 0) break;

        this.logger.log(
          `[Reconciliation] Quét thấy batch ${staleInvoices.length} hóa đơn PAID cần đối soát (Tổng đã duyệt: ${totalProcessed}).`,
        );

        for (const invoice of staleInvoices) {
          totalProcessed++;
          if (!invoice.contractId) continue;

          try {
            const cacheKey = `${invoice.providerId}:${invoice.contractId}`;
            let contract: any;
            if (contractCache.has(cacheKey)) {
              contract = contractCache.get(cacheKey);
            } else {
              contract = await this.secureRpc.send<any>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND_ONE },
                { providerId: invoice.providerId, contractId: invoice.contractId },
                5000,
              );
              contractCache.set(cacheKey, contract ?? null);
            }

            if (contract && (contract.status === 'PENDING_PAYMENT' || contract.status === 'PENDING_SIGNATURE')) {
              this.logger.warn(
                `[Reconciliation] Hóa đơn ${invoice.invoiceNumber} (${invoice.id}) đã PAID nhưng hợp đồng ${contract.contractNumber} vẫn ở trạng thái ${contract.status}. Tiến hành tự phục hồi qua Outbox...`,
              );

              await this.prisma.$transaction(async (tx) => {
                const nextRevision = (invoice.revision || 1) + 1;
                await tx.invoice.update({
                  where: { id: invoice.id },
                  data: { revision: nextRevision, updatedAt: new Date() },
                });

                await this.outboxService.publishLocal(tx, {
                  aggregateType: 'Invoice',
                  aggregateId: invoice.id,
                  aggregateRevision: nextRevision,
                  orderingKey: invoice.contractId || invoice.id,
                  eventType: BillingEventPatterns.INVOICE_PAID,
                  payload: {
                    invoiceId: invoice.id,
                    contractId: invoice.contractId,
                    customerId: invoice.customerId,
                    providerId: invoice.providerId,
                    amount: Number(invoice.total),
                    paidAt: invoice.updatedAt.toISOString(),
                    reconciled: true,
                  },
                });
              });

              this.logger.log(`[Reconciliation] Đã phát lại sự kiện INVOICE_PAID cho hợp đồng ${invoice.contractId}.`);
            }
          } catch (itemErr: any) {
            this.logger.warn(`[Reconciliation] Không thể đối soát hóa đơn ${invoice.id}: ${itemErr?.message || itemErr}`);
          }
        }

        cursor = staleInvoices[staleInvoices.length - 1].id;
        if (staleInvoices.length < BATCH_SIZE) break;
      }
    } catch (error: any) {
      this.logger.error(`[Reconciliation] Lỗi trong chu kỳ đối soát: ${error?.message || error}`);
    } finally {
      this.isReconciling = false;
    }
  }

  /**
   * Quét các hóa đơn UNPAID và đối chiếu thời hạn thanh toán theo điều khoản hợp đồng (termsParameters.paymentDueDays).
   * Nếu đã quá hạn, tự động cập nhật status = 'OVERDUE' và phát sự kiện Outbox.
   * Xử lý theo vòng lặp cursor batching (BATCH_SIZE = 50, MAX_ITEMS_PER_RUN = 500).
   */
  async markOverdueInvoices() {
    if (this.isCheckingOverdue) return;
    const lockKey = 'sh:lock:billing:overdue-check';
    const lockToken = await this.tryAcquireDistributedLock(lockKey, 180);
    if (!lockToken) return;
    this.isCheckingOverdue = true;

    try {
      const BATCH_SIZE = 50;
      const MAX_ITEMS_PER_RUN = 500;
      let cursor: string | undefined = undefined;
      let totalProcessed = 0;
      let totalMarkedOverdue = 0;
      const contractTermsCache = new Map<string, number>();

      while (totalProcessed < MAX_ITEMS_PER_RUN) {
        const queryOptions: any = {
          where: {
            status: 'UNPAID',
          },
          take: BATCH_SIZE,
          orderBy: { id: 'asc' },
        };

        if (cursor) {
          queryOptions.skip = 1;
          queryOptions.cursor = { id: cursor };
        }

        const unpaidInvoices = await this.prisma.invoice.findMany(queryOptions);
        if (!unpaidInvoices || unpaidInvoices.length === 0) break;

        const now = Date.now();

        for (const invoice of unpaidInvoices) {
          totalProcessed++;

          let paymentDueDays = 5;

          if (invoice.contractId) {
            if (contractTermsCache.has(invoice.contractId)) {
              paymentDueDays = contractTermsCache.get(invoice.contractId)!;
            } else {
              try {
                const contract = await this.secureRpc.send<any>(
                  this.contractClient,
                  { cmd: ProviderContractPatterns.FIND_ONE },
                  { providerId: invoice.providerId, contractId: invoice.contractId },
                  5000,
                );
                const customDueDays = Number(contract?.termsParameters?.paymentDueDays);
                if (Number.isFinite(customDueDays) && customDueDays > 0) {
                  paymentDueDays = customDueDays;
                }
              } catch (contractErr: any) {
                this.logger.warn(
                  `[OverdueCheck] Không thể tải điều khoản hợp đồng ${invoice.contractId}, sử dụng mặc định 5 ngày: ${contractErr?.message || contractErr}`,
                );
              }
              contractTermsCache.set(invoice.contractId, paymentDueDays);
            }
          }

          const createdAtTime = new Date(invoice.createdAt).getTime();
          const dueTime = createdAtTime + paymentDueDays * 24 * 60 * 60 * 1000;

          if (now > dueTime) {
            try {
              let updatedCount = 0;
              await this.prisma.$transaction(async (tx: any) => {
                const nextRevision = (invoice.revision || 1) + 1;
                const updateResult = await tx.invoice.updateMany({
                  where: { id: invoice.id, status: 'UNPAID' },
                  data: {
                    status: 'OVERDUE',
                    revision: nextRevision,
                    updatedAt: new Date(),
                  },
                });
                updatedCount = updateResult?.count ?? 0;
                if (updatedCount === 0) return;

                await this.outboxService.publishLocal(tx, {
                  aggregateType: 'Invoice',
                  aggregateId: invoice.id,
                  aggregateRevision: nextRevision,
                  orderingKey: invoice.contractId || invoice.id,
                  eventType: BillingEventPatterns.INVOICE_MARKED_OVERDUE,
                  payload: {
                    invoiceId: invoice.id,
                    invoiceNumber: invoice.invoiceNumber,
                    contractId: invoice.contractId,
                    providerId: invoice.providerId,
                    customerId: invoice.customerId,
                    total: Number(invoice.total),
                    overdueAt: new Date().toISOString(),
                    paymentDueDays,
                  },
                });
              });

              if (updatedCount > 0) {
                totalMarkedOverdue++;
                this.logger.log(
                  `[OverdueCheck] Hóa đơn ${invoice.invoiceNumber} (${invoice.id}) đã quá hạn (${paymentDueDays} ngày). Chuyển status -> OVERDUE.`,
                );
              }
            } catch (updateErr: any) {
              this.logger.error(
                `[OverdueCheck] Lỗi cập nhật quá hạn hóa đơn ${invoice.id}: ${updateErr?.message || updateErr}`,
              );
            }
          }
        }

        cursor = unpaidInvoices[unpaidInvoices.length - 1].id;
        if (unpaidInvoices.length < BATCH_SIZE) break;
      }

      if (totalMarkedOverdue > 0) {
        this.logger.log(
          `[OverdueCheck] Hoàn tất quét quá hạn: Đã chuyển ${totalMarkedOverdue}/${totalProcessed} hóa đơn sang OVERDUE.`,
        );
      }
    } catch (error: any) {
      this.logger.error(`[OverdueCheck] Lỗi trong chu kỳ quét quá hạn: ${error?.message || error}`);
    } finally {
      this.isCheckingOverdue = false;
      await this.releaseDistributedLock(lockKey, lockToken);
    }
  }
}

