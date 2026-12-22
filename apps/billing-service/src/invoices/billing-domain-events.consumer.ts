import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { randomInt } from 'crypto';
import { BillingEventPatterns, EventEnvelope, InboxService, OutboxService, SecureRpcService } from '@app/common';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { PrismaService } from '../prisma/prisma.service';
import { BillingProjectionProducerService } from '../projections/billing-projection-producer.service';
import { roundVndAmount, roundVndHalfUp } from './vnd-rounding.util';

function startOfVietnamDay(value: Date): Date {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(value);
  const date = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return new Date(date.year + '-' + date.month + '-' + date.day + 'T00:00:00+07:00');
}

@Injectable()
export class BillingDomainEventsConsumer {
  private readonly logger = new Logger(BillingDomainEventsConsumer.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly outboxService: OutboxService,
    @Optional() @Inject('CONTRACT_SERVICE') private readonly contractClient?: ClientProxy,
    @Optional() private readonly secureRpc?: SecureRpcService,
    @Optional() private readonly syncProducer?: BillingProjectionProducerService,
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

      // Non-room recurring contracts have no final-settlement invoice. Return their
      // deposit only after expiry; the daily refund worker holds it while any invoice
      // on this contract is still unpaid (cancelled invoices are ignored there).
      if (!context.roomId) {
        const deposit = await this.prisma.ledger.aggregate({
          where: {
            type: 'DEPOSIT', status: 'SUCCEEDED',
            providerId: context.providerId, customerId: context.customerId,
            invoice: { is: { contractId, purpose: 'CONTRACT_DEPOSIT' } },
          },
          _sum: { amount: true },
        });
        const depositAmount = Math.max(0, Number(deposit._sum.amount ?? 0));
        if (depositAmount > 0) {
          const depositInvoice = await this.prisma.invoice.findFirst({
            where: { contractId, purpose: 'CONTRACT_DEPOSIT', status: 'PAID' },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
          });
          if (!depositInvoice) throw new Error(`Contract ${contractId} has a successful deposit ledger but no paid deposit invoice.`);
          const refundReference = `CONTRACT_DEPOSIT_REFUND:${contractId}`;
          await this.prisma.ledger.upsert({
            where: { referenceId: refundReference },
            create: {
              providerId: context.providerId, customerId: context.customerId,
              invoiceId: depositInvoice.id, type: 'REFUND', amount: depositAmount,
              currency: 'VND', status: 'PENDING', referenceId: refundReference,
              idempotencyKey: refundReference,
              errorMessage: 'Hoàn tiền cọc sau khi hợp đồng kết thúc; chờ khách hàng thanh toán đầy đủ hóa đơn.',
            },
            update: {},
          });
        }
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const periodId = context.finalBillingPeriod?.id as string | undefined;
      const usageRows = periodId ? await this.prisma.serviceUsage.findMany({
        where: { billingPeriodId: periodId },
        include: { startReading: { include: { meter: true } }, endReading: { include: { meter: true } } },
      }) : [];
      const finalCharges: Array<{ servicePriceId: string; amount: number }> = [];

      for (const service of context.services ?? []) {
        const price = service.price;
        const rule = price?.service?.billingRule;
        if (!price || rule?.billingFrequency !== 'RECURRING') continue;
        // A room's principal service is billed in advance. Settlement includes every
        // recurring attached service consumed during the final period, regardless of
        // whether it is metered or fixed/quantity based.
        if (service.isPrimary !== false) continue;
        const isMetered = rule.calculationMethod === 'METERED' || rule.usageSource === true;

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
          finalCharges.push({ servicePriceId: service.servicePriceId, amount: roundVndAmount(charge) });
        }
      }

      const rawGrossAmount = finalCharges.reduce((sum, charge) => sum + charge.amount, 0);
      const grossAmount = roundVndHalfUp(rawGrossAmount);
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

      const providerDepositAmount = Math.min(depositAmount, grossAmount);
      if (depositAmount > 0) {
        const depositInvoices = await this.prisma.invoice.findMany({
          where: { contractId, purpose: 'CONTRACT_DEPOSIT', status: 'PAID' },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true, providerId: true,
            payments: { where: { status: 'SUCCESS' }, orderBy: { paidAt: 'desc' }, take: 1, select: { id: true, paidAt: true } },
            ledgerEntries: { where: { type: 'DEPOSIT', status: 'SUCCEEDED' }, select: { amount: true } },
          },
        });
        if (depositInvoices.length === 0) throw new Error(`Contract ${contractId} has a successful deposit ledger but no paid deposit invoice.`);
        const collected = depositInvoices.reduce((sum, invoice) => sum + invoice.ledgerEntries.reduce((part, entry) => part + Number(entry.amount), 0), 0);
        const contractEndAt = context.endDate ? new Date(context.endDate) : null;
        if (!contractEndAt || Number.isNaN(contractEndAt.getTime())) throw new Error(`Contract ${contractId} has no valid endDate; cannot schedule the deposit payout.`);
        const dueAt = startOfVietnamDay(new Date(contractEndAt.getTime() + 3 * 86400000));
        let remaining = providerDepositAmount;
        for (const invoice of depositInvoices) {
          const invoiceAmount = invoice.ledgerEntries.reduce((sum, entry) => sum + Number(entry.amount), 0);
          const trancheAmount = Math.min(remaining, invoiceAmount);
          if (trancheAmount <= 0) continue;
          await this.prisma.$transaction(async (tx) => {
            if (await tx.settlementPlan.findUnique({ where: { invoiceId: invoice.id }, select: { id: true } })) return;
            await tx.settlementPlan.create({ data: {
              invoiceId: invoice.id, paymentId: invoice.payments[0]?.id,
              providerId: invoice.providerId, contractId, paymentKind: 'PERIODIC',
              grossPaidAmount: trancheAmount, paidAt: invoice.payments[0]?.paidAt ?? new Date(),
              wasOverdueAtPayment: false,
              contractStartAt: context.startDate ? startOfVietnamDay(new Date(context.startDate)) : null,
              contractEndAt: startOfVietnamDay(contractEndAt), ruleVersion: 'DEPOSIT_SETTLEMENT_V1',
              tranches: { create: [{ invoiceId: invoice.id, providerId: invoice.providerId, sequence: 1, kind: 'FINAL', amount: trancheAmount, dueAt }] },
            } });
          });
          remaining -= trancheAmount;
        }
        if (remaining > 0) throw new Error(`Could not allocate provider deposit payout for contract ${contractId}.`);
        const excess = Math.max(0, collected - grossAmount);
        if (excess > 0) {
          const refundReference = `CONTRACT_DEPOSIT_SURPLUS_REFUND:${contractId}`;
          await this.prisma.ledger.upsert({
            where: { referenceId: refundReference },
            create: { providerId: context.providerId, customerId: context.customerId, invoiceId: depositInvoices[0].id, type: 'REFUND', amount: excess, currency: 'VND', status: 'PENDING', referenceId: refundReference, idempotencyKey: refundReference, errorMessage: 'Hoàn phần tiền cọc còn dư sau khi đối trừ tất toán hợp đồng.' },
            update: {},
          });
        }
      }

