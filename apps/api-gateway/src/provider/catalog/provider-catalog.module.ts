import { Module } from '@nestjs/common';
import { ProviderCatalogController } from './provider-catalog.controller';
import { ProviderBffService } from '../provider-bff.service';

@Module({
  controllers: [ProviderCatalogController],
  providers: [ProviderBffService],
})
export class ProviderCatalogModule {}
