import { Controller, Optional } from '@nestjs/common';
import { MessagePattern, EventPattern, Payload } from '@nestjs/microservices';
import {
  ProviderContractsService,
  CreateContractPayload,
  UpdateContractPayload,
  RenewalRequestQueryPayload,
  ApproveRenewalRequestPayload,
  RejectRenewalRequestPayload,
  CreateProactiveRenewalPayload,
} from './provider.contracts.service';
import { ProviderContractPatterns } from '@app/common/constants/provider.patterns';
import { ProviderBillingPatterns } from '@app/common/constants/provider.billing.patterns';
import { BillingEventPatterns, EventEnvelope, normalizeEventEnvelope } from '@app/common';
import { TriggerEventsService } from '../triggers/consumers/trigger-events.service';
import { ContractProjectionService } from '../projections/contract-projection.service';

@Controller()
export class ProviderContractsController {
  constructor(
    private readonly providerContractsService: ProviderContractsService,
    @Optional() private readonly triggerEventsService?: TriggerEventsService,
    @Optional() private readonly projectionService?: ContractProjectionService,
  ) { }

  @MessagePattern({ cmd: ProviderContractPatterns.CREATE })
  async createContract(@Payload() payload: { providerId: string; dto: CreateContractPayload }) {
    return this.providerContractsService.createContract(payload.providerId, payload.dto);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.UPDATE })
  async updateContract(@Payload() payload: { providerId: string; providerType?: 'PROPERTY_MANAGER' | 'EXTERNAL_SERVICE'; contractId: string; dto: UpdateContractPayload }) {
    return this.providerContractsService.updateContract(payload.providerId, payload.contractId, payload.dto, payload.providerType);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.SEND })
  async sendContract(@Payload() payload: { providerId: string; contractId: string }) {
    return this.providerContractsService.sendContract(payload.providerId, payload.contractId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.SIGNING_FILE_FIND })
  async findSigningFile(@Payload() payload: { providerId: string; contractId: string }) {
    return this.providerContractsService.findSigningFile(payload.providerId, payload.contractId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.REVOKE })
  async revokeContract(@Payload() payload: { providerId: string; contractId: string; dto: { reason?: string } }) {
    return this.providerContractsService.revokeContract(payload.providerId, payload.contractId, payload.dto?.reason);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.CANCEL })
  async cancelContract(@Payload() payload: { providerId: string; contractId: string; dto: { reason?: string } }) {
    return this.providerContractsService.cancelContract(payload.providerId, payload.contractId, payload.dto?.reason);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.CUSTOMERS_FIND })
  async findCustomers(@Payload() payload: { providerId: string; query?: Record<string, unknown> }) {
    return this.providerContractsService.findContracts({ providerId: payload.providerId, limit: 2000, ...payload.query });
  }

  @MessagePattern({ cmd: ProviderContractPatterns.FIND })
  async findContracts(@Payload() payload: { providerId: string; status?: string; page?: string; limit?: string }) {
    return this.providerContractsService.findContracts(payload);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.SEARCH })
  async searchContracts(@Payload() payload: { providerId: string; query: string; limit?: number }) {
    return this.providerContractsService.searchContracts(payload);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.CUSTOMERS_BLOCK })
  async blockCustomer(@Payload() payload: { providerId: string; customerId: string; reason: string; blockBy: string; contractId?: string }) {
    return this.providerContractsService.blockCustomer(payload);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.RESTRICTIONS_FIND })
  async findRestrictions(@Payload() payload: { providerId: string; status?: 'ACTIVE' | 'LIFTED' }) {
    return this.providerContractsService.findRestrictions(payload.providerId, payload.status);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.RESTRICTIONS_LIFT })
  async liftRestriction(@Payload() payload: { providerId: string; restrictionId: string }) {
    return this.providerContractsService.liftRestriction(payload.providerId, payload.restrictionId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.FIND_ONE })
  async findOneContract(@Payload() payload: { providerId: string; contractId: string }) {
    // Calling the service method to find one contract
    return this.providerContractsService.findOneContract(payload.providerId, payload.contractId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.TRIGGERS_FIND })
  async findContractTriggers(@Payload() payload: { providerId: string; contractId: string }) {
    return this.providerContractsService.findContractTriggers(payload.providerId, payload.contractId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.FIND_BY_IDS })
  async findContractsByIds(@Payload() payload: { providerId: string; contractIds: string[] }) {
    return this.providerContractsService.getContractsByIdsForProvider(payload.providerId, payload.contractIds);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.FIND_ACTIVE_BY_ROOM_IDS })
  async findActiveContractsByRoomIds(@Payload() payload: { providerId: string; roomIds: string[]; includePending?: boolean }) {
    return this.providerContractsService.findActiveContractsByRoomIds(payload.providerId, payload.roomIds, payload.includePending);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.FIND_OCCUPIED_ROOM_IDS })
  async findOccupiedRoomIds(@Payload() payload: { providerId: string; roomIds: string[]; excludeContractId?: string }) {
    return this.providerContractsService.findOccupiedRoomIds(payload.providerId, payload.roomIds, payload.excludeContractId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.HAS_ROOM_REFERENCES })
  async hasRoomReferences(@Payload() payload: { providerId: string; roomId: string }) {
    return this.providerContractsService.hasRoomReferences(payload.providerId, payload.roomId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.FIND_DRAFT_BY_REQUEST_NUMBER })
  async findDraftByRequestNumber(@Payload() payload: { providerId: string; contractNumber: string }) {
    return this.providerContractsService.findDraftByRequestNumber(payload.providerId, payload.contractNumber);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.RENEWAL_REQUESTS_FIND })
  async findRenewalRequests(@Payload() payload: RenewalRequestQueryPayload) {
    return this.providerContractsService.findRenewalRequests(payload);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.RENEWAL_REQUEST_APPROVE })
  async approveRenewalRequest(
    @Payload() payload: { providerId: string; contractId: string; requestId: string; dto?: ApproveRenewalRequestPayload },
  ) {
    return this.providerContractsService.approveRenewalRequest(
      payload.providerId,
      payload.contractId,
      payload.requestId,
      payload.dto || {},
    );
  }

  @MessagePattern({ cmd: ProviderContractPatterns.RENEWAL_REQUEST_REJECT })
  async rejectRenewalRequest(
    @Payload() payload: { providerId: string; contractId: string; requestId: string; dto: RejectRenewalRequestPayload },
  ) {
    return this.providerContractsService.rejectRenewalRequest(
      payload.providerId,
      payload.contractId,
      payload.requestId,
      payload.dto,
    );
  }

  @MessagePattern({ cmd: ProviderContractPatterns.RENEW_CREATE_DRAFT })
  async createProactiveRenewalContract(
    @Payload() payload: { providerId: string; contractId: string; dto?: CreateProactiveRenewalPayload },
  ) {
    return this.providerContractsService.createProactiveRenewalContract(
      payload.providerId,
      payload.contractId,
      payload.dto || {},
    );
  }

  @MessagePattern({ cmd: ProviderContractPatterns.TEMPLATES_FIND })
  async findTemplates(@Payload() payload: { providerId: string }) {
    return this.providerContractsService.findTemplates(payload.providerId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.TEMPLATES_FIND_ONE })
  async findTemplate(@Payload() payload: { providerId: string; templateId: string }) {
    return this.providerContractsService.findTemplate(payload.providerId, payload.templateId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.TERMS_FIND })
  async findTerms(@Payload() payload: { providerId: string }) {
    return this.providerContractsService.findTerms(payload.providerId);
  }

  @MessagePattern({ cmd: ProviderBillingPatterns.CONTRACTS_BY_IDS })
  async getContractsByIds(@Payload() contractIds: string[]) {
    return this.providerContractsService.getContractsByIds(contractIds);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.DASHBOARD_STATS })
  async getDashboardStats(@Payload() payload: { providerId: string }) {
    return this.providerContractsService.getDashboardStats(payload.providerId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.STATUS_DISTRIBUTION })
  async getStatusDistribution(@Payload() data: { providerId: string }) {
    return this.providerContractsService.getStatusDistribution(data.providerId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.EXPIRING })
  async getExpiringContracts(@Payload() data: { providerId: string }) {
    return this.providerContractsService.getExpiringContracts(data.providerId);
  }

  @MessagePattern({ cmd: ProviderContractPatterns.RECENT })
  async getRecentContracts(@Payload() data: { providerId: string }) {
    return this.providerContractsService.getRecentContracts(data.providerId);
  }

  @EventPattern(BillingEventPatterns.INVOICE_PAID)
  async handleInvoicePaid(@Payload() envelope: EventEnvelope<any>) {
    // Outbox publishes CloudEvents (type/data/orderingkey); normalize before
    // either invoice-paid consumer claims the inbox row.
    const normalizedEnvelope = normalizeEventEnvelope(envelope);

    if (!normalizedEnvelope?.id || !normalizedEnvelope.eventType) {
      throw new Error(
        `Invalid billing.invoice_paid.v1 envelope: missing id or event type (id=${normalizedEnvelope?.id ?? 'missing'}, type=${normalizedEnvelope?.eventType ?? 'missing'}).`,
      );
    }

    await this.projectionService?.handleInvoiceSummaryEvent(normalizedEnvelope);
    await this.providerContractsService.handleInvoicePaidEvent(normalizedEnvelope);
    if (this.triggerEventsService) {
      await this.triggerEventsService.handleInvoicePaid(normalizedEnvelope as any);
    }
  }
}