      // Always keep a final-settlement invoice when there are final charges.
      // A zero balance means the deposit fully covered it; the deposit tranche
      // above remains the provider's payout source and this invoice is marked paid.
      if (grossAmount > 0) {
        const now = new Date();
        const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
        const depositApplied = Math.min(grossAmount, depositAmount);
        const settlementDescription = amountDue === 0
          ? `Tất toán kỳ cuối ${grossAmount}; đã thanh toán bằng tiền cọc ${depositApplied}.`
          : depositApplied > 0
            ? `Tất toán kỳ cuối còn thiếu sau khi trừ tiền cọc ${depositApplied} từ ${grossAmount}.`
            : 'Tất toán dịch vụ kỳ cuối.';
        let created = false;
        for (let attempt = 0; attempt < 5 && !created; attempt += 1) {
          const invoiceNumber = `HDTT-${month}-${String(randomInt(1, 100000)).padStart(5, '0')}`;
          try {
            created = await this.prisma.$transaction(async (tx) => {
              const duplicate = await tx.invoice.findFirst({ where: { contractId, purpose: 'CONTRACT_SETTLEMENT', status: { not: 'CANCELLED' } }, select: { id: true } });
              if (duplicate) return true;
              const created = await tx.invoice.create({
                data: {
                  invoiceNumber,
                  providerId: context.providerId,
                  customerId: context.customerId,
                  contractId,
                  total: amountDue,
                  status: amountDue === 0 ? 'PAID' : 'UNPAID',
                  purpose: 'CONTRACT_SETTLEMENT',
                  revision: 1,
                  createdAt: now,
                  updatedAt: now,
                  items: { create: [{
                    quantity: 1,
                    unit: settlementDescription,
                    unitPrice: amountDue,
                    amount: amountDue,
                    createdAt: now,
                  }] },
                },
              });
              await this.syncProducer?.enqueueInvoiceSummarySynced(tx, created);
              return true;
            });
          } catch (error: any) {
            const duplicate = await this.prisma.invoice.findFirst({ where: { contractId, purpose: 'CONTRACT_SETTLEMENT', status: { not: 'CANCELLED' } }, select: { id: true } });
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
        await this.syncProducer?.enqueueInvoiceSummarySynced(tx, invoice);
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
   * Ghi nhận sự kiện giải tỏa bảo lãnh / nghiệm thu im lặng theo Inbox idempotency.
   * Không tự tạo bút toán SUCCEEDED giả lập khi không có giao dịch thu/chi PayOS thực tế
   * để tránh sai lệch tổng thu/số dư hoàn/chi trả của Provider.
   */
  async handleEscrowOrWarrantyRelease(
    envelope: EventEnvelope<{
      contractId: string;
      providerId: string;
      customerId?: string;
      retainedDepositAmount?: number;
      amountToRelease?: number;
      amount?: number;
      executionId?: string;
      reason?: string;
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
      const releaseAmount = Number(
        payload.retainedDepositAmount ?? payload.amountToRelease ?? payload.amount ?? 0,
      );
      this.logger.log(
        `[ReleaseAck] Ghi nhận ${envelope.eventType} cho hợp đồng ${payload.contractId || envelope.aggregateId} (amount=${Number.isFinite(releaseAmount) ? releaseAmount : 0}).`,
      );
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleEscrowOrWarrantyRelease] Failed ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id).catch(() => undefined);
      throw err;
    }
  }

  /** Tạo ledger hoàn cọc idempotent theo contractId từ TRIG_DEPOSIT_REFUND_DUE (không hoàn trùng với tất toán/cọc dư). */
  async handleDepositRefundRequested(
    envelope: EventEnvelope<{
      contractId: string;
      providerId?: string;
      customerId?: string;
      depositAmount?: number;
      reason?: string;
      executionId?: string;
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
      const contractId = payload.contractId || envelope.aggregateId;
      if (!contractId) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const existingSettlement = await this.prisma.invoice.findFirst({
        where: {
          contractId,
          purpose: 'CONTRACT_SETTLEMENT',
          status: { not: 'CANCELLED' },
        },
        select: { id: true },
      });
      if (existingSettlement) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const refundReference = `CONTRACT_DEPOSIT_REFUND:${contractId}`;
      const surplusReference = `CONTRACT_DEPOSIT_SURPLUS_REFUND:${contractId}`;
      const existingRefund = await this.prisma.ledger.findFirst({
        where: { referenceId: { in: [refundReference, surplusReference] } },
        select: { id: true },
      });
      if (!existingRefund) {
        const paidDeposit = await this.prisma.ledger.aggregate({
          where: {
            type: 'DEPOSIT',
            status: 'SUCCEEDED',
            invoice: { is: { contractId, purpose: 'CONTRACT_DEPOSIT' } },
          },
          _sum: { amount: true },
        });
        const collectedDeposit = Math.max(0, Number(paidDeposit._sum.amount ?? 0));
        const requestedDeposit = Number(payload.depositAmount ?? collectedDeposit);
        const refundAmount = Math.round(
          Math.min(
            collectedDeposit,
            Number.isFinite(requestedDeposit) && requestedDeposit > 0
              ? requestedDeposit
              : collectedDeposit,
          ),
        );

        if (refundAmount > 0) {
          const depositInvoice = await this.prisma.invoice.findFirst({
            where: { contractId, purpose: 'CONTRACT_DEPOSIT', status: 'PAID' },
            orderBy: { createdAt: 'asc' },
            select: { id: true, providerId: true, customerId: true },
          });
          if (depositInvoice && (depositInvoice.customerId || payload.customerId)) {
            await this.prisma.ledger.upsert({
              where: { referenceId: refundReference },
              create: {
                providerId: depositInvoice.providerId || payload.providerId!,
                customerId: depositInvoice.customerId || payload.customerId!,
                invoiceId: depositInvoice.id,
                type: 'REFUND',
                amount: refundAmount,
                currency: 'VND',
                status: 'PENDING',
                referenceId: refundReference,
                idempotencyKey: refundReference,
                errorMessage:
                  payload.reason ||
                  'Hoàn tiền cọc sau khi hợp đồng kết thúc; chờ khách hàng thanh toán đầy đủ hóa đơn.',
              },
              update: {},
            });
          }
        }
      }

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

