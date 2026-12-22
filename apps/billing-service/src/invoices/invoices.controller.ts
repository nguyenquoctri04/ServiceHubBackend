import { Controller, Optional } from '@nestjs/common';
import { MessagePattern, EventPattern, Payload } from '@nestjs/microservices';
import { InvoicesService } from './invoices.service';
import { BillingDomainEventsConsumer } from './billing-domain-events.consumer';
import { ProviderBillingPatterns } from '@app/common/constants/provider.billing.patterns';
import { InvoiceQueryDto } from '@app/common/dto/billing/invoice-query.dto';
import { PayInvoiceDto } from '@app/common/dto/billing/pay-invoice.dto';
import { BillingEventPatterns, ContractEventPatterns, ViolationEventPatterns, EventEnvelope } from '@app/common';
import { BillingProjectionService } from '../projections/billing-projection.service';

@Controller()
export class InvoicesController {
  constructor(
    private readonly service: InvoicesService,
    @Optional() private readonly domainEventsConsumer?: BillingDomainEventsConsumer,
    @Optional() private readonly projectionService?: BillingProjectionService,
  ) { }

  // ── Provider patterns ──────────────────────────────────────────────────────

  @MessagePattern({ cmd: ProviderBillingPatterns.INVOICES_FIND })
  findInvoices(
    @Payload() payload: { providerId: string; query: InvoiceQueryDto },
  ) {
    return this.service.findInvoices(payload.providerId, payload.query);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.INVOICES_PAY })
  async payInvoice(
    @Payload()
    payload: {
      providerId: string;
      invoiceId: string;
      dto: PayInvoiceDto;
      idempotencyKey: string;
    },
  ) {
    return this.service.payInvoice(
      payload.providerId,
      payload.invoiceId,
      payload.dto,
      payload.idempotencyKey,
    );
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.REVENUE_SUMMARY })
  getProviderRevenueSummary(@Payload() payload: { providerId: string }) {
    return this.service.getRevenueSummary(payload.providerId);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.REVENUE_TRANSACTIONS })
  getProviderRevenueTransactions(
    @Payload() payload: { providerId: string; query: { page?: number; limit?: number; type?: string; status?: string; search?: string } },
  ) {
    return this.service.getRevenueTransactions(payload.providerId, payload.query);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.INVOICES_OUTSTANDING_TOTALS })
  async findOutstandingTotals(@Payload() payload: { providerId: string; contractIds: string[] }) {
    return this.service.findOutstandingTotals(payload.providerId, payload.contractIds);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.INVOICES_DASHBOARD_STATS })
  async getDashboardStats(@Payload() payload: { providerId: string }) {
    return this.service.getDashboardStats(payload.providerId);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.INVOICES_REVENUE_GROWTH })
  async getRevenueGrowth(@Payload() payload: { providerId: string }) {
    return this.service.getRevenueGrowth(payload.providerId);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.INVOICES_AGING })
  async getInvoiceAging(@Payload() payload: { providerId: string }) {
    return this.service.getInvoiceAging(payload.providerId);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.INVOICES_RECENT_PAYMENTS })
  async getRecentPayments(@Payload() payload: { providerId: string }) {
    return this.service.getRecentPayments(payload.providerId);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.INVOICES_REMIND })
  async remindInvoice(@Payload() payload: { providerId: string; invoiceId: string }) {
    return this.service.remindInvoice(payload.providerId, payload.invoiceId);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.CONTRACT_BILLING_SUMMARY })
  async getContractBillingSummary(
    @Payload() payload: { contractId: string; providerId?: string },
  ) {
    return this.service.getContractBillingSummary(payload.contractId, payload.providerId);
  }

  // ── Saga Event Consumers ───────────────────────────────────────────────────

  @EventPattern(ContractEventPatterns.CANCELLED)
  async handleContractCancelled(@Payload() envelope: EventEnvelope<{ contractId: string }>) {
    await this.projectionService?.handleContractEvent(envelope);
    await this.service.handleContractCancelledEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.ACTIVATION_FAILED)
  async handleContractActivationFailed(@Payload() envelope: EventEnvelope<{ contractId: string; invoiceId?: string; reason?: string }>) {
    await this.service.handleContractActivationFailedEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.EXPIRED)
  async handleContractExpired(@Payload() envelope: EventEnvelope<any>) {
    await this.projectionService?.handleContractEvent(envelope);
    await this.domainEventsConsumer?.handleContractExpiredForSettlement(envelope);
  }

  @EventPattern(ViolationEventPatterns.FINE_IMPOSED)
  async handleViolationFineImposed(@Payload() envelope: EventEnvelope<any>) {
    await this.service.handleViolationFineImposedEvent(envelope);
  }

  @EventPattern(ViolationEventPatterns.REFUND_REQUESTED)
  async handleViolationRefundRequested(@Payload() envelope: EventEnvelope<any>) {
    await this.service.handleViolationRefundRequestedEvent(envelope);
  }

  @EventPattern(BillingEventPatterns.PENALTY_IMPOSED)
  async handlePenaltyImposed(@Payload() envelope: EventEnvelope<any>) {
    await this.domainEventsConsumer?.handlePenaltyImposed(envelope);
  }

  @EventPattern(BillingEventPatterns.B2C_COMPENSATION_PROPOSED)
  async handleB2cCompensationProposed(@Payload() envelope: EventEnvelope<any>) {
    await this.domainEventsConsumer?.handleB2cCompensationProposed(envelope);
  }

  @EventPattern(BillingEventPatterns.ESCROW_RELEASE_REQUESTED)
  async handleEscrowReleaseRequested(@Payload() envelope: EventEnvelope<any>) {
    await this.domainEventsConsumer?.handleEscrowOrWarrantyRelease(envelope);
  }

  @EventPattern(BillingEventPatterns.WARRANTY_DEPOSIT_RELEASED)
  async handleWarrantyDepositReleased(@Payload() envelope: EventEnvelope<any>) {
    await this.domainEventsConsumer?.handleEscrowOrWarrantyRelease(envelope);
  }

  @EventPattern(BillingEventPatterns.DEPOSIT_REFUND_REQUESTED)
  async handleDepositRefundRequested(@Payload() envelope: EventEnvelope<any>) {
    await this.domainEventsConsumer?.handleDepositRefundRequested(envelope);
  }

  @EventPattern(ContractEventPatterns.SERVICE_AUTO_ACCEPTED)
  async handleServiceAutoAccepted(@Payload() envelope: EventEnvelope<any>) {
    await this.domainEventsConsumer?.handleLifecycleAck(envelope);
  }

  @EventPattern(ContractEventPatterns.WARRANTY_EXPIRED)
  async handleWarrantyExpired(@Payload() envelope: EventEnvelope<any>) {
    await this.domainEventsConsumer?.handleLifecycleAck(envelope);
  }

  @EventPattern(ContractEventPatterns.CHANGE_ORDER_CANCELLED)
  async handleChangeOrderCancelled(@Payload() envelope: EventEnvelope<any>) {
    await this.domainEventsConsumer?.handleLifecycleAck(envelope);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.ADMIN_INVOICES_FIND })
  async adminFindInvoices(
    @Payload() payload: {
      status?: string;
      providerId?: string;
      customerId?: string;
      contractId?: string;
      purpose?: string;
      from?: string;
      to?: string;
      page?: number;
      limit?: number;
    },
  ) {
    return this.service.adminFindInvoices(payload);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.ADMIN_INVOICES_STATS })
  async adminGetStats() {
    return this.service.adminGetStats();
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.ADMIN_PAID_INVOICES_BY_CONTRACT })
  async adminPaidInvoicesByContract(@Payload() payload: { contractId: string }) {
    return this.service.adminPaidInvoicesByContract(payload.contractId);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.CONTRACT_INVOICE_SETTLEMENT_STATUS })
  async getContractInvoiceSettlementStatus(@Payload() payload: { contractId: string }) {
    return this.service.getContractInvoiceSettlementStatus(payload.contractId);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.CUSTOMER_INVOICE_SETTLEMENT_STATUS })
  async getCustomerInvoiceSettlementStatus(
    @Payload() payload: { providerId: string; customerId: string; contractIds?: string[] },
  ) {
    return this.service.getCustomerInvoiceSettlementStatus(
      payload.providerId,
      payload.customerId,
      payload.contractIds,
    );
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.ADMIN_RECURRING_INVOICE_RUNS })
  async adminGetRecurringInvoiceRuns(@Payload() payload: { page?: number; limit?: number }) {
    return this.service.adminGetRecurringInvoiceRuns(payload);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.ADMIN_VALIDATE_DISPUTE_REFUND })
  async validateDisputeRefund(@Payload() payload: {
    violationCaseId: string;
    contractId: string;
    invoiceId: string;
    customerId: string;
    amount: number;
  }) {
    return this.service.validateDisputeRefund(payload);
  }
}
