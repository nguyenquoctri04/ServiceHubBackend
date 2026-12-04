import { Module } from '@nestjs/common';
import { ProviderContractController } from './provider-contract.controller';
import { ProviderContractBffService } from './provider-contract-bff.service';

@Module({
  controllers: [ProviderContractController],
  providers: [ProviderContractBffService],
})
export class ProviderContractModule {}
