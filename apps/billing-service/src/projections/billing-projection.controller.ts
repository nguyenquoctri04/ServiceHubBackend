import { Controller } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import {
  CatalogSyncEventPatterns,
  ContractEventPatterns,
  ContractSyncEventPatterns,
  IdentitySyncEventPatterns,
} from '@app/common';
import { BillingProjectionService } from './billing-projection.service';

@Controller()
export class BillingProjectionController {
  constructor(private readonly projectionService: BillingProjectionService) {}

  @EventPattern(ContractSyncEventPatterns.CONTRACT_SYNCED)
  async onContractSynced(@Payload() envelope: any) {
    await this.projectionService.handleContractEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.ACTIVATED)
  async onContractActivated(@Payload() envelope: any) {
    await this.projectionService.handleContractEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.CANCELLED)
  async onContractCancelled(@Payload() envelope: any) {
    await this.projectionService.handleContractEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.TERMINATED)
  async onContractTerminated(@Payload() envelope: any) {
    await this.projectionService.handleContractEvent(envelope);
  }

  @EventPattern(ContractEventPatterns.EXPIRED)
  async onContractExpired(@Payload() envelope: any) {
    await this.projectionService.handleContractEvent(envelope);
  }

  @EventPattern(ContractSyncEventPatterns.PERIOD_SYNCED)
  async onPeriodSynced(@Payload() envelope: any) {
    await this.projectionService.handleBillingPeriodEvent(envelope);
  }

  @EventPattern(CatalogSyncEventPatterns.ROOM_SYNCED)
  async onRoomSynced(@Payload() envelope: any) {
    await this.projectionService.handleRoomHierarchyEvent(envelope);
  }

  @EventPattern(CatalogSyncEventPatterns.PROPERTY_SYNCED)
  async onPropertySynced(@Payload() envelope: any) {
    await this.projectionService.handleRoomHierarchyEvent(envelope);
  }

  @EventPattern(CatalogSyncEventPatterns.BLOCK_SYNCED)
  async onBlockSynced(@Payload() envelope: any) {
    await this.projectionService.handleRoomHierarchyEvent(envelope);
  }

  @EventPattern(CatalogSyncEventPatterns.FLOOR_SYNCED)
  async onFloorSynced(@Payload() envelope: any) {
    await this.projectionService.handleRoomHierarchyEvent(envelope);
  }

  @EventPattern(CatalogSyncEventPatterns.ROOM_TYPE_SYNCED)
  async onRoomTypeSynced(@Payload() envelope: any) {
    await this.projectionService.handleRoomHierarchyEvent(envelope);
  }

  @EventPattern(CatalogSyncEventPatterns.SERVICE_SYNCED)
  async onServiceSynced(@Payload() envelope: any) {
    await this.projectionService.handleCatalogPriceEvent(envelope);
  }

  @EventPattern(CatalogSyncEventPatterns.SERVICE_PRICE_SYNCED)
  async onServicePriceSynced(@Payload() envelope: any) {
    await this.projectionService.handleCatalogPriceEvent(envelope);
  }

  @EventPattern(CatalogSyncEventPatterns.BILLING_RULE_SYNCED)
  async onBillingRuleSynced(@Payload() envelope: any) {
    await this.projectionService.handleCatalogPriceEvent(envelope);
  }

  @EventPattern(IdentitySyncEventPatterns.PROVIDER_SYNCED)
  async onProviderSynced(@Payload() envelope: any) {
    await this.projectionService.handleProviderDisplayEvent(envelope);
  }

  @EventPattern(IdentitySyncEventPatterns.USER_DISPLAY_SYNCED)
  async onUserDisplaySynced(@Payload() envelope: any) {
    await this.projectionService.handleCustomerDisplayEvent(envelope);
  }

  @EventPattern(IdentitySyncEventPatterns.PII_ERASED)
  async onPiiErased(@Payload() envelope: any) {
    await this.projectionService.handleCustomerDisplayEvent(envelope);
  }
}
