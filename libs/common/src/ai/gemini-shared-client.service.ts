import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import Redis from 'ioredis';
import { parseRedisUrl } from '../utils/redis.config';

export const GLOBAL_AI_SEMAPHORE_KEY = 'sh:ai:semaphore:slots';
export const GLOBAL_AI_BUCKET_KEY = 'sh:ai:ratelimit:bucket';
export const GLOBAL_AI_MAX_CONCURRENT = 2;
export const GLOBAL_AI_MAX_RPM = 10;
export const ADMIN_RESERVED_RPM = 3;
export const USER_ALLOWED_MAX_RPM = GLOBAL_AI_MAX_RPM - ADMIN_RESERVED_RPM; // 7 RPM

/**
 * Atomically checks concurrency semaphore (max 2) and sliding-window RPM bucket
 * with priority reservation (USER <= 7 RPM, ADMIN <= 10 RPM).
 */
const GLOBAL_ACQUIRE_LUA_SCRIPT = `
          local semKey = KEYS[1]
          local bucketKey = KEYS[2]
          local now = tonumber(ARGV[1])
          local windowMs = tonumber(ARGV[2])
          local maxConcurrent = tonumber(ARGV[3])
          local maxRpm = tonumber(ARGV[4])
          local semTtlSec = tonumber(ARGV[5])
          local member = ARGV[6]

          local currentSlots = tonumber(redis.call('GET', semKey) or '0')
          if currentSlots >= maxConcurrent then
            return 0
          end

          redis.call('ZREMRANGEBYSCORE', bucketKey, 0, now - windowMs)
          local count = redis.call('ZCARD', bucketKey)
          if count >= maxRpm then
            return 0
          end

          redis.call('INCR', semKey)
          redis.call('EXPIRE', semKey, semTtlSec)
          redis.call('ZADD', bucketKey, now, member)
          redis.call('EXPIRE', bucketKey, 120)
          return 1
          `;

export type AiCallPriority = 'ADMIN' | 'USER';

export interface GeminiRawCallOptions {
  model: string;
  systemInstruction?: string;
  contents: Array<{
    role: 'user' | 'model';
    parts: Array<Record<string, unknown>>;
  }>;
  tools?: unknown[];
  toolConfig?: Record<string, unknown>;
  generationConfig?: Record<string, unknown>;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface GeminiFailoverCallOptions
  extends Omit<GeminiRawCallOptions, 'model'> {
  priority?: AiCallPriority;
  primaryTimeoutMs?: number;
  failoverTimeoutMs?: number;
  maxRetries?: number;
  skipAcquireSlot?: boolean;
}

export interface GeminiGenerateResult {
  data: any;
  model: string;
  latencyMs: number;
  tier: 1 | 2;
}

/**
 * Extracts non-thought text from a Gemini candidate's parts array
 * (handles Gemini thinking models that emit `{ thought: true, text: ... }` before the answer).
 */
export function extractGeminiCandidateText(candidateData: any): string {
  const parts = candidateData?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return '';

  const nonThoughtJson = parts.find(
    (p: any) => typeof p?.text === 'string' && !p.thought && p.text.includes('{'),
  );
  if (nonThoughtJson?.text) return nonThoughtJson.text;

  const nonThoughtText = parts.find(
    (p: any) => typeof p?.text === 'string' && !p.thought && p.text.trim().length > 0,
  );
  if (nonThoughtText?.text) return nonThoughtText.text;

  const anyText = parts.find((p: any) => typeof p?.text === 'string' && p.text.trim().length > 0);
  return anyText?.text || '';
}

/**
 * Extracts a JSON object from Gemini output, stripping markdown fences or surrounding prose.
 */
export function parseGeminiJsonOutput(rawText: string): unknown {
  if (!rawText || typeof rawText !== 'string') return null;
  let jsonCandidate = rawText.trim();
  const fenceMatch = jsonCandidate.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    jsonCandidate = fenceMatch[1].trim();
  } else {
    const braceMatch = jsonCandidate.match(/\{[\s\S]*\}/);
    if (braceMatch) {
      jsonCandidate = braceMatch[0].trim();
    }
  }
  try {
    return JSON.parse(jsonCandidate);
  } catch {
    return null;
  }
}

@Injectable()
export class GeminiSharedClientService implements OnModuleDestroy {
  private readonly logger = new Logger(GeminiSharedClientService.name);
  readonly apiKey: string;
  readonly primaryModel: string;
  readonly failoverModel: string;
  readonly baseUrl: string;
  private readonly httpClient: AxiosInstance;
  redisClient: Redis | null = null;

