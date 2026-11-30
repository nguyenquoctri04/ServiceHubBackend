import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { InboxService } from '@app/common/reliability/inbox.service';
import { OutboxService } from '@app/common/reliability/outbox.service';
import { DisputeFreezeService } from '../dispute/dispute-freeze.service';
import { TriggerExecutionLedgerService } from '../ledger/trigger-execution-ledger.service';
import { BusinessHoursFilter } from '../scheduler/business-hours.filter';
import { TriggerExecutionStatus, ContractStatus, ViolationCaseStatus, ViolationTargetType } from '@prisma/client-contract';

export interface EventEnvelope<T = any> {
  id: string;
  eventType: string;
  source: string;
  orderingKey?: string;
  payload: T;
  timestamp: string;
}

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
   * Fact tức thời: Hóa đơn đã thanh toán thành công (billing.invoice_paid.v1)
   * Kích hoạt TRIG_PAYMENT_SUCCESS: Gạch nợ, chuyển PENDING_PAYMENT sang ACTIVE nếu đủ điều kiện
   */
  async handleInvoicePaid(envelope: EventEnvelope<{ contractId: string; invoiceId: string; amount?: number; isPrepayment?: boolean }>) {
    const consumerName = 'trigger-invoice-paid-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) {
      this.logger.debug(`[handleInvoicePaid] Event ${envelope.id} already processed. Skipping.`);
      return;
    }

    const { contractId, invoiceId, amount, isPrepayment } = envelope.payload || {};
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
            receivedAt: new Date().toISOString(),
          },
        });

        // Mark execution succeeded
        if (execution.status === TriggerExecutionStatus.SCHEDULED) {
          await this.ledger.transitionStatus(execution.id, TriggerExecutionStatus.SUCCEEDED, {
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
   * Fact kích hoạt hợp đồng thành công (contract.activated.v1)
   * Kích hoạt TRIG_CONTRACT_ACTIVATE & ghi nhận Sổ cái Ledger an toàn
   */
  async handleContractActivated(envelope: EventEnvelope<{ contractId: string; contractNumber?: string; providerId?: string; customerId?: string; roomId?: string; activatedAt?: string }>) {
    const consumerName = 'trigger-contract-activated-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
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

        if (execution.status === TriggerExecutionStatus.SCHEDULED) {
          await this.ledger.transitionStatus(execution.id, TriggerExecutionStatus.SUCCEEDED, {
            resultPayload: {
              contractNumber,
              activatedAt: activatedAt || new Date().toISOString(),
              recordedVia: 'contract.activated.v1',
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
  async handleInvoiceIssued(envelope: EventEnvelope<{ contractId: string; invoiceId: string; dueDate: string; totalAmount: number }>) {
    const consumerName = 'trigger-invoice-issued-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const { contractId, invoiceId, dueDate, totalAmount } = envelope.payload || {};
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
  async handleDisputeOpened(envelope: EventEnvelope<{ contractId: string; reason: string; disputeId?: string }>) {
    const consumerName = 'trigger-dispute-opened-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const { contractId, reason, disputeId } = envelope.payload || {};
    if (!contractId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      await this.disputeFreezeService.freezeContractTriggers(contractId, reason || 'Tranh chấp hợp đồng', disputeId);
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleDisputeOpened] Failed to freeze contract ${contractId}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Lắng nghe sự kiện giải quyết tranh chấp (dispute.resolved.v1 hoặc violation.appeal_resolved.v1)
   * Kích hoạt giải tỏa đóng băng và khôi phục các trigger về SCHEDULED
   */
  async handleDisputeResolved(envelope: EventEnvelope<{ contractId: string; resolvedBy: string; notes?: string }>) {
    const consumerName = 'trigger-dispute-resolved-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const { contractId, resolvedBy, notes } = envelope.payload || {};
    if (!contractId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return;
    }

    try {
      await this.disputeFreezeService.unfreezeContractTriggers(contractId, resolvedBy || 'system', notes);
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(`[handleDisputeResolved] Failed to unfreeze contract ${contractId}: ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Lắng nghe sự kiện bàn giao / hoàn tất cung ứng dịch vụ (contract.service_completed.v1)
   * Lập lịch TRIG_SILENT_ACCEPTANCE sau thời hạn nghiệm thu mặc định (ví dụ 48h)
   */
  async handleServiceCompleted(envelope: EventEnvelope<{ contractId: string; bookingId?: string; completedAt?: string; acceptanceDays?: number }>) {
    const consumerName = 'trigger-service-completed-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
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
    envelope: EventEnvelope<{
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
    const consumerName = 'trigger-compliance-expiring-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const payload = envelope.payload;
    if (!payload?.providerId || (envelope.source && envelope.source !== 'identity-service')) {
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

        if (execution.status === TriggerExecutionStatus.SCHEDULED) {
          await this.prisma.$transaction(async (tx) => {
            await this.outboxService.publishLocal(tx, {
              aggregateType: 'Contract',
              aggregateId: contract.id,
              aggregateRevision: contract.revision,
              orderingKey: contract.id,
              eventType: 'compliance.document_expiring.v1',
              payload: {
                contractId: contract.id,
                contractNumber: contract.contractNumber,
                providerId: payload.providerId,
                documentId: payload.documentId,
                documentType: payload.documentType,
                documentNumber: payload.documentNumber,
                expiresAt: payload.expiryDate,
                daysRemaining: payload.daysRemaining,
                warnedAt: new Date().toISOString(),
                message: `Cảnh báo tuân thủ: Giấy tờ "${payload.documentName || payload.documentType}" (Số: ${payload.documentNumber}) sẽ hết hạn sau ${payload.daysRemaining} ngày. Vui lòng cập nhật gia hạn hồ sơ.`,
                executionId: execution.id,
              },
            });

            await this.ledger.transitionStatus(
              execution.id,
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
    envelope: EventEnvelope<{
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
    const consumerName = 'trigger-compliance-expired-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) return;

    const payload = envelope.payload;
    if (!payload?.providerId || (envelope.source && envelope.source !== 'identity-service')) {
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

        if (execution.status === TriggerExecutionStatus.SCHEDULED) {
          // Tuân thủ Invariant: Chế tài rủi ro cao yêu cầu Human Gate
          await this.prisma.$transaction(async (tx) => {
            await this.ledger.transitionStatus(
              execution.id,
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
              aggregateType: 'Contract',
              aggregateId: contract.id,
              aggregateRevision: contract.revision,
              orderingKey: contract.id,
              eventType: 'compliance.provider_locked.v1',
              payload: {
                executionId: execution.id,
                contractId: contract.id,
                contractNumber: contract.contractNumber,
                providerId: payload.providerId,
                documentType: payload.documentType,
                documentNumber: payload.documentNumber,
                expiredAt: payload.expiryDate,
                daysExpired: payload.daysExpired,
                message: `Đã phát hiện giấy tờ pháp lý "${payload.documentName || payload.documentType}" hết hạn. Đã tạo vụ việc vi phạm để Admin duyệt khóa quyền.`,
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
}
