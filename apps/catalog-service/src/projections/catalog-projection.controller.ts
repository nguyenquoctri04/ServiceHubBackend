import { Controller } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import {
  ContractEventPatterns,
  ContractSyncEventPatterns,
  IdentitySyncEventPatterns,
} from '@app/common';
import { CatalogProjectionService } from './catalog-projection.service';

@Controller()
export class CatalogProjectionController {
  constructor(private readonly projectionService: CatalogProjectionService) {}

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

  @EventPattern(ContractSyncEventPatterns.RESTRICTION_SYNCED)
  async onRestrictionSynced(@Payload() envelope: any) {
    await this.projectionService.handleRestrictionChanged(envelope);
  }

  @EventPattern(ContractEventPatterns.RESTRICTION_LIFTED)
  async onRestrictionLifted(@Payload() envelope: any) {
    await this.projectionService.handleRestrictionChanged(envelope);
  }

  @EventPattern(ContractEventPatterns.ACTIVATED)
  async onContractActivated(@Payload() envelope: any) {
    await this.projectionService.handleContractLifecycleForPopularity(envelope);
  }

  @EventPattern(ContractEventPatterns.CANCELLED)
  async onContractCancelled(@Payload() envelope: any) {
    await this.projectionService.handleContractLifecycleForPopularity(envelope);
  }

  @EventPattern(ContractEventPatterns.TERMINATED)
  async onContractTerminated(@Payload() envelope: any) {
    await this.projectionService.handleContractLifecycleForPopularity(envelope);
  }

  @EventPattern(ContractEventPatterns.EXPIRED)
  async onContractExpired(@Payload() envelope: any) {
    await this.projectionService.handleContractLifecycleForPopularity(envelope);
  }
}