  // In-memory fallback concurrency & rate limiting
  private inMemoryActiveCalls = 0;
  private inMemoryTokenTimestamps: number[] = [];

  // Circuit breaker state (rolling 2-min window + 3 consecutive failures)
  private circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';
  private consecutiveFailures = 0;
  private lastFailureTime = 0;
  private outcomeWindow: Array<{ ts: number; ok: boolean }> = [];
  private readonly circuitResetTimeoutMs = 60000;
  private readonly maxConsecutiveFailures = 3;
  private readonly rollingWindowMs = 120000;
  private isDestroyed = false;

  constructor(private readonly configService: ConfigService) {
    const cleanEnv = (v?: string | null) =>
      (v || '').trim().replace(/^["']|["']$/g, '').trim();
    this.apiKey = cleanEnv(
      this.configService.get<string>('GEMINI_API_KEY') ||
        process.env.GEMINI_API_KEY,
    );
    this.primaryModel =
      cleanEnv(
        this.configService.get<string>('GEMINI_PRIMARY_MODEL') ||
          process.env.GEMINI_PRIMARY_MODEL,
      ) || 'gemini-flash-lite-latest';
    this.failoverModel =
      cleanEnv(
        this.configService.get<string>('GEMINI_FAILOVER_MODEL') ||
          process.env.GEMINI_FAILOVER_MODEL,
      ) || 'gemini-3.1-flash-lite';
    this.baseUrl =
      cleanEnv(
        this.configService.get<string>('GEMINI_API_URL') ||
          process.env.GEMINI_API_URL,
      ) || 'https://generativelanguage.googleapis.com/v1beta/models';

    this.httpClient = axios.create({
      timeout: 25000,
    });

    const redisUrl =
      this.configService.get<string>('REDIS_CACHE_URL') ||
      process.env.REDIS_CACHE_URL ||
      'redis://localhost:6379';

    try {
      const redisOpts = parseRedisUrl(redisUrl);
      this.redisClient = new Redis({
        ...redisOpts,
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        connectTimeout: Math.max(redisOpts.connectTimeout ?? 0, 5000),
        retryStrategy: (times: number) =>
          this.isDestroyed ? null : Math.min(times * 2000, 30000),
      });
      this.redisClient.on('error', () => {
        // Prevent unhandled error event; retryStrategy handles reconnects
      });
      this.redisClient.connect().catch(() => {
        this.logger.warn(
          'Redis initial connect failed; using in-memory semaphore & rate limiter fallback until Redis recovers.',
        );
      });
    } catch {
      this.redisClient = null;
    }
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  isCircuitOpen(): boolean {
    if (this.circuitState !== 'OPEN') return false;
    if (Date.now() - this.lastFailureTime > this.circuitResetTimeoutMs) {
      this.circuitState = 'HALF_OPEN';
      this.logger.log('Shared Gemini circuit breaker entered HALF_OPEN state.');
      return false;
    }
    return true;
  }

  async getCurrentRpmCount(): Promise<number> {
    const now = Date.now();
    const minuteAgo = now - 60000;
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        await this.redisClient.zremrangebyscore(GLOBAL_AI_BUCKET_KEY, 0, minuteAgo);
        return await this.redisClient.zcard(GLOBAL_AI_BUCKET_KEY);
      } catch {
        // fallback to in-memory
      }
    }
    this.inMemoryTokenTimestamps = this.inMemoryTokenTimestamps.filter(
      (t) => t > minuteAgo,
    );
    return this.inMemoryTokenTimestamps.length;
  }

  async getRemainingAdminCapacity(): Promise<number> {
    const used = await this.getCurrentRpmCount();
    return Math.max(0, GLOBAL_AI_MAX_RPM - used);
  }

  /**
   * Acquires semaphore slot (max 2 concurrent) and RPM bucket slot.
   * Priority reservation: USER callers cap at 7 RPM so 3 RPM are preserved for ADMIN.
   */
  async acquireRateLimitSlot(priority: AiCallPriority = 'ADMIN'): Promise<boolean> {
    const now = Date.now();
    if (this.isCircuitOpen()) {
      this.logger.warn('Shared Gemini circuit breaker is OPEN. Skipping LLM call.');
      return false;
    }

    const effectiveMaxRpm =
      priority === 'USER' ? USER_ALLOWED_MAX_RPM : GLOBAL_AI_MAX_RPM;

    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        const allowed = await this.redisClient.eval(
          GLOBAL_ACQUIRE_LUA_SCRIPT,
          2,
          GLOBAL_AI_SEMAPHORE_KEY,
          GLOBAL_AI_BUCKET_KEY,
          String(now),
          '60000',
          String(GLOBAL_AI_MAX_CONCURRENT),
          String(effectiveMaxRpm),
          '30',
          `${now}-${Math.random()}`,
        );
        return Number(allowed) === 1;
      } catch (err: any) {
        this.logger.warn(
          `Redis rate limit check failed, falling back to in-memory: ${err?.message || err}`,
        );
      }
    }

