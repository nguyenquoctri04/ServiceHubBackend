import { Controller, Injectable, Logger } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { AuditAction } from '@prisma/client-audit';
import {
  BillingEventPatterns,
  ComplianceEventPatterns,
  ContractEventPatterns,
  EventEnvelope,
  InboxConsumerNames,
  InboxService,
  normalizeEventEnvelope,
  SecurityEventPatterns,
  ServiceEventSources,
  TriggerEventPatterns,
} from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditLogsService } from './audit-logs.service';

const SENSITIVE_KEY_PATTERN =
  /password|passcode|secret|token|signature|cccd|cmnd|idnumber|documentnumber|taxcode|frontimage|backimage|selfieimage|ocrrawdata|numbercard|email|phone|address/i;

export function redactAuditPayload(value: unknown, depth = 0): unknown {
  if (depth > 5 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactAuditPayload(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactAuditPayload(val, depth + 1);
      }
    }
    return out;
  }
  return value;
}

@Injectable()
export class AuditEventsService {
  private readonly logger = new Logger(AuditEventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly auditLogsService: AuditLogsService,
  ) {}

  private resolveAuditAction(eventType: string): AuditAction {
    if (eventType === ContractEventPatterns.SIGNED) {
      return AuditAction.SIGN_CONTRACT;
    }
    if (eventType === ContractEventPatterns.TERMINATED || eventType === ContractEventPatterns.CANCELLED) {
      return AuditAction.TERMINATE_CONTRACT;
    }
    if (eventType === ContractEventPatterns.VIOLATION_CASE_CREATED) {
      return AuditAction.CREATE_VIOLATION;
    }
    if (eventType === ContractEventPatterns.APPEAL_REMEDIED) {
      return AuditAction.REVIEW_APPEAL;
    }
    if (eventType === ContractEventPatterns.RESTRICTION_LIFTED) {
      return AuditAction.RESTRICT_CUSTOMER;
    }
    if (
      eventType === ComplianceEventPatterns.PROVIDER_LOCK_APPROVED ||
      eventType === ComplianceEventPatterns.PROVIDER_LOCKED
    ) {
      return AuditAction.UPDATE_PROVIDER;
    }
    if (eventType === BillingEventPatterns.VIOLATION_REFUND_APPROVED) {
      return AuditAction.OTHER;
    }
    if (
      eventType === ContractEventPatterns.EXPIRED ||
      eventType === ContractEventPatterns.ACTIVATED ||
      eventType === ContractEventPatterns.RENEWAL_APPROVED ||
      eventType === ContractEventPatterns.RENEWAL_REJECTED ||
      eventType === ContractEventPatterns.TRIGGERS_FROZEN ||
      eventType === ContractEventPatterns.TRIGGERS_RESUMED ||
      eventType === ContractEventPatterns.PENALTY_ENFORCED
    ) {
      return AuditAction.UPDATE_CONTRACT;
    }
    return AuditAction.OTHER;
  }

  async handleAuditEvent(rawEnvelope: EventEnvelope<Record<string, any>>) {
    const envelope = normalizeEventEnvelope<Record<string, any>>(rawEnvelope);
    if (!envelope?.id || !envelope?.eventType) {
      return { skipped: true, reason: 'INVALID_ENVELOPE' };
    }

    const consumerName = InboxConsumerNames.auditEventConsumer(envelope.eventType);
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source || ServiceEventSources.UNKNOWN,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) {
      return { deduplicated: true };
    }

    try {
      const payload = envelope.payload || {};
      const entityId =
        payload.contractId ||
        payload.invoiceId ||
        payload.executionId ||
        payload.providerId ||
        envelope.aggregateId ||
        undefined;

      const sanitized = redactAuditPayload(payload) as Record<string, any>;
      const actorId =
        payload.approvedBy || payload.adminId || payload.terminatedBy || payload.resumedBy || payload.actorId || undefined;

      await this.auditLogsService.createLog({
        userId: typeof actorId === 'string' && /^[0-9a-f-]{36}$/i.test(actorId) ? actorId : undefined,
        serviceName: envelope.source || 'servicehub-events',
        action: this.resolveAuditAction(envelope.eventType),
        entityType: envelope.aggregateType || (payload.invoiceId ? 'Invoice' : 'Contract'),
        entityId: typeof entityId === 'string' ? entityId : undefined,
        newData: {
          eventId: envelope.id,
          eventType: envelope.eventType,
          occurredAt: envelope.occurredAt,
          payload: sanitized,
        },
        description:
          typeof payload.message === 'string' && payload.message.length > 0
            ? `[${envelope.eventType}] ${payload.message}`
            : `Recorded domain event ${envelope.eventType}`,
      });

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return { recorded: true, eventType: envelope.eventType };
    } catch (err: any) {
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      this.logger.error(`[AuditEventsService] Failed event ${envelope.id}: ${err?.message || err}`);
      throw err;
    }
  }
}

@Controller()
export class AuditEventsController {
  constructor(private readonly service: AuditEventsService) {}

  @EventPattern(SecurityEventPatterns.INTEGRITY_TAMPER_DETECTED)
  onTamperDetected(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(TriggerEventPatterns.AWAITING_APPROVAL)
  onTriggerAwaitingApproval(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(TriggerEventPatterns.EXECUTED_SAFE)
  onTriggerExecutedSafe(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ComplianceEventPatterns.DOCUMENT_EXPIRING)
  onDocExpiring(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ComplianceEventPatterns.DOCUMENT_EXPIRED)
  onDocExpired(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ComplianceEventPatterns.PROVIDER_LOCKED)
  onProviderLocked(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ComplianceEventPatterns.PROVIDER_LOCK_APPROVED)
  onProviderLockApproved(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ComplianceEventPatterns.PII_PURGED)
  onPiiPurged(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ComplianceEventPatterns.PII_PURGE_BLOCKED)
  onPiiPurgeBlocked(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.SIGNED)
  onContractSigned(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.TERMINATED)
  onContractTerminated(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.CANCELLED)
  onContractCancelled(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.EXPIRED)
  onContractExpired(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.ACTIVATED)
  onContractActivated(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.RENEWAL_APPROVED)
  onContractRenewalApproved(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.RENEWAL_REJECTED)
  onContractRenewalRejected(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(BillingEventPatterns.VIOLATION_REFUND_APPROVED)
  onViolationRefundApproved(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.TRIGGERS_FROZEN)
  onTriggersFrozen(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.TRIGGERS_RESUMED)
  onTriggersResumed(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.VIOLATION_CASE_CREATED)
  onViolationCaseCreated(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.PENALTY_ENFORCED)
  onPenaltyEnforced(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.RESTRICTION_LIFTED)
  onRestrictionLifted(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.APPEAL_REMEDIED)
  onAppealRemedied(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(BillingEventPatterns.PENALTY_IMPOSED)
  onBillingPenaltyImposed(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(BillingEventPatterns.REFUND_REQUESTED)
  onBillingRefundRequested(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(BillingEventPatterns.ESCROW_RELEASE_REQUESTED)
  onBillingEscrowRelease(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }

  @EventPattern(BillingEventPatterns.WARRANTY_DEPOSIT_RELEASED)
  onBillingWarrantyRelease(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleAuditEvent(envelope);
  }
}
