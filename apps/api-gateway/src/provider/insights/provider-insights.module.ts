import { Module } from '@nestjs/common';
import { ProviderInsightsController } from './provider-insights.controller';
import { ProviderInsightsService } from './provider-insights.service';
import { SnapshotBuilderService } from './snapshot-builder.service';
import { GeminiProviderService } from './gemini-provider.service';
import { ProviderCacheService } from '../provider-cache.service';
import { ProviderBffService } from '../provider-bff.service';

@Module({
  controllers: [ProviderInsightsController],
  providers: [
    ProviderInsightsService,
    SnapshotBuilderService,
    GeminiProviderService,
    ProviderCacheService,
    ProviderBffService,
  ],
  exports: [ProviderInsightsService, GeminiProviderService],
})
export class ProviderInsightsModule {}
