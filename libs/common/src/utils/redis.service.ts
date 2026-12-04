import { Injectable, OnModuleDestroy, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { parseRedisUrl } from './redis.config';

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly commandTimeoutMs = 3000;
  private client: Redis;
  private isDestroyed = false;

  constructor(private readonly configService: ConfigService) {
    // Sử dụng REDIS_CACHE_URL (Upstash) chuyên dụng cho việc lưu trữ cache
    const redisUrl = this.configService.get<string>('REDIS_CACHE_URL');
    const options = parseRedisUrl(redisUrl);
    this.client = new Redis({
      ...options,
      retryStrategy: (times: number) =>
        this.isDestroyed ? null : Math.min(times * 200, 5000),
    });

    this.client.on('connect', () => this.logger.log('Connected to Redis server'));
    this.client.on('error', (err: any) => {
      if (err?.code === 'ECONNRESET' || err?.code === 'ETIMEDOUT') {
        this.logger.warn(`Redis Connection Reset (${err?.code}), reconnecting automatically...`);
      } else {
        this.logger.error('Redis Client Error:', err);
      }
    });
  }

  getClient(): Redis {
    return this.client;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<'OK'> {
    if (ttlSeconds) {
      return this.withTimeout(this.client.set(key, value, 'EX', ttlSeconds));
    }
    return this.withTimeout(this.client.set(key, value));
  }

  async get(key: string): Promise<string | null> {
    return this.withTimeout(this.client.get(key));
  }

  async del(key: string): Promise<number> {
    return this.withTimeout(this.client.del(key));
  }

  private async withTimeout<T>(operation: Promise<T>): Promise<T> {
    let timeoutId: NodeJS.Timeout | undefined;

    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(
        () => reject(new Error('Redis command timeout')),
        this.commandTimeoutMs,
      );
    });

    try {
      return await Promise.race([operation, timeout]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  async onModuleDestroy() {
    this.isDestroyed = true;
    try {
      if (this.client.status === 'ready') {
        await this.client.quit();
      } else {
        this.client.disconnect(false);
      }
    } catch {
      this.client.disconnect(false);
    }
  }
}

/**
 * Cố gắng giữ distributed lock ngắn hạn qua Redis (NX + EX).
 * Trả về token lock nếu giữ thành công, 'local' nếu Redis chưa sẵn sàng (fail-open),
 * hoặc null nếu đã có replica khác đang giữ lock.
 */
export async function tryAcquireRedisLock(
  redisService: Pick<RedisService, 'getClient'> | undefined,
  lockKey: string,
  ttlSeconds: number,
): Promise<string | null> {
  if (!redisService) return 'local';
  try {
    const client = redisService.getClient();
    if (client.status !== 'ready') return 'local';
    const token = randomUUID();
    const acquired = await client.set(lockKey, token, 'EX', ttlSeconds, 'NX');
    return acquired === 'OK' ? token : null;
  } catch {
    return 'local';
  }
}

/**
 * Nhả distributed lock bằng Lua compare-and-del atomic để tránh xóa nhầm lock của instance khác.
 */
export async function releaseRedisLock(
  redisService: Pick<RedisService, 'getClient'> | undefined,
  lockKey: string,
  token: string | null,
): Promise<void> {
  if (!token || token === 'local' || !redisService) return;
  try {
    const client = redisService.getClient();
    if (client.status === 'ready') {
      await client.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        lockKey,
        token,
      );
    }
  } catch {
    // ignore lock release failures
  }
}
