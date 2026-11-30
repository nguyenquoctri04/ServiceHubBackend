import { Controller, Logger } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { TriggerEventsService, EventEnvelope } from './trigger-events.service';
import { BillingEventPatterns, ContractEventPatterns, ComplianceEventPatterns } from '@app/common/constants/event.patterns';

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
    this.logger.debug(`[TriggerEventsController] Received ${envelope?.eventType || 'billing.invoice_issued.v1'}`);
    await this.service.handleInvoiceIssued(envelope);
  }

  @EventPattern('dispute.opened.v1')
  async onDisputeOpened(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received dispute.opened.v1`);
    await this.service.handleDisputeOpened(envelope);
  }

  @EventPattern('violation.case_created.v1')
  async onViolationCaseCreated(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received violation.case_created.v1`);
    await this.service.handleDisputeOpened(envelope);
  }

  @EventPattern('dispute.resolved.v1')
  async onDisputeResolved(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received dispute.resolved.v1`);
    await this.service.handleDisputeResolved(envelope);
  }

  @EventPattern('violation.appeal_resolved.v1')
  async onViolationAppealResolved(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received violation.appeal_resolved.v1`);
    await this.service.handleDisputeResolved(envelope);
  }

  @EventPattern('contract.service_completed.v1')
  async onServiceCompleted(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received contract.service_completed.v1`);
    await this.service.handleServiceCompleted(envelope);
  }

  @EventPattern('catalog.booking.completed.v1')
  async onCatalogBookingCompleted(@Payload() envelope: EventEnvelope<any>) {
    this.logger.debug(`[TriggerEventsController] Received catalog.booking.completed.v1`);
    await this.service.handleServiceCompleted(envelope);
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
}

