import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ProviderCacheService } from '../provider/provider-cache.service';

@Injectable()
export class CaseAccessGuard implements CanActivate {
  constructor(private readonly providerCache: ProviderCacheService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request?.user;
    if (!user?.id || !user?.role) {
      throw new ForbiddenException('Không xác định được danh tính người dùng.');
    }

    const role = String(user.role).toUpperCase();
    if (role === 'ADMIN') {
      request.aiActorRole = 'ADMIN';
      return true;
    }

    if (role === 'PROVIDER') {
      const resolvedProviderId = await this.providerCache.resolveActiveProvider(user);
      request.aiActorRole = 'PROVIDER';
      request.resolvedProviderId = resolvedProviderId;
      return true;
    }

    if (role === 'CUSTOMER') {
      request.aiActorRole = 'CUSTOMER';
      return true;
    }

    throw new ForbiddenException('Vai trò không được phép truy cập hồ sơ này.');
  }
}
