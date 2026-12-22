import { Controller } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { createHash } from 'node:crypto';
import { BillingEventPatterns, CommandPatterns, canonicalJson, InboxConsumerNames, InboxService, OutboxService, ServiceEventSources } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import { BillingProjectionProducerService } from '../projections/billing-projection-producer.service';
import { CustomerInvoicesService } from '../invoices/customer.invoices.service';
import { BILLING_REFUND_LEASED_CONSUMER } from './billing-leased.worker';
import { RefundReservationService } from './refund-reservation.service';

@Controller()
export class BillingCommandsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly outboxService: OutboxService,
    private readonly customerInvoices: CustomerInvoicesService,
    private readonly syncProducer: BillingProjectionProducerService,
    private readonly refundReservationService: RefundReservationService,
  ) {}

  private isExpired(raw: any): boolean {
    if (!raw?.expiresAt) return false;
    const exp = new Date(raw.expiresAt).getTime();
    return Number.isFinite(exp) && exp <= Date.now();
  }

  @MessagePattern(CommandPatterns.ISSUE_DEPOSIT_INVOICE)
  async handleIssueDepositInvoice(@Payload() raw: any) {
    if (this.isExpired(raw)) {
      return { skipped: true, reason: 'COMMAND_EXPIRED' };
    }
    const commandId = raw?.commandId || raw?.id;
    const source = raw?.source || ServiceEventSources.CONTRACT;
    const payload = raw?.payload || raw?.data || raw || {};
    const sagaId = raw?.sagaId || raw?.replyCorrelationId || payload.sagaId || null;

    let result: any = null;
    const inboxRes = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: InboxConsumerNames.BILLING_ISSUE_DEPOSIT_CMD,
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.ISSUE_DEPOSIT_INVOICE,
      payloadHash: createHash('sha256').update(canonicalJson(payload)).digest('hex'),
      aggregateType: 'Invoice',
      aggregateId: payload.contractId,
      handler: async (tx) => {
        result = await this.customerInvoices.createContractDepositInvoice({
          contractId: payload.contractId,
          customerId: payload.customerId,
          providerId: payload.providerId,
          depositAmount: payload.amount,
          requiredPaymentCount: payload.requiredPaymentCount ?? 1,
        }, tx as any);
        if (sagaId && result?.id && (tx as any)?.outboxMessage) {
          const totalAmount = Number(result.total ?? payload.amount ?? 0);
          const dueDate = new Date(
            (result.createdAt ? new Date(result.createdAt).getTime() : Date.now()) + 5 * 86_400_000,
          ).toISOString();
          await this.outboxService.publishLocal(tx, {
            eventType: BillingEventPatterns.INVOICE_ISSUED,
            aggregateType: 'Invoice',
            aggregateId: result.id,
            aggregateRevision: result.revision ?? 1,
            orderingKey: payload.contractId || result.id,
            sagaId,
            payload: {
              invoiceId: result.id,
              invoiceNumber: result.invoiceNumber,
              contractId: payload.contractId,
              providerId: payload.providerId,
              customerId: payload.customerId,
              purpose: result.purpose || 'CONTRACT_DEPOSIT',
              status: result.status || 'UNPAID',
              total: totalAmount,
              totalAmount,
              dueAt: dueDate,
              dueDate,
              sagaId,
            },
          });
        }
        return true;
      },
    });
    return { duplicate: inboxRes.duplicate, invoice: result };
  }

  @MessagePattern(CommandPatterns.ISSUE_PREPAYMENT_INVOICE)
  async handleIssuePrepaymentInvoice(@Payload() raw: any) {
    if (this.isExpired(raw)) {
      return { skipped: true, reason: 'COMMAND_EXPIRED' };
    }
    const commandId = raw?.commandId || raw?.id;
    const source = raw?.source || ServiceEventSources.CONTRACT;
    const payload = raw?.payload || raw?.data || raw || {};
    const sagaId = raw?.sagaId || raw?.replyCorrelationId || payload.sagaId || null;

    let result: any = null;
    const inboxRes = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: InboxConsumerNames.BILLING_ISSUE_PREPAYMENT_CMD,
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.ISSUE_PREPAYMENT_INVOICE,
      payloadHash: createHash('sha256').update(canonicalJson(payload)).digest('hex'),
      aggregateType: 'Invoice',
      aggregateId: payload.contractId,
      handler: async (tx) => {
        result = await this.customerInvoices.createPrepaymentInvoice({
          contractId: payload.contractId,
          customerId: payload.customerId,
          providerId: payload.providerId,
          billingPeriodId: payload.billingPeriodId ?? null,
          requiredPaymentCount: payload.requiredPaymentCount ?? 1,
          items: payload.items?.length
            ? payload.items
            : [
                {
                  servicePriceId: payload.servicePriceId || payload.contractId,
                  quantity: 1,
                  unit: 'Gói dịch vụ trả trước',
                  unitPrice: Number(payload.amount),
                },
              ],
        }, tx as any);
        if (sagaId && result?.id && (tx as any)?.outboxMessage) {
          const totalAmount = Number(result.total ?? payload.amount ?? 0);
          const dueDate = new Date(
            (result.createdAt ? new Date(result.createdAt).getTime() : Date.now()) + 5 * 86_400_000,
          ).toISOString();
          await this.outboxService.publishLocal(tx, {
            eventType: BillingEventPatterns.INVOICE_ISSUED,
            aggregateType: 'Invoice',
            aggregateId: result.id,
            aggregateRevision: result.revision ?? 1,
            orderingKey: payload.contractId || result.id,
            sagaId,
            payload: {
              invoiceId: result.id,
              invoiceNumber: result.invoiceNumber,
              contractId: payload.contractId,
              providerId: payload.providerId,
              customerId: payload.customerId,
              purpose: result.purpose || 'CONTRACT_PREPAYMENT',
              status: result.status || 'UNPAID',
              total: totalAmount,
              totalAmount,
              dueAt: dueDate,
              dueDate,
              sagaId,
            },
          });
        }
        return true;
      },
    });
    return { duplicate: inboxRes.duplicate, invoice: result };
  }

  /**
   * Contract Expiry Void Saga handler (§4.1):
   * Locks contract invoices via SELECT ... FOR UPDATE, refuses void if already PAID,
   * marks soft-voided with voidedAt/voidReason/voidCommandId, preserves Payment references
   * for PayOS SETTLED_AFTER_CANCEL late callbacks, and emits billing.invoice_cancelled.v1.
   */
  @MessagePattern(CommandPatterns.VOID_UNPAID_PREPAYMENT_INVOICES)
  async handleVoidUnpaidPrepaymentInvoices(@Payload() raw: any) {
    if (this.isExpired(raw)) {
      return { outcome: 'COMMAND_EXPIRED', skipped: true };
    }
    const commandId = raw?.commandId || raw?.id;
    const source = raw?.source || ServiceEventSources.CONTRACT;
    const payload = raw?.payload || raw?.data || raw || {};
    const contractId = payload.contractId;
    const sagaId = raw?.sagaId || raw?.replyCorrelationId || payload.sagaId || null;

    let outcome: 'PREPAYMENT_VOIDED' | 'PREPAYMENT_ALREADY_PAID' | 'UNKNOWN_PSP_STATE' =
      'PREPAYMENT_VOIDED';
    let voidedCount = 0;

    const inboxRes = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: InboxConsumerNames.BILLING_VOID_PREPAYMENT_CMD,
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.VOID_UNPAID_PREPAYMENT_INVOICES,
      payloadHash: createHash('sha256').update(canonicalJson(payload)).digest('hex'),
      aggregateType: 'Contract',
      aggregateId: contractId,
      handler: async (tx) => {
        if (typeof tx.$queryRaw === 'function') {
          await tx.$queryRaw`
            SELECT id::text AS id
            FROM invoice
            WHERE contract_id = ${contractId}::uuid
            ORDER BY id
            FOR UPDATE
          `;
        }

        const invoices = await tx.invoice.findMany({
          where: { contractId },
          include: { payments: true },
        });

        const hasPaidRequired = invoices.some(
          (inv: any) =>
            inv.status === 'PAID' &&
            ['CONTRACT_PREPAYMENT', 'CONTRACT_DEPOSIT'].includes(inv.purpose),
        );
        if (hasPaidRequired) {
          outcome = 'PREPAYMENT_ALREADY_PAID';
          return true;
        }

        const hasUnknownPayment = invoices.some((inv: any) =>
          (inv.payments || []).some((p: any) => p.status === 'UNKNOWN'),
        );
        if (hasUnknownPayment) {
          outcome = 'UNKNOWN_PSP_STATE';
          return true;
        }

        const now = new Date();
        const toVoid = invoices.filter((inv: any) =>
          ['UNPAID', 'OVERDUE'].includes(inv.status),
        );

        for (const inv of toVoid) {
          const updated = await tx.invoice.update({
            where: { id: inv.id },
            data: {
              status: 'CANCELLED',
              voidedAt: now,
              voidReason: payload.reason || 'EXPIRY_VOID_SAGA',
              voidCommandId: commandId,
              revision: { increment: 1 },
              updatedAt: now,
            },
          });

          await tx.payment.updateMany({
            where: { invoiceId: inv.id, status: 'PENDING' },
            data: { status: 'CANCELLED', cancelRequestedAt: now },
          });

          await this.outboxService.publishLocal(tx, {
            eventType: BillingEventPatterns.INVOICE_CANCELLED,
            aggregateType: 'Invoice',
            aggregateId: updated.id,
            aggregateRevision: updated.revision,
            orderingKey: updated.contractId || updated.id,
            sagaId,
            payload: {
              invoiceId: updated.id,
              invoiceNumber: updated.invoiceNumber,
              contractId: updated.contractId,
              providerId: updated.providerId,
              customerId: updated.customerId,
              purpose: updated.purpose,
              status: 'CANCELLED',
              total: Number(updated.total),
              voidedAt: now.toISOString(),
              voidReason: updated.voidReason,
              sagaId,
              outcome: 'PREPAYMENT_VOIDED',
            },
          });

          voidedCount++;
        }

        // Notify Expiry Void Saga even when no UNPAID invoice existed or when blocked by PAID/UNKNOWN
        if (sagaId && (toVoid.length === 0 || outcome !== 'PREPAYMENT_VOIDED')) {
          await this.outboxService.publishLocal(tx, {
            eventType: BillingEventPatterns.INVOICE_CANCELLED,
            aggregateType: 'Contract',
            aggregateId: contractId,
            aggregateRevision: 1,
            orderingKey: contractId,
            sagaId,
            payload: {
              contractId,
              sagaId,
              outcome,
              status: outcome === 'PREPAYMENT_VOIDED' ? 'CANCELLED' : outcome,
              voidedCount: 0,
            },
          });
        }

        return true;
      },
    });

    return { duplicate: inboxRes.duplicate, outcome, voidedCount };
  }

  @MessagePattern(CommandPatterns.RESERVE_AND_EXECUTE_VIOLATION_REFUND)
  async handleReserveAndExecuteViolationRefund(@Payload() raw: any) {
    if (this.isExpired(raw)) {
      return { skipped: true, reason: 'COMMAND_EXPIRED' };
    }
    const commandId = raw?.commandId || raw?.id;
    const source = raw?.source || ServiceEventSources.CONTRACT;
    const payload = raw?.payload || raw?.data || raw || {};
    let reservation: any = null;

    const reservationIdempotencyKey = raw?.idempotencyKey || `cmd:${commandId}`;
    const payloadHash = createHash('sha256').update(canonicalJson(payload)).digest('hex');
    const inboxRes = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: InboxConsumerNames.BILLING_RESERVE_VIOLATION_REFUND_CMD,
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.RESERVE_AND_EXECUTE_VIOLATION_REFUND,
      payloadHash,
      aggregateType: 'Invoice',
      aggregateId: payload.invoiceId,
      handler: async () => {
        reservation = await this.refundReservationService.reserveRefund({
          invoiceId: payload.invoiceId,
          paymentId: payload.paymentId ?? null,
          violationCaseId: payload.violationCaseId ?? null,
          providerId: payload.providerId,
          customerId: payload.customerId ?? null,
          amount: Number(payload.amount),
          idempotencyKey: reservationIdempotencyKey,
          commandId,
        });
        return true;
      },
    });

    if (!reservation && inboxRes.duplicate && (this.prisma as any).refundReservation?.findUnique) {
      reservation = await (this.prisma as any).refundReservation.findUnique({
        where: { idempotencyKey: reservationIdempotencyKey },
      });
    }

    if (
      reservation?.id &&
      reservation.status === 'RESERVED' &&
      typeof (this.prisma as any).$queryRaw === 'function' &&
      typeof (this.inboxService as any).acceptLeased === 'function'
    ) {
      const handoffFn = async (tx: any) =>
        this.inboxService.acceptLeased(tx, {
          consumerName: BILLING_REFUND_LEASED_CONSUMER,
          source,
          messageId: commandId,
          messageKind: 'COMMAND',
          messageType: CommandPatterns.RESERVE_AND_EXECUTE_VIOLATION_REFUND,
          payloadHash,
          aggregateType: 'Invoice',
          aggregateId: payload.invoiceId,
          durableRef: reservation.id,
          payload: {
            reservationId: reservation.id,
            invoiceId: reservation.invoiceId,
            providerId: reservation.providerId,
            customerId: reservation.customerId,
            amount: reservation.amount,
          },
        });
      await (typeof (this.prisma as any).$transaction === 'function'
        ? (this.prisma as any).$transaction(handoffFn)
        : handoffFn(this.prisma));
    }

    return { duplicate: inboxRes.duplicate, reservation };
  }
}
