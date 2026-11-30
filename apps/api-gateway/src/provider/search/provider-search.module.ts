import { Module } from '@nestjs/common';
import { UniversalSearchController } from './universal-search.controller';
import { UniversalSearchService } from './universal-search.service';
import { ProviderCacheService } from '../provider-cache.service';
import { ProviderBffService } from '../provider-bff.service';
import { ProviderInsightsModule } from '../insights/provider-insights.module';

@Module({
  imports: [ProviderInsightsModule],
  controllers: [UniversalSearchController],
  providers: [
    UniversalSearchService,
    ProviderCacheService,
    ProviderBffService,
  ],
  exports: [UniversalSearchService],
})
export class ProviderSearchModule {}
