import { Controller } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import {
  BillingEventPatterns,
  BillingSyncEventPatterns,
  CatalogSyncEventPatterns,
  IdentitySyncEventPatterns,
  SignatureSyncEventPatterns,
} from '@app/common';
import { ContractProjectionService } from './contract-projection.service';

@Controller()
export class ContractProjectionController {
  constructor(private readonly projectionService: ContractProjectionService) {}

  @EventPattern(IdentitySyncEventPatterns.PROVIDER_SYNCED)
  async onProviderSynced(@Payload() envelope: any) {
    await this.projectionService.handleProviderSynced(envelope);
  }

  @EventPattern(IdentitySyncEventPatterns.USER_DISPLAY_SYNCED)
  async onUserDisplaySynced(@Payload() envelope: any) {
    await this.projectionService.handleUserDisplaySynced(envelope);
  }

  @EventPattern(IdentitySyncEventPatterns.PII_ERASED)
  async onPiiErased(@Payload() envelope: any) {
    await this.projectionService.handlePiiErased(envelope);
  }

  @EventPattern(IdentitySyncEventPatterns.KEY_SYNCED)
  async onIdentityKeySynced(@Payload() envelope: any) {
    await this.projectionService.handleIdentityKeyEvent(envelope);
  }

  @EventPattern(SignatureSyncEventPatterns.KEY_CHANGED)
  async onSignatureKeyChanged(@Payload() envelope: any) {
    await this.projectionService.handleIdentityKeyEvent(envelope);
  }

  @EventPattern(SignatureSyncEventPatterns.PARTY_SIGNED)
  async onPartySigned(@Payload() envelope: any) {
    await this.projectionService.handlePartySignedEvent(envelope);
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

  @EventPattern(BillingEventPatterns.INVOICE_ISSUED)
  async onInvoiceIssued(@Payload() envelope: any) {
    await this.projectionService.handleInvoiceSummaryEvent(envelope);
  }

  @EventPattern(BillingEventPatterns.INVOICE_PAID)
  async onInvoicePaid(@Payload() envelope: any) {
    await this.projectionService.handleInvoiceSummaryEvent(envelope);
  }

  @EventPattern(BillingEventPatterns.INVOICE_MARKED_OVERDUE)
  async onInvoiceOverdue(@Payload() envelope: any) {
    await this.projectionService.handleInvoiceSummaryEvent(envelope);
  }

  @EventPattern(BillingSyncEventPatterns.INVOICE_SUMMARY_SYNCED)
  async onInvoiceSummarySynced(@Payload() envelope: any) {
    await this.projectionService.handleInvoiceSummaryEvent(envelope);
  }
}
