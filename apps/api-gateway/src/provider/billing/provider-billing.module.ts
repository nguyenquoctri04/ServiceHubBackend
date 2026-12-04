import { Module } from '@nestjs/common';
import { ProviderBillingController } from './provider-billing.controller';
import { ProviderBillingBffService } from './provider-billing-bff.service';

@Module({
  controllers: [ProviderBillingController],
  providers: [ProviderBillingBffService],
})
export class ProviderBillingModule {}
