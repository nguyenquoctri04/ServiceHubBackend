import { Injectable, Logger } from '@nestjs/common';
import {
  BillingEventPatterns,
  ComplianceEventPatterns,
  ContractEventPatterns,
  EventAggregateTypes,
  InboxConsumerNames,
  isIdentityEventSource,
  LegacyEventPatterns,
  MeteringEventPatterns,
  normalizeEventEnvelope,
  ServiceEventSources,
  TriggerEventPatterns,
  ViolationEventPatterns,
} from '@app/common';
import { PrismaService } from '../../prisma/prisma.service';
import { InboxService } from '@app/common/reliability/inbox.service';
import { OutboxService } from '@app/common/reliability/outbox.service';
import type { EventEnvelope } from '@app/common';
export type { EventEnvelope };
import { DisputeFreezeService } from '../dispute/dispute-freeze.service';
import { TriggerExecutionLedgerService } from '../ledger/trigger-execution-ledger.service';
import { BusinessHoursFilter } from '../scheduler/business-hours.filter';
import {
  ContractFreezeReasonType,
  ContractStatus,
  TriggerExecutionStatus,
  ViolationCaseStatus,
  ViolationTargetType,
} from '@prisma/client-contract';

@Injectable()
export class TriggerEventsService {
  private readonly logger = new Logger(TriggerEventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly outboxService: OutboxService,
    private readonly disputeFreezeService: DisputeFreezeService,
    private readonly ledger: TriggerExecutionLedgerService,
  ) { }

  /**
   * Chuyển TriggerExecution qua EVALUATING trước khi tới trạng thái đích theo đúng state machine của Ledger.
   */
  private async transitionFromScheduled(
    executionId: string,
    currentStatus: TriggerExecutionStatus,
    targetStatus: TriggerExecutionStatus,
    options: { resultPayload?: Record<string, any> },
    tx?: any,
  ): Promise<void> {
    if (currentStatus === TriggerExecutionStatus.SCHEDULED) {
      if (tx) {
        await this.ledger.transitionStatus(executionId, TriggerExecutionStatus.EVALUATING, {}, tx);
      } else {
        await this.ledger.transitionStatus(executionId, TriggerExecutionStatus.EVALUATING, {});
      }
    }
    if (tx) {
      await this.ledger.transitionStatus(executionId, targetStatus, options, tx);
    } else {
      await this.ledger.transitionStatus(executionId, targetStatus, options);
    }
  }

  /**
   * Fact tức thời: Hóa đơn đã thanh toán thành công (billing.invoice_paid.v1)
   * Kích hoạt TRIG_PAYMENT_SUCCESS: Gạch nợ, chuyển PENDING_PAYMENT sang ACTIVE nếu đủ điều kiện
   */
  async handleInvoicePaid(rawEnvelope: EventEnvelope<{ contractId: string; invoiceId: string; amount?: number; isPrepayment?: boolean; paidAt?: string | null }>) {
    const envelope = normalizeEventEnvelope<{ contractId: string; invoiceId: string; amount?: number; isPrepayment?: boolean; paidAt?: string | null }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_INVOICE_PAID;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || BillingEventPatterns.INVOICE_PAID,
      producer: envelope.source || ServiceEventSources.BILLING,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) {
      this.logger.debug(`[handleInvoicePaid] Event ${envelope.id} already processed. Skipping.`);
      return;
    }

