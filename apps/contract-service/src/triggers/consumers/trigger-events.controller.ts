import { Controller, Logger } from '@nestjs/common';
import { EventPattern, MessagePattern, Payload } from '@nestjs/microservices';
import { TriggerEventsService, EventEnvelope } from './trigger-events.service';
import {
  BillingEventPatterns,
  ContractEventPatterns,
  ComplianceEventPatterns,
  MeteringEventPatterns,
  DisputeEventPatterns,
  ViolationEventPatterns,
  ServicesEventPatterns,
} from '@app/common/constants/event.patterns';

@Controller()
export class TriggerEventsController {
  private readonly logger = new Logger(TriggerEventsController.name);

  constructor(private readonly service: TriggerEventsService) {}

  @EventPattern(ContractEventPatterns.ACTIVATED)
  async onContractActivated(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${envelope?.eventType || 'contract.activated.v1'}`);
    await this.service.handleContractActivated(envelope);
  }

  @EventPattern(BillingEventPatterns.INVOICE_ISSUED)
  async onInvoiceIssued(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${envelope?.eventType || BillingEventPatterns.INVOICE_ISSUED}`);
    await this.service.handleInvoiceIssued(envelope);
  }

  @EventPattern(BillingEventPatterns.INVOICE_MARKED_OVERDUE)
  async onInvoiceMarkedOverdue(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${envelope?.eventType || BillingEventPatterns.INVOICE_MARKED_OVERDUE}`);
    await this.service.handleInvoiceMarkedOverdue(envelope);
  }

  @EventPattern(MeteringEventPatterns.SPIKE_DETECTED)
  async onMeteringSpikeDetected(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${envelope?.eventType || MeteringEventPatterns.SPIKE_DETECTED}`);
    await this.service.handleMeteringSpikeDetected(envelope);
  }

  @EventPattern(DisputeEventPatterns.OPENED)
  async onDisputeOpened(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${DisputeEventPatterns.OPENED}`);
    await this.service.handleDisputeOpened(envelope);
  }

  @EventPattern(ViolationEventPatterns.CASE_CREATED)
  async onViolationCaseCreated(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${ViolationEventPatterns.CASE_CREATED}`);
    await this.service.handleDisputeOpened(envelope);
  }

  @EventPattern(DisputeEventPatterns.RESOLVED)
  async onDisputeResolved(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${DisputeEventPatterns.RESOLVED}`);
    await this.service.handleDisputeResolved(envelope);
  }

  @EventPattern(ViolationEventPatterns.APPEAL_RESOLVED)
  async onViolationAppealResolved(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${ViolationEventPatterns.APPEAL_RESOLVED}`);
    await this.service.handleDisputeResolved(envelope);
  }

  @EventPattern(ContractEventPatterns.SERVICE_COMPLETED)
  async onServiceCompleted(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${ContractEventPatterns.SERVICE_COMPLETED}`);
    await this.service.handleServiceCompleted(envelope);
  }

  @EventPattern(ServicesEventPatterns.BOOKING_COMPLETED)
  async onCatalogBookingCompleted(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${ServicesEventPatterns.BOOKING_COMPLETED}`);
    await this.service.handleServiceCompleted(envelope);
  }

  @EventPattern(ServicesEventPatterns.BOOKING_CANCELLED)
  async onCatalogBookingCancelled(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${ServicesEventPatterns.BOOKING_CANCELLED}`);
    await this.service.handleBookingCancelled(envelope);
  }

  @EventPattern(ComplianceEventPatterns.DOCUMENT_EXPIRING)
  async onComplianceDocumentExpiring(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${envelope?.eventType || ComplianceEventPatterns.DOCUMENT_EXPIRING}`);
    await this.service.handleComplianceDocumentExpiring(envelope);
  }

  @EventPattern(ComplianceEventPatterns.DOCUMENT_EXPIRED)
  async onComplianceDocumentExpired(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received ${envelope?.eventType || ComplianceEventPatterns.DOCUMENT_EXPIRED}`);
    await this.service.handleComplianceDocumentExpired(envelope);
  }

  @MessagePattern({ cmd: 'triggers.compliance.checkPiiSafety' })
  checkPiiPurgeSafety(@Payload() payload: { contractId: string; customerId?: string }) {
    return this.service.checkPiiPurgeSafety(payload);
  }

  @MessagePattern({ cmd: 'triggers.security.listTamperAlerts' })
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

  @MessagePattern({ cmd: 'triggers.security.resolveTamper' })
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

