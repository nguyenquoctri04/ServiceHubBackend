import { Global, Module } from '@nestjs/common';
import { GatewayProxyService } from './gateway-proxy.service';
import { ConfigModule } from '@nestjs/config';
import { ProviderCacheService } from '../provider/provider-cache.service';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [GatewayProxyService, ProviderCacheService],
  exports: [GatewayProxyService, ProviderCacheService],
})
export class ProxyModule {}
