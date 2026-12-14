import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ProviderCacheService } from './provider-cache.service';

/** Chặn thao tác ghi nghiệp vụ của workspace Provider chưa được Admin duyệt. */
@Injectable()
export class ProviderActiveGuard implements CanActivate {
  constructor(private readonly providerCache: ProviderCacheService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    // Cho phép đọc dữ liệu và hoàn thiện hồ sơ khi Provider còn PENDING.
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return true;

    await this.providerCache.assertProviderApproved(request.user);
    return true;
  }
}
