import { Injectable, Inject, ForbiddenException } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { ProviderIdentityPatterns } from '@app/common';
import { GatewayProxyService } from '../proxy/gateway-proxy.service';

export type ProviderWorkspaceType = 'PROPERTY_MANAGER' | 'EXTERNAL_SERVICE';

interface CacheEntry {
  providerId: string;
  providerType?: ProviderWorkspaceType;
  expiresAt: number;
}

interface ActiveProviderUser {
  id: string;
  providerId?: string;
}

const TTL_MS = 5 * 60 * 1000;
const IDENTITY_RPC_TIMEOUT_MS = 10000;
const MAX_CACHE_ENTRIES = 1000;

@Injectable()
export class ProviderCacheService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<
    string,
    Promise<{ providerId: string; providerType?: ProviderWorkspaceType }>
  >();

  constructor(
    @Inject('IDENTITY_SERVICE') private readonly identityClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
  ) {}

  async resolveActiveProvider(user: ActiveProviderUser): Promise<string> {
    const { providerId } = await this.resolveActiveProviderContext(user);
    return providerId;
  }

  /** Chỉ cho phép thao tác nghiệp vụ ghi khi hồ sơ Provider đã được Admin duyệt. */
  async assertProviderApproved(user: ActiveProviderUser): Promise<void> {
    if (!user.providerId) {
      throw new ForbiddenException('Chưa chọn không gian làm việc nhà cung cấp.');
    }
    const provider = await this.proxy.send(
      this.identityClient,
      { cmd: ProviderIdentityPatterns.GET_BY_ID_FOR_IDENTITY },
      { identityId: user.id, providerId: user.providerId },
      undefined,
      IDENTITY_RPC_TIMEOUT_MS,
    );
    if (provider?.id !== user.providerId) {
      throw new ForbiddenException('Không có quyền truy cập không gian làm việc nhà cung cấp này.');
    }
    if (provider.status !== 'ACTIVE') {
      throw new ForbiddenException('Hồ sơ nhà cung cấp đang chờ Admin duyệt hoặc chưa được kích hoạt.');
    }
  }

  async resolveActiveProviderContext(
    user: ActiveProviderUser,
  ): Promise<{ providerId: string; providerType?: ProviderWorkspaceType }> {
    const { id: identityId, providerId } = user;
    if (!providerId) {
      throw new ForbiddenException('Chưa chọn không gian làm việc nhà cung cấp.');
    }

    const cacheKey = `${identityId}:${providerId}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return { providerId: cached.providerId, providerType: cached.providerType };
    }

    const pending = this.inFlight.get(cacheKey);
    if (pending) {
      return pending;
    }

    const lookupPromise = this.fetchAndCacheProviderContext(cacheKey, identityId, providerId);
    this.inFlight.set(cacheKey, lookupPromise);
    try {
      return await lookupPromise;
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  private async fetchAndCacheProviderContext(
    cacheKey: string,
    identityId: string,
    providerId: string,
  ): Promise<{ providerId: string; providerType?: ProviderWorkspaceType }> {
    const provider = await this.proxy.send(
      this.identityClient,
      { cmd: ProviderIdentityPatterns.GET_BY_ID_FOR_IDENTITY },
      { identityId, providerId },
      undefined,
      IDENTITY_RPC_TIMEOUT_MS,
    );
    if (provider?.id !== providerId) {
      throw new ForbiddenException('Không có quyền truy cập không gian làm việc nhà cung cấp này.');
    }
    const providerType =
      provider?.providerType === 'PROPERTY_MANAGER' || provider?.providerType === 'EXTERNAL_SERVICE'
        ? (provider.providerType as ProviderWorkspaceType)
        : undefined;
    const now = Date.now();
    if (!this.cache.has(cacheKey) && this.cache.size >= MAX_CACHE_ENTRIES) {
      for (const [k, entry] of this.cache.entries()) {
        if (entry.expiresAt <= now) {
          this.cache.delete(k);
        }
      }
      if (this.cache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey) this.cache.delete(oldestKey);
      }
    }
    this.cache.set(cacheKey, { providerId, providerType, expiresAt: now + TTL_MS });
    return { providerId, providerType };
  }
}
