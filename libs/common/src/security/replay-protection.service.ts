import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { RedisService } from '../utils/redis.service';
import { RpcReplayPolicyMode } from '../contracts/envelope.types';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';

@Injectable()
export class ReplayProtectionService {
  private readonly ttl = 30;
  private readonly timeoutMs = 2000;
  private readonly logger = new Logger(ReplayProtectionService.name);
  private failOpenBypassCount = 0;

  constructor(private readonly redis: RedisService) {}

  getFailOpenBypassCount(): number {
    return this.failOpenBypassCount;
  }

  async check(
    requestId: string,
    policy: RpcReplayPolicyMode = 'FAIL_CLOSED',
  ): Promise<void> {
    const key = `hmac:request:${requestId}`;

    let result: string | null;
    try {
      const client = this.redis.getClient();
      if (client.status !== 'ready') {
        throw new Error(`Redis is not ready (status=${client.status})`);
      }

      let timeoutId: NodeJS.Timeout | undefined;
      try {
        result = await Promise.race<string | null>([
          client.set(key, '1', 'EX', this.ttl, 'NX'),
          new Promise<null>((_, reject) => {
            timeoutId = setTimeout(
              () => reject(new Error('ReplayProtection Redis timeout')),
              this.timeoutMs,
            );
          }),
        ]);
      } finally {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
      }
    } catch (err: any) {
      if (policy === 'FAIL_OPEN') {
        this.failOpenBypassCount += 1;
        this.logger.warn(
          `[SECURITY METRIC: replay_fail_open_total=${this.failOpenBypassCount}] ReplayProtection skipped (${err?.message ?? err}). requestId=${requestId}`,
        );
        return;
      }

      this.logger.error(
        `[SECURITY] ReplayProtection store unavailable in FAIL_CLOSED mode (${err?.message ?? err}). requestId=${requestId}`,
      );
      throw new RpcException({
        statusCode: 503,
        errorCode: ServiceHubErrorCode.REPLAY_STORE_UNAVAILABLE,
        message: 'Hệ thống chống phát lại tạm thời gián đoạn. Vui lòng thử lại sau.',
        retryable: true,
        retryAfterMs: 2000,
        failureClass: 'TRANSIENT',
        outcome: 'NOT_EXECUTED',
      });
    }

    if (result !== 'OK') {
      this.logger.warn(`[SECURITY] Replay detected for requestId=${requestId}`);
      throw new RpcException({
        statusCode: 409,
        errorCode: ServiceHubErrorCode.REPLAY_DETECTED,
        message: 'Yêu cầu có dấu hiệu lặp lại bất thường (Replay detected).',
        retryable: false,
        failureClass: 'SECURITY',
      });
    }
  }
}
