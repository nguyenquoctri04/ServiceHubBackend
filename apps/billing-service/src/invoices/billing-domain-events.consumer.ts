import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { randomInt } from 'crypto';
import { BillingEventPatterns, EventEnvelope, InboxService, OutboxService, SecureRpcService } from '@app/common';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class BillingDomainEventsConsumer {
  private readonly logger = new Logger(BillingDomainEventsConsumer.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly outboxService: OutboxService,
    @Optional() @Inject('CONTRACT_SERVICE') private readonly contractClient?: ClientProxy,
    @Optional() private readonly secureRpc?: SecureRpcService,
  ) {}

  /** Create one idempotent final-settlement invoice from the contract-owned API snapshot. */
  async handleContractExpiredForSettlement(envelope: EventEnvelope<{ contractId: string }>): Promise<void> {
    const consumerName = 'billing-contract-expired-settlement-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source || 'servicehub.contract',
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    try {
      const contractId = envelope.payload?.contractId;
      if (!contractId || !this.contractClient || !this.secureRpc) {
        throw new Error('Thiếu contractId hoặc cấu hình RPC để lấy dữ liệu tất toán hợp đồng.');
      }

      const context = await this.secureRpc.send<any>(
        this.contractClient,
        { cmd: CustomerPatterns.GET_CONTRACT_SETTLEMENT_CONTEXT },
        { contractId },
        15_000,
      );
      if (!context?.providerId || !context?.customerId) {
        throw new Error(`Hợp đồng ${contractId} thiếu thông tin khách hàng/nhà cung cấp để tất toán.`);
      }

      const existingSettlement = await this.prisma.invoice.findFirst({
        where: { contractId, purpose: 'CONTRACT_SETTLEMENT' },
        select: { id: true },
      });
      if (existingSettlement) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const periodId = context.finalBillingPeriod?.id as string | undefined;
      const usageRows = periodId ? await this.prisma.serviceUsage.findMany({
        where: { billingPeriodId: periodId },
        include: { startReading: { include: { meter: true } }, endReading: { include: { meter: true } } },
      }) : [];
      const invoicedLines = periodId ? await this.prisma.invoiceItem.findMany({
        where: { invoice: { is: { contractId, billingPeriodId: periodId } } },
        select: { servicePriceId: true },
      }) : [];
      const alreadyInvoiced = new Set(invoicedLines.map((line) => line.servicePriceId).filter(Boolean));
      const finalCharges: Array<{ servicePriceId: string; amount: number }> = [];

      for (const service of context.services ?? []) {
        const price = service.price;
        const rule = price?.service?.billingRule;
        if (!price || rule?.billingFrequency !== 'RECURRING' || alreadyInvoiced.has(service.servicePriceId)) continue;
        const isMetered = rule.calculationMethod === 'METERED';
        // A room's rent is collected at the start of the next period. Its final settlement
        // contains only metered utilities used in the last period, never another rent charge.
        if (context.roomId && !isMetered) continue;

        const quantity = isMetered
          ? usageRows
              .filter((usage) => usage.startReading.meter.serviceId === price.service.id && usage.endReading.meter.serviceId === price.service.id)
              .reduce((sum, usage) => sum + Math.max(0, Number(usage.endReading.value) - Number(usage.startReading.value)), 0)
          : rule.calculationMethod === 'FIXED' ? 1 : Math.max(0, Number(service.quantity) || 1);
        if (quantity <= 0) continue;
        const unitPrice = Number(price.price);
        if (!Number.isFinite(unitPrice) || unitPrice < 0) continue;
        const tiers = Array.isArray(price.tiers) ? price.tiers : [];
        let charge = quantity * unitPrice;
        if (isMetered && tiers.length > 0) {
          charge = tiers.reduce((sum: number, tier: any) => {
            const from = Math.max(0, Number(tier.fromValue) || 0);
            const to = tier.toValue == null ? quantity : Number(tier.toValue);
            return sum + Math.max(0, Math.min(quantity, to) - from) * Number(tier.price);
          }, 0);
        }
        if (Number.isFinite(charge) && charge > 0) {
          finalCharges.push({ servicePriceId: service.servicePriceId, amount: Math.round(charge) });
        }
      }

      const grossAmount = finalCharges.reduce((sum, charge) => sum + charge.amount, 0);
      const paidDeposit = await this.prisma.ledger.aggregate({
        where: {
          type: 'DEPOSIT',
          status: 'SUCCEEDED',
          providerId: context.providerId,
          customerId: context.customerId,
          invoice: { is: { contractId, purpose: 'CONTRACT_DEPOSIT' } },
        },
        _sum: { amount: true },
      });
      const depositAmount = Math.max(0, Number(paidDeposit._sum.amount ?? 0));
      const amountDue = Math.max(0, grossAmount - depositAmount);

      if (depositAmount > grossAmount) {
        // ====== Hoàn tiền cọc ở đây ======
      } else if (amountDue > 0) {
        const now = new Date();
        const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
        let created = false;
        for (let attempt = 0; attempt < 5 && !created; attempt += 1) {
          const invoiceNumber = `HDTT-${month}-${String(randomInt(1, 100000)).padStart(5, '0')}`;
          try {
            created = await this.prisma.$transaction(async (tx) => {
              const duplicate = await tx.invoice.findFirst({ where: { contractId, purpose: 'CONTRACT_SETTLEMENT' }, select: { id: true } });
              if (duplicate) return true;
              await tx.invoice.create({
                data: {
                  invoiceNumber,
                  providerId: context.providerId,
                  customerId: context.customerId,
                  contractId,
                  total: amountDue,
                  status: 'UNPAID',
                  purpose: 'CONTRACT_SETTLEMENT',
                  revision: 1,
                  createdAt: now,
                  updatedAt: now,
                  items: { create: [{
                    quantity: 1,
                    unit: `Tất toán sau đối trừ cọc (${grossAmount} - ${Math.min(grossAmount, depositAmount)})`,
                    unitPrice: amountDue,
                    amount: amountDue,
                    createdAt: now,
                  }] },
                },
              });
              return true;
            });
          } catch (error: any) {
            const duplicate = await this.prisma.invoice.findFirst({ where: { contractId, purpose: 'CONTRACT_SETTLEMENT' }, select: { id: true } });
            if (duplicate) { created = true; break; }
            if (error?.code === 'P2002' && attempt < 4) continue;
            throw error;
          }
        }
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (error: any) {
      this.logger.error(`[handleContractExpiredForSettlement] Failed ${envelope.id}: ${error?.message || error}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Tiếp nhận billing.penalty_imposed.v1 (hủy lịch sát giờ / phạt hợp đồng B2B <= 8%).
   * Tuân thủ trần phạt 8% và idempotent theo executionId / invoiceNumber.
   */
  async handlePenaltyImposed(
    envelope: EventEnvelope<{
      contractId: string;
      contractNumber?: string;
      providerId: string;
      customerId?: string;
      penaltyAmount: number;
      breachedObligationValue?: number;
      reason?: string;
      executionId?: string;
    }>,
  ): Promise<void> {
    const consumerName = 'billing-penalty-imposed-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source || 'servicehub.contract',
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    try {
      const payload = envelope.payload || ({} as any);
      const rawAmount = Number(payload.penaltyAmount || 0);
      const obligationValue = Number(payload.breachedObligationValue || 0);
      if (!payload.providerId || !Number.isFinite(rawAmount) || rawAmount <= 0) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      // Chốt chặn server-side trần phạt B2B tối đa 8% theo Đ301 Luật Thương mại 2005
      const maxAllowed = obligationValue > 0 ? Math.floor(obligationValue * 0.08) : rawAmount;
      const clampedAmount = Math.max(0, Math.min(Math.round(rawAmount), maxAllowed));
      if (clampedAmount <= 0) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const refSuffix = (payload.executionId || envelope.id).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12).toUpperCase();
      const invoiceNumber = `INV-PEN-${refSuffix}`;

      await this.prisma.$transaction(async (tx) => {
        const existing = await tx.invoice.findUnique({ where: { invoiceNumber } });
        if (existing) return;

        const now = new Date();
        const invoice = await tx.invoice.create({
          data: {
            invoiceNumber,
            providerId: payload.providerId,
            customerId: payload.customerId || null,
            contractId: payload.contractId || null,
            total: clampedAmount,
            status: 'UNPAID',
            revision: 1,
            createdAt: now,
            updatedAt: now,
            items: {
              create: [
                {
                  quantity: 1,
                  unit: 'Phí phạt điều khoản',
                  unitPrice: clampedAmount,
                  amount: clampedAmount,
                  createdAt: now,
                },
              ],
            },
          },
        });

        await this.outboxService.publishLocal(tx, {
          aggregateType: 'Invoice',
          aggregateId: invoice.id,
          aggregateRevision: 1,
          subject: invoice.id,
          orderingKey: invoice.contractId || invoice.id,
          source: 'servicehub.billing',
          eventType: BillingEventPatterns.FINE_INVOICE_CREATED,
          payload: {
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            contractId: invoice.contractId,
            providerId: invoice.providerId,
            customerId: invoice.customerId,
            total: clampedAmount,
            reason: payload.reason || 'Phạt hủy lịch sát giờ / vi phạm điều khoản',
            executionId: payload.executionId,
          },
        });
      });

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handlePenaltyImposed] Failed ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Đ25 Luật BVQLNTD 2023: Không tự ý tạo khoản trừ/hóa đơn phạt với B2C; chỉ ghi nhận đề xuất chờ con người duyệt.
   */
  async handleB2cCompensationProposed(envelope: EventEnvelope<any>): Promise<void> {
    const consumerName = 'billing-b2c-compensation-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source || 'servicehub.contract',
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    this.logger.log(
      `[B2C Human Gate] Ghi nhận đề xuất bồi thường B2C cho hợp đồng ${envelope.payload?.contractId || 'unknown'} (không tự trừ tiền).`,
    );
    await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
  }

  /**
   * Xử lý giải tỏa tiền bảo lãnh / ký quỹ khi nghiệm thu tự động hoặc hết bảo hành.
   */
  async handleEscrowOrWarrantyRelease(
    envelope: EventEnvelope<{
      contractId: string;
      providerId: string;
      customerId?: string;
      retainedDepositAmount?: number;
      amount?: number;
      executionId?: string;
    }>,
  ): Promise<void> {
    const consumerName = 'billing-release-settlement-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source || 'servicehub.contract',
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    try {
      const payload = envelope.payload || ({} as any);
      const releaseAmount = Number(payload.retainedDepositAmount ?? payload.amount ?? 0);
      if (payload.providerId && Number.isFinite(releaseAmount) && releaseAmount > 0) {
        const isWarrantyRelease = envelope.eventType === BillingEventPatterns.WARRANTY_DEPOSIT_RELEASED;
        const referenceId = `${isWarrantyRelease ? 'WARRANTY_RELEASE' : 'ESCROW_RELEASE'}:${payload.executionId || envelope.id}`;
        await this.prisma.$transaction(async (tx) => {
          const existing = await tx.ledger.findUnique({ where: { referenceId } });
          if (existing) return;

          const now = new Date();
          await tx.ledger.create({
            data: {
              providerId: payload.providerId,
              invoiceId: null,
              payoutBatchId: null,
              type: isWarrantyRelease ? 'REFUND' : 'INCOME',
              amount: releaseAmount,
              currency: 'VND',
              status: 'SUCCEEDED',
              referenceId,
              idempotencyKey: `REL_IDEMP:${envelope.id}`,
              createdAt: now,
              updatedAt: now,
              completedAt: now,
            },
          });
        });
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleEscrowOrWarrantyRelease] Failed ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id).catch(() => undefined);
      throw err;
    }
  }

  /** Tạo ledger hoàn cọc cho khách hàng để worker payout hằng ngày xử lý. */
  async handleDepositRefundRequested(
    envelope: EventEnvelope<{
      contractId: string;
      providerId: string;
      customerId: string;
      depositAmount: number;
      reason?: string;
    }>,
  ): Promise<void> {
    const consumerName = 'billing-deposit-refund-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source || 'servicehub.contract',
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    try {
      const payload = envelope.payload || ({} as any);
      const amount = Math.round(Number(payload.depositAmount));
      if (
        !payload.contractId || !payload.providerId || !payload.customerId ||
        !Number.isSafeInteger(amount) || amount <= 0
      ) {
        throw new Error('Deposit refund event is missing valid contract, parties, or amount.');
      }

      const referenceId = `DEPOSIT_REFUND:${payload.contractId}`;
      await this.prisma.$transaction(async (tx) => {
        const paidDeposit = await tx.ledger.aggregate({
          where: {
            type: 'DEPOSIT',
            status: 'SUCCEEDED',
            providerId: payload.providerId,
            customerId: payload.customerId,
            invoice: {
              is: {
                contractId: payload.contractId,
                purpose: 'CONTRACT_DEPOSIT',
              },
            },
          },
          _sum: { amount: true },
        });
        if (Number(paidDeposit._sum.amount ?? 0) < amount) {
          throw new Error(`Paid deposit for contract ${payload.contractId} is insufficient for the requested refund.`);
        }

        const existing = await tx.ledger.findUnique({ where: { referenceId } });
        if (existing) {
          if (
            existing.type !== 'REFUND' || existing.customerId !== payload.customerId ||
            existing.providerId !== payload.providerId || Number(existing.amount) !== amount
          ) {
            throw new Error(`Conflicting deposit refund ledger for contract ${payload.contractId}.`);
          }
          return;
        }

        const now = new Date();
        await tx.ledger.create({
          data: {
            providerId: payload.providerId,
            customerId: payload.customerId,
            invoiceId: null,
            payoutBatchId: null,
            type: 'REFUND',
            amount,
            currency: 'VND',
            status: 'PENDING',
            referenceId,
            idempotencyKey: `customer-refund:${referenceId}:0`,
            errorMessage: payload.reason ?? null,
            createdAt: now,
            updatedAt: now,
          },
        });
      });

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleDepositRefundRequested] Failed ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Ghi nhận các sự kiện đối soát dịch vụ / phát sinh không có giao dịch tiền tệ trực tiếp để không mất ACK.
   */
  async handleLifecycleAck(envelope: EventEnvelope<any>): Promise<void> {
    const consumerName = 'billing-contract-settlement-ack-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source || 'servicehub.contract',
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;
    await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
  }
}

