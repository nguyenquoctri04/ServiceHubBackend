import { Module } from '@nestjs/common';
import { ProviderBillingController } from './provider-billing.controller';
import { ProviderBillingBffService } from './provider-billing-bff.service';
import { ProviderActiveGuard } from '../provider-active.guard';

@Module({
  controllers: [ProviderBillingController],
  providers: [ProviderBillingBffService, ProviderActiveGuard],
})
export class ProviderBillingModule {}
