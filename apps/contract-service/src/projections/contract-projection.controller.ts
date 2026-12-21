import { Controller, Optional } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import {
  BillingEventPatterns,
  BillingSyncEventPatterns,
  CatalogSyncEventPatterns,
  IdentitySyncEventPatterns,
  SignatureSyncEventPatterns,
} from '@app/common';
import { ContractProjectionService } from './contract-projection.service';
import { SagaOrchestratorService } from '../sagas/saga-orchestrator.service';
import { PiiErasureOrchestratorService } from '../sagas/pii-erasure-orchestrator.service';

@Controller()
export class ContractProjectionController {
  constructor(
    private readonly projectionService: ContractProjectionService,
    @Optional() private readonly sagaOrchestrator?: SagaOrchestratorService,
    @Optional() private readonly piiErasureOrchestrator?: PiiErasureOrchestratorService,
  ) {}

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
    const data = envelope?.data ?? envelope?.payload ?? {};
    const identityId = data?.identityId || envelope?.aggregateid || envelope?.aggregateId;
    if (identityId && this.piiErasureOrchestrator) {
      await this.piiErasureOrchestrator.confirmIdentityPiiErased(identityId).catch(() => undefined);
    }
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
    const res = await this.projectionService.handlePartySignedEvent(envelope);
    if (res?.applied && this.sagaOrchestrator) {
      const data = envelope?.data ?? envelope?.payload ?? {};
      if (data.contractId && data.contractFileId) {
        await this.sagaOrchestrator
          .executeSigningActivationSaga({
            contractId: data.contractId,
            contractFileId: data.contractFileId,
            documentRevision: data.documentRevision,
            hashContract: data.hashContract,
            correlationId: envelope?.correlationid || envelope?.correlationId,
          })
          .catch(() => undefined);
      }
    }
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

  @EventPattern(BillingEventPatterns.INVOICE_CANCELLED)
  async onInvoiceCancelled(@Payload() envelope: any) {
    await this.projectionService.handleInvoiceSummaryEvent(envelope);
    const data = envelope?.data ?? envelope?.payload ?? {};
    const sagaId = envelope?.sagaid || envelope?.sagaId || data?.sagaId;
    if (sagaId && this.sagaOrchestrator) {
      const outcome =
        data?.outcome === 'PREPAYMENT_ALREADY_PAID' || data?.outcome === 'UNKNOWN_PSP_STATE'
          ? data.outcome
          : 'PREPAYMENT_VOIDED';
      await this.sagaOrchestrator
        .resolveContractExpiryVoidReply({
          sagaId,
          outcome,
          reason: data?.voidReason,
        })
        .catch(() => undefined);
    }
  }

  @EventPattern(BillingSyncEventPatterns.INVOICE_SUMMARY_SYNCED)
  async onInvoiceSummarySynced(@Payload() envelope: any) {
    await this.projectionService.handleInvoiceSummaryEvent(envelope);
  }
}
