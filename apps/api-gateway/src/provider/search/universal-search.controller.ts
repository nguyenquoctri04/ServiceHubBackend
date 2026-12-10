import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '@app/common';
import { CurrentUserPayload } from '../provider.controller';
import { ProviderCacheService } from '../provider-cache.service';
import { UniversalSearchService } from './universal-search.service';
import {
  UniversalSearchQueryDto,
  UniversalSearchResponse,
} from './dto/universal-search.dto';

@Controller('api/provider/search')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('PROVIDER')
export class UniversalSearchController {
  constructor(
    private readonly searchService: UniversalSearchService,
    private readonly providerCache: ProviderCacheService,
  ) {}

  @Get('universal')
  async universalSearch(
    @CurrentUser() user: CurrentUserPayload,
    @Query() dto: UniversalSearchQueryDto,
  ): Promise<UniversalSearchResponse> {
    if (typeof this.providerCache.resolveActiveProviderContext === 'function') {
      const { providerId, providerType } =
        await this.providerCache.resolveActiveProviderContext(user);
      return this.searchService.search(providerId, dto, providerType, user?.id);
    }
    const providerId = await this.providerCache.resolveActiveProvider(user);
    return this.searchService.search(providerId, dto, undefined, user?.id);
  }
}
