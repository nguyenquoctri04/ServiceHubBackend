import { Module } from '@nestjs/common';
import { ProviderContractController } from './provider-contract.controller';
import { ProviderContractBffService } from './provider-contract-bff.service';
import { ProviderActiveGuard } from '../provider-active.guard';

@Module({
  controllers: [ProviderContractController],
  providers: [ProviderContractBffService, ProviderActiveGuard],
})
export class ProviderContractModule {}
