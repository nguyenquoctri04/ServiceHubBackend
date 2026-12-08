import { Injectable, Logger } from '@nestjs/common';
import { BillingEventPatterns, EventEnvelope, InboxService, OutboxService } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class BillingDomainEventsConsumer {
  private readonly logger = new Logger(BillingDomainEventsConsumer.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly outboxService: OutboxService,
  ) {}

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

