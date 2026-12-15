import { Module } from '@nestjs/common';
import { ProviderCatalogController } from './provider-catalog.controller';
import { ProviderBffService } from '../provider-bff.service';
import { ProviderActiveGuard } from '../provider-active.guard';

@Module({
  controllers: [ProviderCatalogController],
  providers: [ProviderBffService, ProviderActiveGuard],
})
export class ProviderCatalogModule {}