    // In-memory fallback
    if (this.inMemoryActiveCalls >= GLOBAL_AI_MAX_CONCURRENT) {
      return false;
    }

    const minuteAgo = now - 60000;
    this.inMemoryTokenTimestamps = this.inMemoryTokenTimestamps.filter(
      (t) => t > minuteAgo,
    );
    if (this.inMemoryTokenTimestamps.length >= effectiveMaxRpm) {
      return false;
    }

    this.inMemoryActiveCalls++;
    this.inMemoryTokenTimestamps.push(now);
    return true;
  }

  async releaseRateLimitSlot(): Promise<void> {
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        const val = await this.redisClient.decr(GLOBAL_AI_SEMAPHORE_KEY);
        if (val < 0) {
          await this.redisClient.set(GLOBAL_AI_SEMAPHORE_KEY, 0);
        }
        return;
      } catch (err: any) {
        this.logger.warn(
          `Redis release slot failed: ${err?.message || err}`,
        );
      }
    }
    if (this.inMemoryActiveCalls > 0) {
      this.inMemoryActiveCalls--;
    }
  }

  async recordAdditionalRpmCall(): Promise<void> {
    const now = Date.now();
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        await this.redisClient.zadd(
          GLOBAL_AI_BUCKET_KEY,
          now,
          `${now}-${Math.random()}`,
        );
        await this.redisClient.expire(GLOBAL_AI_BUCKET_KEY, 120);
      } catch (err: any) {
        this.logger.warn(
          `Redis record additional RPM call failed: ${err?.message || err}`,
        );
      }
    } else {
      this.inMemoryTokenTimestamps.push(now);
    }
  }

  /**
   * Executes a single raw Gemini HTTP call with optional retries (429/503).
   */
  async callRawModel(options: GeminiRawCallOptions): Promise<any> {
    const maxRetries = options.maxRetries ?? 0;
    const url = `${this.baseUrl}/${options.model}:generateContent`;

    const requestBody: Record<string, unknown> = {
      contents: options.contents,
    };
    if (options.systemInstruction) {
      requestBody.systemInstruction = {
        parts: [{ text: options.systemInstruction }],
      };
    }
    if (options.tools && options.tools.length > 0) {
      requestBody.tools = options.tools;
    }
    if (options.toolConfig) {
      requestBody.toolConfig = options.toolConfig;
    }
    if (options.generationConfig) {
      requestBody.generationConfig = options.generationConfig;
    }

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await this.httpClient.post(url, requestBody, {
          timeout: options.timeoutMs ?? 8000,
          headers: {
            'x-goog-api-key': this.apiKey,
          },
        });
        return response.data;
      } catch (err: any) {
        const status = err?.response?.status;
        const isRetryable = status === 429 || status === 503;
        if (!isRetryable || attempt === maxRetries) {
          throw err;
        }
        const baseBackoff = process.env.NODE_ENV === 'test' ? 1 : 1200;
        const waitMs = Math.min(
          10000,
          baseBackoff * Math.pow(2, attempt) +
            (process.env.NODE_ENV === 'test' ? 0 : Math.random() * 800),
        );
        this.logger.warn(
          `Model ${options.model} returned HTTP ${status}. Retrying in ${Math.round(waitMs)}ms (attempt ${attempt + 1}/${maxRetries})...`,
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
    return null;
  }

  /**
   * Executes Tier 1 (primaryModel) -> Tier 2 (failoverModel) under the shared semaphore & RPM bucket.
   * Always releases the semaphore slot in `finally`.
   */
  async generateWithFailover(
    options: GeminiFailoverCallOptions,
  ): Promise<GeminiGenerateResult | null> {
    if (!this.apiKey) {
      this.logger.warn('GEMINI_API_KEY is not configured.');
      return null;
    }

    let acquired = false;
    if (!options.skipAcquireSlot) {
      acquired = await this.acquireRateLimitSlot(options.priority ?? 'ADMIN');
      if (!acquired) {
        return null;
      }
    }

    const startTime = Date.now();
    let onlyClientPromptErrors = true;
    try {
      // Tier 1: Primary Model
      try {
        const data = await this.callRawModel({
          model: this.primaryModel,
          systemInstruction: options.systemInstruction,
          contents: options.contents,
          tools: options.tools,
          toolConfig: options.toolConfig,
          generationConfig: options.generationConfig,
          timeoutMs: options.primaryTimeoutMs ?? 8000,
          maxRetries: options.maxRetries ?? 2,
        });
        if (data?.candidates?.length) {
          this.recordSuccess();
          return {
            data,
            model: this.primaryModel,
            latencyMs: Date.now() - startTime,
            tier: 1,
          };
        }
        onlyClientPromptErrors = false;
      } catch (err: any) {
        const status = err?.response?.status;
        const apiErrMsg = err?.response?.data?.error?.message;
        if (status === 401 || status === 403) {
          this.logger.warn(
            `Primary model ${this.primaryModel} auth/permission error (${status}): ${apiErrMsg || err?.message || err}`,
          );
          this.recordFailure();
          return null;
        }
        if (status !== 400) {
          onlyClientPromptErrors = false;
        }
        this.logger.warn(
          `Primary model ${this.primaryModel} failed: ${apiErrMsg || err?.message || err}. Failing over to ${this.failoverModel}...`,
        );
      }

      // Tier 2: Failover Model
      try {
        await this.recordAdditionalRpmCall();
        const data = await this.callRawModel({
          model: this.failoverModel,
          systemInstruction: options.systemInstruction,
          contents: options.contents,
          tools: options.tools,
          toolConfig: options.toolConfig,
          generationConfig: options.generationConfig,
          timeoutMs: options.failoverTimeoutMs ?? options.primaryTimeoutMs ?? 8000,
          maxRetries: options.maxRetries ?? 1,
        });
        if (data?.candidates?.length) {
          this.recordSuccess();
          return {
            data,
            model: this.failoverModel,
            latencyMs: Date.now() - startTime,
            tier: 2,
          };
        }
        onlyClientPromptErrors = false;
      } catch (err: any) {
        const status = err?.response?.status;
        const apiErrMsg = err?.response?.data?.error?.message;
        if (status !== 400) {
          onlyClientPromptErrors = false;
        }
        this.logger.warn(
          `Failover model ${this.failoverModel} failed: ${apiErrMsg || err?.message || err}.`,
        );
      }

      if (!onlyClientPromptErrors) {
        this.recordFailure();
      }
      return null;
    } finally {
      if (acquired) {
        await this.releaseRateLimitSlot();
      }
    }
  }

  recordSuccess(): void {
    const now = Date.now();
    const wasNonClosed = this.circuitState !== 'CLOSED';
    this.consecutiveFailures = 0;
    this.circuitState = 'CLOSED';
    if (wasNonClosed) {
      this.outcomeWindow = [{ ts: now, ok: true }];
    } else {
      this.pushOutcome(now, true);
    }
  }

  recordFailure(): void {
    const now = Date.now();
    this.consecutiveFailures++;
    this.lastFailureTime = now;
    this.pushOutcome(now, false);

    const recent = this.outcomeWindow;
    const failureRate =
      recent.length >= 6
        ? recent.filter((x) => !x.ok).length / recent.length
        : 0;

    if (
      this.consecutiveFailures >= this.maxConsecutiveFailures ||
      this.circuitState === 'HALF_OPEN' ||
      failureRate > 0.5
    ) {
      this.circuitState = 'OPEN';
      this.logger.error(
        `Shared Gemini circuit breaker flipped to OPEN (consecutiveFailures=${this.consecutiveFailures}, failureRate=${(failureRate * 100).toFixed(1)}%).`,
      );
    }
  }

  private pushOutcome(now: number, ok: boolean): void {
    const cutoff = now - this.rollingWindowMs;
    this.outcomeWindow = this.outcomeWindow.filter((item) => item.ts > cutoff);
    this.outcomeWindow.push({ ts: now, ok });
  }

  async onModuleDestroy() {
    this.isDestroyed = true;
    if (this.redisClient) {
      try {
        if (this.redisClient.status === 'ready') {
          await this.redisClient.quit();
        } else {
          this.redisClient.disconnect(false);
        }
      } catch {
        this.redisClient.disconnect(false);
      }
    }
  }
}
