import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '@app/common';
import { CurrentUserPayload } from '../provider.controller';
import { ProviderCacheService } from '../provider-cache.service';
import { ProviderInsightsService } from './provider-insights.service';
import { InsightFeedbackDto, ProviderInsight } from './dto/provider-insight.dto';

export class DashboardInsightsQueryDto {
  period?: string;
  propertyId?: string;
  serviceId?: string;
}

@Controller('api/provider/dashboard')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('PROVIDER')
export class ProviderInsightsController {
  constructor(
    private readonly providerCache: ProviderCacheService,
    private readonly insightsService: ProviderInsightsService,
  ) {}

  @Get('ai-insights')
  async getAiInsights(
    @CurrentUser() user: CurrentUserPayload,
    @Query() query: DashboardInsightsQueryDto,
  ): Promise<ProviderInsight | null> {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.insightsService.getProviderInsight(
      providerId,
      query.period,
      query.propertyId,
      query.serviceId,
      user?.id,
    );
  }

  @Post('insights/feedback')
  async recordFeedback(
    @CurrentUser() user: CurrentUserPayload,
    @Body() dto: InsightFeedbackDto,
  ): Promise<{ success: boolean }> {
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.insightsService.recordFeedback(providerId, dto);
  }
}
