import { Controller, Logger, Optional } from '@nestjs/common';
import { EventPattern, MessagePattern, Payload } from '@nestjs/microservices';
import { EventEnvelope, TriggerRpcPatterns } from '@app/common';
import { TriggerEventsService } from './trigger-events.service';
import { ContractProjectionService } from '../../projections/contract-projection.service';
import { SagaOrchestratorService } from '../../sagas/saga-orchestrator.service';
import {
  BillingEventPatterns,
  ContractEventPatterns,
  ComplianceEventPatterns,
  MeteringEventPatterns,
  ViolationEventPatterns,
} from '@app/common/constants/event.patterns';
import { normalizeEventEnvelope } from '@app/common';

@Controller()
export class TriggerEventsController {
  private readonly logger = new Logger(TriggerEventsController.name);

  constructor(
    private readonly service: TriggerEventsService,
    @Optional() private readonly projectionService?: ContractProjectionService,
    @Optional() private readonly sagaOrchestrator?: SagaOrchestratorService,
  ) {}

  @EventPattern(ContractEventPatterns.SIGNED)
  async onContractSigned(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${ContractEventPatterns.SIGNED}`);
    await this.service.handleContractSigned(envelope);
  }

  @EventPattern(ContractEventPatterns.ACTIVATED)
  async onContractActivated(@Payload() envelope: EventEnvelope<any>) {
    const normalized = normalizeEventEnvelope(envelope);
    this.logger.debug(`[TriggerEventsController] Received ${normalized?.eventType || ContractEventPatterns.ACTIVATED}`);
    await this.service.handleContractActivated(normalized);
  }

  @EventPattern(BillingEventPatterns.INVOICE_ISSUED)
  async onInvoiceIssued(@Payload() envelope: EventEnvelope<any>) {
    const normalized = normalizeEventEnvelope(envelope);
    this.logger.debug(`[TriggerEventsController] Received ${normalized?.eventType || BillingEventPatterns.INVOICE_ISSUED}`);
    await this.projectionService?.handleInvoiceSummaryEvent(normalized);
    await this.service.handleInvoiceIssued(normalized);
    const data = (normalized as any)?.data ?? normalized?.payload ?? {};
    const sagaId = (normalized as any)?.sagaid || (normalized as any)?.sagaId || data?.sagaId;
    if (sagaId && this.sagaOrchestrator) {
      await this.sagaOrchestrator
        .resolveInvoiceProvisioningReply({
          sagaId,
          invoiceId: data?.invoiceId || data?.id || null,
        })
        .catch(() => undefined);
    }
  }

  @EventPattern(BillingEventPatterns.INVOICE_MARKED_OVERDUE)
  async onInvoiceMarkedOverdue(@Payload() envelope: EventEnvelope<any>) {
    const normalized = normalizeEventEnvelope(envelope);
    this.logger.debug(`[TriggerEventsController] Received ${normalized?.eventType || BillingEventPatterns.INVOICE_MARKED_OVERDUE}`);
    await this.projectionService?.handleInvoiceSummaryEvent(normalized);
    await this.service.handleInvoiceMarkedOverdue(normalized);
  }

  @EventPattern(MeteringEventPatterns.SPIKE_DETECTED)
  async onMeteringSpikeDetected(@Payload() envelope: EventEnvelope<any>) {
    const normalized = normalizeEventEnvelope(envelope);
    this.logger.debug(`[TriggerEventsController] Received ${normalized?.eventType || MeteringEventPatterns.SPIKE_DETECTED}`);
    await this.service.handleMeteringSpikeDetected(normalized);
  }

  @EventPattern(ViolationEventPatterns.CASE_CREATED)
  async onViolationCaseCreated(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${ViolationEventPatterns.CASE_CREATED}`);
    await this.service.handleDisputeOpened(normalizeEventEnvelope(envelope));
  }

  @EventPattern(ViolationEventPatterns.APPEAL_RESOLVED)
  async onViolationAppealResolved(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${ViolationEventPatterns.APPEAL_RESOLVED}`);
    await this.service.handleDisputeResolved(normalizeEventEnvelope(envelope));
  }

  @EventPattern(ViolationEventPatterns.CASE_RESOLVED)
  async onViolationCaseResolved(@Payload() envelope: EventEnvelope<any>) {
    await this.service.handleViolationCaseResolved(normalizeEventEnvelope(envelope));
  }

  @EventPattern(ComplianceEventPatterns.DOCUMENT_EXPIRING)
  async onComplianceDocumentExpiring(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${envelope?.eventType || ComplianceEventPatterns.DOCUMENT_EXPIRING}`);
    await this.service.handleComplianceDocumentExpiring(envelope);
  }

  @EventPattern(ComplianceEventPatterns.DOCUMENT_EXPIRED)
  async onComplianceDocumentExpired(@Payload() envelope: EventEnvelope<any>) {
    const normalized = normalizeEventEnvelope(envelope);
    this.logger.debug(`[TriggerEventsController] Received ${normalized?.eventType || ComplianceEventPatterns.DOCUMENT_EXPIRED}`);
    await this.service.handleComplianceDocumentExpired(normalized);
  }

  @MessagePattern({ cmd: TriggerRpcPatterns.LIST_TAMPER_ALERTS })
  listIntegrityTamperAlerts(
    @Payload()
    payload: {
      status?: 'AWAITING_APPROVAL' | 'SUCCEEDED' | 'ALL';
      page?: number;
      limit?: number;
    },
  ) {
    return this.service.listIntegrityTamperAlerts(payload);
  }

  @MessagePattern({ cmd: TriggerRpcPatterns.RESOLVE_TAMPER })
  resolveIntegrityTamper(
    @Payload()
    payload: {
      contractId: string;
      executionId?: string;
      adminUserId: string;
      resolution: 'UNFREEZE' | 'TERMINATE';
      reason?: string;
    },
  ) {
    return this.service.resolveIntegrityTamper(payload);
  }
}