    const { contractId, invoiceId, amount, isPrepayment, paidAt } = envelope.payload || {};
    if (!contractId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      const isFrozen = await this.disputeFreezeService.isContractFrozen(contractId);
      if (isFrozen) {
        this.logger.warn(`[handleInvoicePaid] Contract ${contractId} is frozen under dispute. Skipping execution.`);
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      // Find effective version for TRIG_PAYMENT_SUCCESS
      const trigger = await this.prisma.triggerDefinition.findUnique({
        where: { code: 'TRIG_PAYMENT_SUCCESS' },
        include: {
          versions: {
            where: { status: 'EFFECTIVE' },
            orderBy: { version: 'desc' },
            take: 1,
          },
        },
      });

      if (trigger && trigger.versions.length > 0) {
        const version = trigger.versions[0];
        const occurrenceKey = `${invoiceId || 'direct'}_${Date.now()}`;

        const { execution } = await this.ledger.recordOrGetExecution({
          triggerVersionId: version.id,
          triggerCode: trigger.code,
          contractId,
          occurrenceKey,
          idempotencyKey: `idemp_paid_${envelope.id}`,
          inputSnapshot: {
            invoiceId,
            amount,
            isPrepayment,
            paidAt: paidAt ?? null,
            receivedAt: new Date().toISOString(),
          },
        });

        // Mark execution succeeded
        if (
          execution.status === TriggerExecutionStatus.SCHEDULED ||
          execution.status === TriggerExecutionStatus.EVALUATING
        ) {
          await this.transitionFromScheduled(execution.id, execution.status, TriggerExecutionStatus.SUCCEEDED, {
            resultPayload: {
              invoiceId,
              amount,
              isPrepayment,
              processedAt: new Date().toISOString(),
            },
          });
        }
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleInvoicePaid] Failed to process event ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Fact hoàn tất ký số hợp đồng (contract.signed.v1)
   * Hủy các trigger TRIG_SIGN_EXPIRY còn đang chờ (nếu có) để tránh hủy nhầm hợp đồng đã ký.
   */
  async handleContractSigned(rawEnvelope: EventEnvelope<{ contractId: string; contractNumber?: string; signedAt?: string }>) {
    const envelope = normalizeEventEnvelope<{ contractId: string; contractNumber?: string; signedAt?: string }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_CONTRACT_SIGNED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ContractEventPatterns.SIGNED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    const contractId = envelope.payload?.contractId || envelope.aggregateId;
    try {
      if (contractId && (this.prisma as any).triggerExecution?.updateMany) {
        await (this.prisma as any).triggerExecution.updateMany({
          where: {
            contractId,
            status: TriggerExecutionStatus.SCHEDULED,
            triggerVersion: { triggerDefinition: { code: 'TRIG_SIGN_EXPIRY' } },
          },
          data: {
            status: TriggerExecutionStatus.CANCELLED,
            resultPayload: {
              cancelledReason: 'CONTRACT_SIGNED',
              signedAt: envelope.payload?.signedAt || new Date().toISOString(),
            },
          },
        });
      }
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleContractSigned] Failed to process event ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Fact kích hoạt hợp đồng thành công (contract.activated.v1)
   * Kích hoạt TRIG_CONTRACT_ACTIVATE & ghi nhận Sổ cái Ledger an toàn
   */
  async handleContractActivated(rawEnvelope: EventEnvelope<{ contractId: string; contractNumber?: string; providerId?: string; customerId?: string; roomId?: string; activatedAt?: string }>) {
    const envelope = normalizeEventEnvelope<{ contractId: string; contractNumber?: string; providerId?: string; customerId?: string; roomId?: string; activatedAt?: string }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_CONTRACT_ACTIVATED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ContractEventPatterns.ACTIVATED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) {
      this.logger.debug(`[handleContractActivated] Event ${envelope.id} already processed. Skipping.`);
      return;
    }

    const { contractId, contractNumber, activatedAt } = envelope.payload || {};
    if (!contractId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      const isFrozen = await this.disputeFreezeService.isContractFrozen(contractId);
      if (isFrozen) {
        this.logger.warn(`[handleContractActivated] Contract ${contractId} is frozen under dispute. Skipping.`);
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      // Ghi nhận TRIG_CONTRACT_ACTIVATE
      const trigger = await this.prisma.triggerDefinition.findUnique({
        where: { code: 'TRIG_CONTRACT_ACTIVATE' },
        include: {
          versions: {
            where: { status: 'EFFECTIVE' },
            orderBy: { version: 'desc' },
            take: 1,
          },
        },
      });

      if (trigger && trigger.versions.length > 0) {
        const version = trigger.versions[0];
        const occurrenceKey = `act_${contractId}_${Date.now()}`;

        const { execution } = await this.ledger.recordOrGetExecution({
          triggerVersionId: version.id,
          triggerCode: trigger.code,
          contractId,
          occurrenceKey,
          idempotencyKey: `idemp_act_${envelope.id}`,
          inputSnapshot: {
            contractNumber,
            activatedAt: activatedAt || new Date().toISOString(),
          },
        });

        if (
          execution.status === TriggerExecutionStatus.SCHEDULED ||
          execution.status === TriggerExecutionStatus.EVALUATING
        ) {
          await this.transitionFromScheduled(execution.id, execution.status, TriggerExecutionStatus.SUCCEEDED, {
            resultPayload: {
              contractNumber,
              activatedAt: activatedAt || new Date().toISOString(),
              recordedVia: ContractEventPatterns.ACTIVATED,
            },
          });
        }
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleContractActivated] Failed to process event ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Fact tức thời: Hóa đơn mới phát hành (billing.invoice_issued.v1)
   * Lập lịch nhắc cước trước hạn 3 ngày và 1 ngày (TRIG_PAYMENT_REMIND)
   */
  async handleInvoiceIssued(rawEnvelope: EventEnvelope<{ contractId: string; invoiceId: string; dueDate: string; totalAmount: number }>) {
    const envelope = normalizeEventEnvelope<{ contractId: string; invoiceId: string; dueDate?: string; dueAt?: string; totalAmount?: number; total?: number }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_INVOICE_ISSUED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || BillingEventPatterns.INVOICE_ISSUED,
      producer: envelope.source || ServiceEventSources.BILLING,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const payload = envelope.payload || ({} as { contractId?: string; invoiceId?: string; dueDate?: string; dueAt?: string; totalAmount?: number; total?: number });
    const contractId = payload.contractId;
    const invoiceId = payload.invoiceId;
    const dueDate = payload.dueDate || payload.dueAt;
    const totalAmount = payload.totalAmount ?? payload.total ?? 0;
    if (!contractId || !dueDate) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      const isFrozen = await this.disputeFreezeService.isContractFrozen(contractId);
      if (isFrozen) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const trigger = await this.prisma.triggerDefinition.findUnique({
        where: { code: 'TRIG_PAYMENT_REMIND' },
        include: {
          versions: {
            where: { status: 'EFFECTIVE' },
            orderBy: { version: 'desc' },
            take: 1,
          },
        },
      });

      if (trigger && trigger.versions.length > 0) {
        const version = trigger.versions[0];
        const dueDateTime = new Date(dueDate).getTime();

        // 1. Remind 3 days before due date
        const remind3d = new Date(dueDateTime - 3 * 24 * 60 * 60 * 1000);
        const scheduled3d = BusinessHoursFilter.scheduleExecutionTime(remind3d, false, 5, 20);

        await this.ledger.recordOrGetExecution({
          triggerVersionId: version.id,
          triggerCode: trigger.code,
          contractId,
          occurrenceKey: `${invoiceId}_remind_3d`,
          idempotencyKey: `idemp_remind_3d_${invoiceId}`,
          inputSnapshot: {
            invoiceId,
            dueDate,
            totalAmount,
            remindStage: '3_DAYS_BEFORE',
          },
          nextAttemptAt: scheduled3d,
        });

        // 2. Remind 1 day before due date
        const remind1d = new Date(dueDateTime - 1 * 24 * 60 * 60 * 1000);
        const scheduled1d = BusinessHoursFilter.scheduleExecutionTime(remind1d, false, 5, 20);

        await this.ledger.recordOrGetExecution({
          triggerVersionId: version.id,
          triggerCode: trigger.code,
          contractId,
          occurrenceKey: `${invoiceId}_remind_1d`,
          idempotencyKey: `idemp_remind_1d_${invoiceId}`,
          inputSnapshot: {
            invoiceId,
            dueDate,
            totalAmount,
            remindStage: '1_DAY_BEFORE',
          },
          nextAttemptAt: scheduled1d,
        });
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleInvoiceIssued] Failed to process event ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Lắng nghe sự kiện mở tranh chấp (dispute.opened.v1 hoặc violation.case_created.v1)
   * Kích hoạt Dispute Freeze Hook: Đóng băng toàn bộ trigger của hợp đồng
   */
  async handleDisputeOpened(rawEnvelope: EventEnvelope<{ contractId: string; reason?: string; disputeId?: string; violationCaseId?: string }>) {
    const envelope = normalizeEventEnvelope<{ contractId: string; reason?: string; disputeId?: string; violationCaseId?: string }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_DISPUTE_OPENED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ViolationEventPatterns.CASE_CREATED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const { contractId, reason, disputeId, violationCaseId } = envelope.payload || {};
    if (!contractId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      const isViolation = envelope.eventType === ViolationEventPatterns.CASE_CREATED;
      await this.disputeFreezeService.freezeContractTriggers(
        contractId,
        reason || 'Tranh chấp hợp đồng',
        disputeId || violationCaseId,
        isViolation ? ContractFreezeReasonType.COMPLIANCE : ContractFreezeReasonType.DISPUTE,
      );
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleDisputeOpened] Failed to freeze contract ${contractId}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Lắng nghe sự kiện giải quyết tranh chấp (dispute.resolved.v1 hoặc violation.appeal_resolved.v1)
   * Kích hoạt giải tỏa đóng băng và lập lịch TRIG_APPEAL_RESOLVED nếu khiếu nại được chấp thuận.
   */
  async handleViolationCaseResolved(rawEnvelope: EventEnvelope<{ contractId?: string; violationCaseId?: string; resolvedBy?: string; status?: string }>) {
    const envelope = normalizeEventEnvelope<{ contractId?: string; violationCaseId?: string; resolvedBy?: string; status?: string }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_VIOLATION_CASE_RESOLVED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ViolationEventPatterns.CASE_RESOLVED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    try {
      const { contractId, resolvedBy, status, violationCaseId } = envelope.payload || {};
      if (contractId && ['RESOLVED', 'REJECTED', 'CANCELLED'].includes(status || '')) {
        const remaining = await this.prisma.violationCase.count({
          where: { contractId, status: 'REPORTED' },
        });
        if (remaining === 0) {
          const contract = await this.prisma.contract.findUnique({
            where: { id: contractId },
            select: { isExecutionPaused: true },
          });
          if (contract?.isExecutionPaused) {
            await this.disputeFreezeService.unfreezeContractTriggers(
              contractId,
              resolvedBy || 'system',
              undefined,
              ContractFreezeReasonType.COMPLIANCE,
              violationCaseId,
            );
          }
        }
      }
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleViolationCaseResolved] Failed for event ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  async handleDisputeResolved(rawEnvelope: EventEnvelope<{ contractId: string; resolvedBy: string; notes?: string; disputeId?: string; appealId?: string; violationCaseId?: string; outcome?: string; decision?: string }>) {
    const envelope = normalizeEventEnvelope<{ contractId: string; resolvedBy: string; notes?: string; disputeId?: string; appealId?: string; violationCaseId?: string; outcome?: string; decision?: string }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_DISPUTE_RESOLVED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ViolationEventPatterns.APPEAL_RESOLVED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const { contractId, resolvedBy, notes, appealId, violationCaseId, disputeId, outcome, decision } = envelope.payload || {};
    if (!contractId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      const appealApproved = outcome === 'APPROVED' || decision === 'APPROVED';
      if (disputeId || (appealApproved && violationCaseId)) {
        await this.disputeFreezeService.unfreezeContractTriggers(
          contractId,
          resolvedBy || 'system',
          notes,
          disputeId ? ContractFreezeReasonType.DISPUTE : ContractFreezeReasonType.COMPLIANCE,
          disputeId || violationCaseId,
        );
      }

      if (appealApproved && appealId) {
        const appealTrigger = await this.prisma.triggerDefinition.findUnique({
          where: { code: 'TRIG_APPEAL_RESOLVED' },
          include: {
            versions: {
              where: { status: 'EFFECTIVE' },
              orderBy: { version: 'desc' },
              take: 1,
            },
          },
        });
        if (appealTrigger && appealTrigger.versions.length > 0) {
          await this.ledger.recordOrGetExecution({
            triggerVersionId: appealTrigger.versions[0].id,
            triggerCode: appealTrigger.code,
            contractId,
            occurrenceKey: `appeal_resolved_${appealId}`,
            idempotencyKey: `idemp_appeal_resolved_${appealId}`,
            inputSnapshot: {
              appealId,
              violationCaseId,
              outcome: 'APPROVED',
              resolvedBy: resolvedBy || 'system',
            },
            nextAttemptAt: new Date(),
          });
        }
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleDisputeResolved] Failed to unfreeze contract ${contractId}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Lắng nghe hóa đơn chuyển quá hạn (billing.invoice_marked_overdue.v1)
   * Lập lịch TRIG_PAYMENT_GRACE_EXCEED (Cure Period 10 ngày) và TRIG_PAYMENT_CRITICAL (sau khi hết Cure Period).
   */
  async handleInvoiceMarkedOverdue(rawEnvelope: EventEnvelope<{ invoiceId: string; contractId?: string; total?: number; overdueAt?: string; paymentDueDays?: number }>) {
    const envelope = normalizeEventEnvelope<{ invoiceId: string; contractId?: string; total?: number; overdueAt?: string; paymentDueDays?: number }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_INVOICE_OVERDUE;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || BillingEventPatterns.INVOICE_MARKED_OVERDUE,
      producer: envelope.source || ServiceEventSources.BILLING,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    const { invoiceId, contractId, total, overdueAt } = envelope.payload || {};
    if (!contractId || !invoiceId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      const isFrozen = await this.disputeFreezeService.isContractFrozen(contractId);
      if (isFrozen) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const [graceTrigger, criticalTrigger] = await Promise.all([
        this.prisma.triggerDefinition.findUnique({
          where: { code: 'TRIG_PAYMENT_GRACE_EXCEED' },
          include: { versions: { where: { status: 'EFFECTIVE' }, orderBy: { version: 'desc' }, take: 1 } },
        }),
        this.prisma.triggerDefinition.findUnique({
          where: { code: 'TRIG_PAYMENT_CRITICAL' },
          include: { versions: { where: { status: 'EFFECTIVE' }, orderBy: { version: 'desc' }, take: 1 } },
        }),
      ]);

      const overdueTime = overdueAt ? new Date(overdueAt).getTime() : Date.now();

      if (graceTrigger?.versions?.length) {
        await this.ledger.recordOrGetExecution({
          triggerVersionId: graceTrigger.versions[0].id,
          triggerCode: graceTrigger.code,
          contractId,
          occurrenceKey: `${invoiceId}_grace_exceed`,
          idempotencyKey: `idemp_grace_${invoiceId}`,
          inputSnapshot: {
            invoiceId,
            debtAmount: total || 0,
            curePeriodDays: 10,
            overdueAt: new Date(overdueTime).toISOString(),
          },
          nextAttemptAt: BusinessHoursFilter.scheduleExecutionTime(new Date(overdueTime), false, 5, 20),
        });
      }

      if (criticalTrigger?.versions?.length) {
        const criticalDate = new Date(overdueTime + 10 * 24 * 60 * 60 * 1000);
        await this.ledger.recordOrGetExecution({
          triggerVersionId: criticalTrigger.versions[0].id,
          triggerCode: criticalTrigger.code,
          contractId,
          occurrenceKey: `${invoiceId}_payment_critical`,
          idempotencyKey: `idemp_critical_${invoiceId}`,
          inputSnapshot: {
            invoiceId,
            debtAmount: total || 0,
            daysOverdue: 15,
            bypassBusinessHours: true,
          },
          nextAttemptAt: criticalDate,
        });
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleInvoiceMarkedOverdue] Failed for ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Lắng nghe đột biến sản lượng công tơ (metering.spike_detected.v1) -> lập lịch TRIG_METER_SPIKE_ALERT
   */
  async handleMeteringSpikeDetected(rawEnvelope: EventEnvelope<{ contractId: string; readingId: string; meterId?: string; currentConsumption: number; averageConsumption: number; ratioPercent?: number }>) {
    const envelope = normalizeEventEnvelope<{ contractId: string; readingId: string; meterId?: string; currentConsumption: number; averageConsumption: number; ratioPercent?: number }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_METERING_SPIKE;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || MeteringEventPatterns.SPIKE_DETECTED,
      producer: envelope.source || ServiceEventSources.BILLING,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    const { contractId, readingId, meterId, currentConsumption, averageConsumption, ratioPercent } = envelope.payload || {};
    if (!contractId || !readingId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      const trigger = await this.prisma.triggerDefinition.findUnique({
        where: { code: 'TRIG_METER_SPIKE_ALERT' },
        include: { versions: { where: { status: 'EFFECTIVE' }, orderBy: { version: 'desc' }, take: 1 } },
      });

      if (trigger?.versions?.length) {
        await this.ledger.recordOrGetExecution({
          triggerVersionId: trigger.versions[0].id,
          triggerCode: trigger.code,
          contractId,
          occurrenceKey: `spike_${readingId}`,
          idempotencyKey: `idemp_spike_${readingId}`,
          inputSnapshot: {
            readingId,
            meterId,
            currentConsumption,
            averageConsumption,
            ratioPercent,
            bypassBusinessHours: true,
          },
          nextAttemptAt: new Date(),
        });
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleMeteringSpikeDetected] Failed for ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Lắng nghe sự kiện bàn giao / hoàn tất cung ứng dịch vụ (contract.service_completed.v1)
   * Lập lịch TRIG_SILENT_ACCEPTANCE sau thời hạn nghiệm thu mặc định (ví dụ 48h)
   */
  async handleServiceCompleted(rawEnvelope: EventEnvelope<{ contractId: string; bookingId?: string; completedAt?: string; acceptanceDays?: number }>) {
    const envelope = normalizeEventEnvelope<{ contractId: string; bookingId?: string; completedAt?: string; acceptanceDays?: number }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_SERVICE_COMPLETED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || LegacyEventPatterns.CONTRACT_SERVICE_COMPLETED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const { contractId, bookingId, completedAt, acceptanceDays } = envelope.payload || {};
    if (!contractId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      const isFrozen = await this.disputeFreezeService.isContractFrozen(contractId);
      if (isFrozen) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const trigger = await this.prisma.triggerDefinition.findUnique({
        where: { code: 'TRIG_SILENT_ACCEPTANCE' },
        include: {
          versions: {
            where: { status: 'EFFECTIVE' },
            orderBy: { version: 'desc' },
            take: 1,
          },
        },
      });

      if (trigger && trigger.versions.length > 0) {
        const version = trigger.versions[0];
        const baseTime = completedAt ? new Date(completedAt).getTime() : Date.now();

        const contract = this.prisma.contract?.findUnique
          ? await this.prisma.contract.findUnique({
            where: { id: contractId },
            select: { id: true, termsParameters: true },
          })
          : null;
        const customHours = (contract?.termsParameters as any)?.silentAcceptanceHours;
        const durationHours = acceptanceDays ? acceptanceDays * 24 : (customHours || 48);
        const targetTime = new Date(baseTime + durationHours * 60 * 60 * 1000);

        await this.ledger.recordOrGetExecution({
          triggerVersionId: version.id,
          triggerCode: trigger.code,
          contractId,
          occurrenceKey: `${bookingId || 'booking'}_silent_acceptance`,
          idempotencyKey: `idemp_silent_${envelope.id}`,
          inputSnapshot: {
            bookingId,
            completedAt: new Date(baseTime).toISOString(),
            acceptancePeriodHours: durationHours,
          },
          nextAttemptAt: targetTime,
        });
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleServiceCompleted] Failed to process event ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Lắng nghe sự kiện giấy tờ pháp lý sắp hết hạn (compliance.document_expiring.v1)
   * Kích hoạt hoặc lập lịch TRIG_COMPLIANCE_WARN
   */
  async handleComplianceDocumentExpiring(
    rawEnvelope: EventEnvelope<{
      providerId: string;
      providerName?: string;
      documentId: string;
      documentType: string;
      documentName?: string;
      documentNumber?: string;
      expiryDate: string;
      daysRemaining: number;
    }>,
  ) {
    const envelope = normalizeEventEnvelope<{
      providerId: string;
      providerName?: string;
      documentId: string;
      documentType: string;
      documentName?: string;
      documentNumber?: string;
      expiryDate: string;
      daysRemaining: number;
    }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_COMPLIANCE_EXPIRING;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ComplianceEventPatterns.DOCUMENT_EXPIRING,
      producer: envelope.source || ServiceEventSources.IDENTITY,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const payload = envelope.payload;
    if (
      !payload?.providerId ||
      (envelope.source && !isIdentityEventSource(envelope.source))
    ) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      let contract = await this.prisma.contract.findFirst({
        where: {
          providerId: payload.providerId,
          status: { notIn: [ContractStatus.CANCELLED, ContractStatus.TERMINATED] },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, contractNumber: true, revision: true },
      });

      if (!contract) {
        contract = await this.prisma.contract.findFirst({
          where: { providerId: payload.providerId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, contractNumber: true, revision: true },
        });
      }

      if (!contract) {
        this.logger.warn(`[handleComplianceDocumentExpiring] Không tìm thấy bất kỳ hợp đồng nào cho Provider ${payload.providerId}. Bỏ qua kích hoạt trigger.`);
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const trigger = await this.prisma.triggerDefinition.findUnique({
        where: { code: 'TRIG_COMPLIANCE_WARN' },
        include: {
          versions: {
            where: { status: 'EFFECTIVE' },
            orderBy: { version: 'desc' },
            take: 1,
          },
        },
      });

      if (trigger && trigger.versions.length > 0) {
        const version = trigger.versions[0];
        const occurrenceKey = `comp_warn_${payload.documentId}_${new Date().toISOString().slice(0, 10)}`;

        const { execution } = await this.ledger.recordOrGetExecution({
          triggerVersionId: version.id,
          triggerCode: trigger.code,
          contractId: contract.id,
          occurrenceKey,
          idempotencyKey: `idemp_comp_warn_${envelope.id}`,
          inputSnapshot: {
            providerId: payload.providerId,
            documentType: payload.documentType,
            documentName: payload.documentName,
            documentNumber: payload.documentNumber,
            expiresAt: payload.expiryDate,
            daysRemaining: payload.daysRemaining,
          },
          nextAttemptAt: new Date(),
        });

        if (
          execution.status === TriggerExecutionStatus.SCHEDULED ||
          execution.status === TriggerExecutionStatus.EVALUATING
        ) {
          await this.prisma.$transaction(async (tx) => {
            await this.transitionFromScheduled(
              execution.id,
              execution.status,
              TriggerExecutionStatus.SUCCEEDED,
              {
                resultPayload: {
                  providerId: payload.providerId,
                  documentType: payload.documentType,
                  documentNumber: payload.documentNumber,
                  daysRemaining: payload.daysRemaining,
                  warned: true,
                },
              },
              tx,
            );
          });
        }
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleComplianceDocumentExpiring] Lỗi xử lý event ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Lắng nghe sự kiện giấy tờ pháp lý đã hết hạn (compliance.document_expired.v1)
   * Kích hoạt TRIG_COMPLIANCE_LOCK (High Risk -> Human Approval Gate / Violation Case)
   */
  async handleComplianceDocumentExpired(
    rawEnvelope: EventEnvelope<{
      providerId: string;
      providerName?: string;
      documentId: string;
      documentType: string;
      documentName?: string;
      documentNumber?: string;
      expiryDate: string;
      daysExpired: number;
    }>,
  ) {
    const envelope = normalizeEventEnvelope<{
      providerId: string;
      providerName?: string;
      documentId: string;
      documentType: string;
      documentName?: string;
      documentNumber?: string;
      expiryDate: string;
      daysExpired: number;
    }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_COMPLIANCE_EXPIRED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ComplianceEventPatterns.DOCUMENT_EXPIRED,
      producer: envelope.source || ServiceEventSources.IDENTITY,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const payload = envelope.payload;
    if (
      !payload?.providerId ||
      (envelope.source && !isIdentityEventSource(envelope.source))
    ) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      let contract = await this.prisma.contract.findFirst({
        where: {
          providerId: payload.providerId,
          status: { notIn: [ContractStatus.CANCELLED, ContractStatus.TERMINATED] },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, contractNumber: true, revision: true },
      });

      if (!contract) {
        contract = await this.prisma.contract.findFirst({
          where: { providerId: payload.providerId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, contractNumber: true, revision: true },
        });
      }

      if (!contract) {
        this.logger.warn(`[handleComplianceDocumentExpired] Không tìm thấy bất kỳ hợp đồng nào cho Provider ${payload.providerId}. Bỏ qua kích hoạt trigger.`);
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const trigger = await this.prisma.triggerDefinition.findUnique({
        where: { code: 'TRIG_COMPLIANCE_LOCK' },
        include: {
          versions: {
            where: { status: 'EFFECTIVE' },
            orderBy: { version: 'desc' },
            take: 1,
          },
        },
      });

      if (trigger && trigger.versions.length > 0) {
        const version = trigger.versions[0];
        const occurrenceKey = `comp_lock_${payload.documentId}_${new Date().toISOString().slice(0, 10)}`;

        const { execution } = await this.ledger.recordOrGetExecution({
          triggerVersionId: version.id,
          triggerCode: trigger.code,
          contractId: contract.id,
          occurrenceKey,
          idempotencyKey: `idemp_comp_lock_${envelope.id}`,
          inputSnapshot: {
            providerId: payload.providerId,
            documentType: payload.documentType,
            documentName: payload.documentName,
            documentNumber: payload.documentNumber,
            expiredAt: payload.expiryDate,
            daysExpired: payload.daysExpired,
          },
          nextAttemptAt: new Date(),
        });

        if (
          execution.status === TriggerExecutionStatus.SCHEDULED ||
          execution.status === TriggerExecutionStatus.EVALUATING
        ) {
          // Tuân thủ Invariant: Chế tài rủi ro cao yêu cầu Human Gate
          await this.prisma.$transaction(async (tx) => {
            await this.transitionFromScheduled(
              execution.id,
              execution.status,
              TriggerExecutionStatus.AWAITING_APPROVAL,
              {
                resultPayload: {
                  matched: true,
                  requiresApproval: true,
                  reason: `Giấy tờ tuân thủ pháp lý "${payload.documentName || payload.documentType}" đã quá hạn ${payload.daysExpired} ngày.`,
                },
              },
              tx,
            );

            let rule = await tx.violationRule.findFirst({
              where: { name: 'COMPLIANCE_DOCUMENT_EXPIRED' },
            });
            if (!rule) {
              rule = await tx.violationRule.create({
                data: {
                  name: 'COMPLIANCE_DOCUMENT_EXPIRED',
                  description: 'Giấy tờ tuân thủ pháp lý của Provider hết hiệu lực',
                  targetType: ViolationTargetType.PROVIDER,
                  isActive: true,
                  createdAt: new Date(),
                  updatedAt: new Date(),
                },
              });
            }

            await tx.violationCase.create({
              data: {
                violationRuleId: rule.id,
                contractId: contract.id,
                providerId: payload.providerId,
                reportedBy: payload.providerId,
                status: ViolationCaseStatus.REPORTED,
                description: `[Tự động] Đề xuất khóa/hạn chế: Giấy tờ "${payload.documentName || payload.documentType}" (Số: ${payload.documentNumber}) đã hết hạn từ ${payload.expiryDate}`,
                occurredAt: new Date(),
                isAutoGenerated: true,
                triggerExecutionId: execution.id,
                createdAt: new Date(),
                updatedAt: new Date(),
              },
            });

            await this.outboxService.publishLocal(tx, {
              aggregateType: EventAggregateTypes.CONTRACT,
              aggregateId: contract.id,
              aggregateRevision: contract.revision,
              orderingKey: contract.id,
              eventType: TriggerEventPatterns.AWAITING_APPROVAL,
              payload: {
                executionId: execution.id,
                triggerCode: 'TRIG_COMPLIANCE_LOCK',
                providerId: payload.providerId,
                documentType: payload.documentType,
                documentName: payload.documentName,
                evaluatedAt: new Date().toISOString(),
              },
            });
          });
        }
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleComplianceDocumentExpired] Lỗi xử lý event ${envelope.id}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Internal RPC: Kiểm tra điều kiện an toàn trước khi Identity Service xóa/ẩn PII (NĐ 13/2023/NĐ-CP).
   * Bắt buộc: 0 LegalHold ACTIVE, 0 ViolationCase đang mở (REPORTED/IN_DISPUTE), 0 hợp đồng còn hiệu lực khác của customer.
   */
  async checkPiiPurgeSafety(payload: { contractId: string; customerId?: string }) {
    const contract = await this.prisma.contract.findUnique({
      where: { id: payload.contractId },
      select: { id: true, customerId: true, status: true, endDate: true, updatedAt: true },
    });

    if (!contract) {
      return {
        safeToPurge: false,
        contractId: payload.contractId,
        customerId: payload.customerId || null,
        activeLegalHolds: 0,
        openViolationCases: 0,
        activeOtherContracts: 0,
        reason: 'CONTRACT_NOT_FOUND',
      };
    }

    const customerId = payload.customerId || contract.customerId;
    const [activeLegalHolds, openViolationCases, activeOtherContracts] = await Promise.all([
      this.prisma.legalHold.count({
        where: { contractId: contract.id, status: 'ACTIVE' as any },
      }),
      this.prisma.violationCase.count({
        where: {
          contractId: contract.id,
          status: { in: [ViolationCaseStatus.REPORTED] },
        },
      }),
      customerId
        ? this.prisma.contract.count({
          where: {
            customerId,
            id: { not: contract.id },
            status: {
              in: [
                ContractStatus.DRAFT,
                ContractStatus.PENDING_SIGNATURE,
                ContractStatus.PENDING_PAYMENT,
                ContractStatus.ACTIVE,
              ],
            },
          },
        })
        : Promise.resolve(0),
    ]);

    const safeToPurge =
      activeLegalHolds === 0 && openViolationCases === 0 && activeOtherContracts === 0;

    return {
      safeToPurge,
      contractId: contract.id,
      customerId,
      activeLegalHolds,
      openViolationCases,
      activeOtherContracts,
      reason: safeToPurge
        ? 'OK'
        : activeLegalHolds > 0
          ? 'ACTIVE_LEGAL_HOLD'
          : openViolationCases > 0
            ? 'OPEN_VIOLATION_CASE'
            : 'CUSTOMER_HAS_OTHER_ACTIVE_CONTRACTS',
    };
  }

  /**
   * Internal RPC: Admin xử lý Human Gate cho TRIG_INTEGRITY_TAMPER (ADMIN_SECURITY_UNLOCK).
   * Cho phép mở băng hợp đồng sau khi kiểm chứng tính toàn vẹn hoặc chấm dứt hợp đồng vi phạm bảo mật.
   */
  async listIntegrityTamperAlerts(payload?: {
    status?: 'AWAITING_APPROVAL' | 'SUCCEEDED' | 'ALL';
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(payload?.page || 1));
    const limit = Math.min(100, Math.max(1, Number(payload?.limit || 20)));
    const statusFilter = payload?.status && payload.status !== 'ALL' ? payload.status : undefined;

    const where: any = {
      triggerVersion: {
        triggerDefinition: {
          code: 'TRIG_INTEGRITY_TAMPER',
        },
      },
      ...(statusFilter ? { status: statusFilter } : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.triggerExecution.count({ where }),
      this.prisma.triggerExecution.findMany({
        where,
        include: {
          contract: {
            select: {
              id: true,
              contractNumber: true,
              providerId: true,
              customerId: true,
              status: true,
              revision: true,
              isExecutionPaused: true,
              updatedAt: true,
              files: {
                select: {
                  id: true,
                  hashContract: true,
                  pdfUrl: true,
                },
                orderBy: { id: 'desc' },
                take: 1,
              },
            },
          },
          triggerVersion: {
            include: {
              triggerDefinition: {
                select: {
                  code: true,
                  name: true,
                  riskLevel: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      items: rows.map((row) => ({
        executionId: row.id,
        executionKey: row.executionKey,
        executionStatus: row.status,
        triggerCode: row.triggerVersion?.triggerDefinition?.code || 'TRIG_INTEGRITY_TAMPER',
        triggerName: row.triggerVersion?.triggerDefinition?.name || 'Cảnh báo toàn vẹn hợp đồng',
        riskLevel: row.triggerVersion?.triggerDefinition?.riskLevel || 'HIGH',
        contractId: row.contractId,
        contractNumber: row.contract?.contractNumber || '',
        providerId: row.contract?.providerId || '',
        customerId: row.contract?.customerId || '',
        contractStatus: row.contract?.status || 'ACTIVE',
        contractRevision: row.contract?.revision ?? 1,
        isExecutionPaused: Boolean(row.contract?.isExecutionPaused),
        latestFileHash: row.contract?.files?.[0]?.hashContract || null,
        latestPdfUrl: row.contract?.files?.[0]?.pdfUrl || null,
        inputSnapshot: row.inputSnapshot,
        resultPayload: row.resultPayload,
        executedAt: row.executedAt,
        createdAt: row.createdAt,
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async resolveIntegrityTamper(payload: {
    contractId: string;
    executionId?: string;
    adminUserId: string;
    resolution: 'UNFREEZE' | 'TERMINATE';
    reason?: string;
  }) {
    const execution = payload.executionId
      ? await this.prisma.triggerExecution.findUnique({ where: { id: payload.executionId } })
      : await this.prisma.triggerExecution.findFirst({
        where: {
          contractId: payload.contractId,
          triggerVersion: { triggerDefinition: { code: 'TRIG_INTEGRITY_TAMPER' } },
          status: TriggerExecutionStatus.AWAITING_APPROVAL,
        },
        orderBy: { createdAt: 'desc' },
      });

    if (!execution || execution.contractId !== payload.contractId) {
      return {
        resolved: false,
        reason: 'INTEGRITY_EXECUTION_NOT_FOUND',
      };
    }

    if (execution.status !== TriggerExecutionStatus.AWAITING_APPROVAL) {
      return {
        resolved: true,
        alreadyResolved: true,
        executionId: execution.id,
        status: execution.status,
      };
    }

    const adminUserId = payload.adminUserId || 'admin';
    const note = payload.reason || `Admin ${payload.resolution} integrity lock`;
    const prevPayload =
      typeof execution.resultPayload === 'object' && execution.resultPayload
        ? (execution.resultPayload as Record<string, any>)
        : {};

    if (payload.resolution === 'TERMINATE') {
      await this.prisma.$transaction(async (tx) => {
        const contract = await tx.contract.update({
          where: { id: payload.contractId },
          data: {
            status: ContractStatus.TERMINATED,
            isExecutionPaused: true,
            revision: { increment: 1 },
            updatedAt: new Date(),
          },
        });

        await this.ledger.transitionStatus(
          execution.id,
          TriggerExecutionStatus.SUCCEEDED,
          {
            resultPayload: {
              ...prevPayload,
              adminResolution: 'TERMINATE',
              approvedBy: adminUserId,
              approvedAt: new Date().toISOString(),
              resolvedBy: adminUserId,
              reason: note,
            },
          },
          tx,
        );

        await this.outboxService.publishLocal(tx, {
          aggregateType: EventAggregateTypes.CONTRACT,
          aggregateId: contract.id,
          aggregateRevision: contract.revision,
          orderingKey: contract.id,
          eventType: ContractEventPatterns.TERMINATED,
          payload: {
            contractId: contract.id,
            contractNumber: contract.contractNumber,
            providerId: contract.providerId,
            customerId: contract.customerId,
            reason: note,
            terminatedBy: adminUserId,
            executionId: execution.id,
          },
        });
      });

      return {
        resolved: true,
        resolution: 'TERMINATE',
        executionId: execution.id,
        contractId: payload.contractId,
      };
    }

    await this.ledger.transitionStatus(execution.id, TriggerExecutionStatus.SUCCEEDED, {
      resultPayload: {
        ...prevPayload,
        adminResolution: 'UNFREEZE',
        approvedBy: adminUserId,
        approvedAt: new Date().toISOString(),
        resolvedBy: adminUserId,
        reason: note,
      },
    });

    await this.disputeFreezeService.unfreezeContractTriggers(
      payload.contractId,
      adminUserId,
      note,
      ContractFreezeReasonType.ADMIN,
      execution.id,
    );

    return {
      resolved: true,
      resolution: 'UNFREEZE',
      executionId: execution.id,
      contractId: payload.contractId,
    };
  }

  /**
   * Fact hủy lịch dịch vụ ngoài (catalog.booking.cancelled.v1):
   * Lập lịch đánh giá TRIG_LATE_CANCELLATION nếu khách hủy sát giờ hẹn (< 2 giờ).
   */
  async handleBookingCancelled(
    rawEnvelope: EventEnvelope<{
      contractId: string;
      bookingId?: string;
      appointmentTime?: string;
      cancelledAt?: string;
      hoursBeforeAppointment?: number;
      feeRate?: number;
    }>,
  ) {
    const envelope = normalizeEventEnvelope<{
      contractId: string;
      bookingId?: string;
      appointmentTime?: string;
      cancelledAt?: string;
      hoursBeforeAppointment?: number;
      feeRate?: number;
    }>(rawEnvelope);
    const consumerName = InboxConsumerNames.TRIGGER_BOOKING_CANCELLED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || LegacyEventPatterns.CATALOG_BOOKING_CANCELLED,
      producer: envelope.source || ServiceEventSources.CATALOG,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    const { contractId, bookingId, appointmentTime, cancelledAt, hoursBeforeAppointment, feeRate } =
      envelope.payload || {};
    if (!contractId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      const isFrozen = await this.disputeFreezeService.isContractFrozen(contractId);
      if (isFrozen) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return;
      }

      const lateCancelTrigger = await this.prisma.triggerDefinition.findUnique({
        where: { code: 'TRIG_LATE_CANCELLATION' },
        include: { versions: { where: { status: 'EFFECTIVE' }, orderBy: { version: 'desc' }, take: 1 } },
      });

      if (lateCancelTrigger?.versions?.length) {
        let computedHours = hoursBeforeAppointment;
        if (computedHours === undefined && appointmentTime) {
          const apptMs = new Date(appointmentTime).getTime();
          const cancelMs = cancelledAt ? new Date(cancelledAt).getTime() : Date.now();
          computedHours = Math.max(0, Number(((apptMs - cancelMs) / (1000 * 60 * 60)).toFixed(2)));
        }

        const refKey = bookingId || envelope.id;
        await this.ledger.recordOrGetExecution({
          triggerVersionId: lateCancelTrigger.versions[0].id,
          triggerCode: lateCancelTrigger.code,
          contractId,
          occurrenceKey: `late_cancel_${refKey}`,
          idempotencyKey: `idemp_late_cancel_${refKey}`,
          inputSnapshot: {
            bookingId,
            appointmentTime,
            cancelledAt: cancelledAt || new Date().toISOString(),
            hoursBeforeAppointment: computedHours ?? 0,
            feeRate: feeRate ?? 0.08,
            bypassBusinessHours: true,
          },
          nextAttemptAt: new Date(),
        });
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleBookingCancelled] Failed for contract ${contractId}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }
}
