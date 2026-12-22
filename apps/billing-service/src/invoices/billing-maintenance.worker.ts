import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Inject, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { PrismaService } from '../prisma/prisma.service';
import {
  BILLING_PROJECTION_NAMES,
  BillingProjectionService,
} from '../projections/billing-projection.service';
import { RefundReservationService } from '../commands/refund-reservation.service';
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
  private issuedStartupTimer?: NodeJS.Timeout;
  private issuedTimer?: NodeJS.Timeout;
  private refundReconcileStartupTimer?: NodeJS.Timeout;
  private refundReconcileTimer?: NodeJS.Timeout;
  private isPurging = false;
  private isReconciling = false;
  private isCheckingOverdue = false;
  private isEmittingIssued = false;
  private isReconcilingRefunds = false;
  private lastPurgeDate?: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly retentionService: ReliabilityRetentionService,
    private readonly outboxService: OutboxService,
    private readonly secureRpc: SecureRpcService,
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
    @Optional() private readonly redisService?: RedisService,
    @Optional() private readonly billingProjection?: BillingProjectionService,
    @Optional() private readonly refundReservationService?: RefundReservationService,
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

    // 4. Phát bù sự kiện billing.invoice_issued.v1 cho hóa đơn UNPAID mới tạo
    this.issuedStartupTimer = setTimeout(() => {
      void this.emitPendingIssuedInvoiceEvents();
    }, 45 * 1000);
    this.issuedStartupTimer.unref();

    this.issuedTimer = setInterval(() => {
      void this.emitPendingIssuedInvoiceEvents();
    }, 5 * 60 * 1000);
    this.issuedTimer.unref();

    // 5. Tự động đối soát RefundReservation.UNKNOWN qua PayOS mỗi 5 phút (§4.2)
    this.refundReconcileStartupTimer = setTimeout(() => {
      void this.reconcileUnknownRefundReservations();
    }, 90 * 1000);
    this.refundReconcileStartupTimer.unref();

    this.refundReconcileTimer = setInterval(() => {
      void this.reconcileUnknownRefundReservations();
    }, 5 * 60 * 1000);
    this.refundReconcileTimer.unref();

    this.logger.log(
      'BillingMaintenanceWorker đã khởi động (Retention: 02:00, Reconciliation: 30m, OverdueCheck: 15m, IssuedCheck: 5m, RefundUnknownReconcile: 5m)',
    );
  }

  onModuleDestroy() {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    if (this.reconcileStartupTimer) clearTimeout(this.reconcileStartupTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.overdueStartupTimer) clearTimeout(this.overdueStartupTimer);
    if (this.overdueTimer) clearInterval(this.overdueTimer);
    if (this.issuedStartupTimer) clearTimeout(this.issuedStartupTimer);
    if (this.issuedTimer) clearInterval(this.issuedTimer);
    if (this.refundReconcileStartupTimer) clearTimeout(this.refundReconcileStartupTimer);
    if (this.refundReconcileTimer) clearInterval(this.refundReconcileTimer);
  }

  private async resolveContractSnapshot(providerId: string, contractId: string): Promise<any | null> {
    if (
      this.billingProjection &&
      (await this.billingProjection.isProjectionReady(BILLING_PROJECTION_NAMES.CONTRACT))
    ) {
      const projRes = await this.billingProjection.getContractsByIdsFromProjection(providerId, [
        contractId,
      ]);
      if (projRes.data?.[contractId]) {
        return projRes.data[contractId];
      }
    }
    return this.secureRpc.send<any>(
      this.contractClient,
      { cmd: ProviderContractPatterns.FIND_ONE },
      { providerId, contractId },
      5000,
    );
  }

  async reconcileUnknownRefundReservations(): Promise<{
    checked: number;
    committed: number;
    released: number;
  }> {
    if (this.isReconcilingRefunds || !this.refundReservationService) {
      return { checked: 0, committed: 0, released: 0 };
    }
    const lockKey = 'sh:lock:billing:refund-reservation-reconcile';
    const lockToken = await this.tryAcquireDistributedLock(lockKey, 180);
    if (!lockToken) return { checked: 0, committed: 0, released: 0 };
    this.isReconcilingRefunds = true;

    try {
      const summary = await this.refundReservationService.reconcileUnknownRefundReservationsWithPayOS();
      if (summary.checked > 0) {
        this.logger.log(
          `[RefundUnknownReconcile] checked=${summary.checked}, committed=${summary.committed}, released=${summary.released}`,
        );
      }
      return summary;
    } catch (error: any) {
      this.logger.warn(
        `[RefundUnknownReconcile] Lỗi đối soát PayOS: ${error?.message || error}`,
      );
      return { checked: 0, committed: 0, released: 0 };
    } finally {
      this.isReconcilingRefunds = false;
      await this.releaseDistributedLock(lockKey, lockToken);
    }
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
            purpose: { in: ['CONTRACT_PREPAYMENT', 'CONTRACT_DEPOSIT'] },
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
              contract = await this.resolveContractSnapshot(invoice.providerId, invoice.contractId);
              contractCache.set(cacheKey, contract ?? null);
            }

            if (contract && (contract.status === 'PENDING_PAYMENT' || contract.status === 'PENDING_SIGNATURE')) {
              const requiredInvoices = await this.prisma.invoice.aggregate({
                where: {
                  contractId: invoice.contractId,
                  purpose: { in: ['CONTRACT_PREPAYMENT', 'CONTRACT_DEPOSIT'] },
                  status: { not: 'CANCELLED' },
                },
                _max: { requiredPaymentCount: true },
              });
              const paidRequiredInvoiceCount = await this.prisma.invoice.count({
                where: {
                  contractId: invoice.contractId,
                  purpose: { in: ['CONTRACT_PREPAYMENT', 'CONTRACT_DEPOSIT'] },
                  status: 'PAID',
                },
              });
              if (paidRequiredInvoiceCount < (requiredInvoices._max.requiredPaymentCount ?? 1)) {
                continue;
              }
              const paidRequiredInvoices = await this.prisma.invoice.findMany({
                where: {
                  contractId: invoice.contractId,
                  purpose: { in: ['CONTRACT_PREPAYMENT', 'CONTRACT_DEPOSIT'] },
                  status: 'PAID',
                },
                select: {
                  payments: {
                    where: { status: 'SUCCESS' },
                    select: { paidAt: true },
                  },
                },
              });
              const requiredPaidAt = paidRequiredInvoices
                .flatMap((requiredInvoice) => requiredInvoice.payments.map((payment) => payment.paidAt))
                .filter((value): value is Date => value instanceof Date)
                .sort((a, b) => b.getTime() - a.getTime());
              const latestRequiredPaidAt = requiredPaidAt.length >= (requiredInvoices._max.requiredPaymentCount ?? 1)
                ? requiredPaidAt[0]
                : null;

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
                    requiredPaymentsComplete: true,
                    paidAt: latestRequiredPaidAt?.toISOString() ?? null,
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
                const contract = await this.resolveContractSnapshot(invoice.providerId, invoice.contractId);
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
                    purpose: invoice.purpose,
                    status: 'OVERDUE',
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

  /**
   * Phát Outbox billing.invoice_issued.v1 cho các hóa đơn UNPAID mới tạo chưa từng phát event
   * (kích hoạt TRIG_PAYMENT_REMIND tự động).
   */
  async emitPendingIssuedInvoiceEvents(): Promise<number> {
    if (this.isEmittingIssued || !this.prisma.outboxMessage?.findMany) return 0;
    const lockKey = 'sh:lock:billing:issued-event-scan';
    const lockToken = await this.tryAcquireDistributedLock(lockKey, 120);
    if (!lockToken) return 0;
    this.isEmittingIssued = true;

    try {
      const lookbackSince = new Date(Date.now() - 48 * 60 * 60 * 1000);
      const recentInvoices = await this.prisma.invoice.findMany({
        where: {
          status: 'UNPAID',
          contractId: { not: null },
          createdAt: { gte: lookbackSince },
        },
        orderBy: { createdAt: 'asc' },
        take: 50,
        select: {
          id: true,
          invoiceNumber: true,
          contractId: true,
          providerId: true,
          customerId: true,
          purpose: true,
          total: true,
          createdAt: true,
        },
      });
      if (!recentInvoices?.length) return 0;

      const invoiceIds = recentInvoices.map((inv: any) => inv.id);
      const alreadyEmitted = await this.prisma.outboxMessage.findMany({
        where: {
          messageType: BillingEventPatterns.INVOICE_ISSUED,
          aggregateId: { in: invoiceIds },
        },
        select: { aggregateId: true },
      });
      const emittedSet = new Set(alreadyEmitted.map((row: any) => row.aggregateId));
      const pending = recentInvoices.filter((inv: any) => !emittedSet.has(inv.id));
      if (pending.length === 0) return 0;

      const contractDueDays = new Map<string, number>();
      let count = 0;

      for (const inv of pending) {
        let paymentDueDays = 5;
        if (inv.contractId) {
          if (contractDueDays.has(inv.contractId)) {
            paymentDueDays = contractDueDays.get(inv.contractId)!;
          } else {
            try {
              const contract = await this.resolveContractSnapshot(inv.providerId, inv.contractId);
              const customDays = Number(contract?.termsParameters?.paymentDueDays);
              if (Number.isFinite(customDays) && customDays > 0) {
                paymentDueDays = customDays;
              }
            } catch {
              // fallback 5 ngày
            }
            contractDueDays.set(inv.contractId, paymentDueDays);
          }
        }

        const dueDate = new Date(new Date(inv.createdAt).getTime() + paymentDueDays * 86_400_000).toISOString();
        await this.prisma.$transaction(async (tx: any) => {
          await this.outboxService.publishLocal(tx, {
            aggregateType: 'Invoice',
            aggregateId: inv.id,
            aggregateRevision: 1,
            subject: inv.id,
            orderingKey: inv.contractId || inv.id,
            source: 'servicehub.billing',
            eventType: BillingEventPatterns.INVOICE_ISSUED,
            payload: {
              invoiceId: inv.id,
              invoiceNumber: inv.invoiceNumber,
              contractId: inv.contractId,
              providerId: inv.providerId,
              customerId: inv.customerId,
              purpose: inv.purpose,
              status: 'UNPAID',
              total: Number(inv.total),
              totalAmount: Number(inv.total),
              dueAt: dueDate,
              dueDate,
            },
          });
        });
        count++;
      }

      return count;
    } catch (error: any) {
      this.logger.warn(`[IssuedInvoiceScan] Lỗi quét phát sự kiện INVOICE_ISSUED: ${error?.message || error}`);
      return 0;
    } finally {
      this.isEmittingIssued = false;
      await this.releaseDistributedLock(lockKey, lockToken);
    }
  }
}

