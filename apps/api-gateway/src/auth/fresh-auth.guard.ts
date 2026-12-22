import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Inject } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { RedisService, SecureRpcService, ServiceHubErrorCode } from '@app/common';
import { Patterns } from '@app/common/constants/patterns';
import { REQUIRE_FRESH_AUTH_KEY } from '@app/common/security/decorators/require-fresh-auth.decorator';

@Injectable()
export class FreshAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly redis: RedisService,
    private readonly secureRpc: SecureRpcService,
    @Inject('IDENTITY_SERVICE') private readonly identityClient: ClientProxy,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<boolean>(REQUIRE_FRESH_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required) return true;

    const request = context.switchToHttp().getRequest();
    const userId = request.user?.id;
    const authorization = request.headers?.authorization;
    if (!userId || typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
      throw new UnauthorizedException('Authentication is required for this operation.');
    }

    try {
      const storedToken = await this.redis.get(`access_token:${userId}`);
      if (!storedToken || storedToken !== authorization.slice(7)) {
        throw new UnauthorizedException('Session is no longer valid.');
      }

      const active = await this.secureRpc.send<boolean>(
        this.identityClient,
        { cmd: Patterns.CHECK_USER_ACTIVE },
        { userId },
        3000,
      );
      if (!active) throw new ForbiddenException('Account is inactive.');
      return true;
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof ForbiddenException) throw error;
      throw new ServiceUnavailableException({
        statusCode: 503,
        errorCode: ServiceHubErrorCode.AUTH_FRESHNESS_UNAVAILABLE,
        message: 'Unable to verify the current account and session. Retry when identity service is available.',
        outcome: 'NOT_EXECUTED',
        retryable: true,
        retryAfterMs: 2000,
      });
    }
  }
}
