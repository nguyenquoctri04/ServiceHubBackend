import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerConfig {
  slidingWindowSize: number;
  minimumNumberOfCalls: number;
  failureRateThresholdPercent: number;
  slowCallRateThresholdPercent: number;
  slowCallDurationMs: number;
  openWaitMs: number;
  maxHalfOpenProbes: number;
}

interface CallSample {
  failed: boolean;
  slow: boolean;
  at: number;
}

interface BreakerBucket {
  state: CircuitBreakerState;
  openedAt: number;
  halfOpenInFlight: number;
  halfOpenCompleted: number;
  halfOpenFailures: number;
  samples: CallSample[];
}

@Injectable()
export class RpcCircuitBreakerService {
  private readonly buckets = new Map<string, BreakerBucket>();
  private readonly defaultConfig: CircuitBreakerConfig = {
    slidingWindowSize: 20,
    minimumNumberOfCalls: 10,
    failureRateThresholdPercent: 50,
    slowCallRateThresholdPercent: 70,
    slowCallDurationMs: 4000,
    openWaitMs: 15_000,
    maxHalfOpenProbes: 3,
  };

  private getBucket(dependency: string): BreakerBucket {
    let bucket = this.buckets.get(dependency);
    if (!bucket) {
      bucket = {
        state: 'CLOSED',
        openedAt: 0,
        halfOpenInFlight: 0,
        halfOpenCompleted: 0,
        halfOpenFailures: 0,
        samples: [],
      };
      this.buckets.set(dependency, bucket);
    }
    return bucket;
  }

  getState(dependency: string, config: Partial<CircuitBreakerConfig> = {}): CircuitBreakerState {
    const cfg = { ...this.defaultConfig, ...config };
    const bucket = this.getBucket(dependency);
    if (bucket.state === 'OPEN' && Date.now() - bucket.openedAt >= cfg.openWaitMs) {
      bucket.state = 'HALF_OPEN';
      bucket.halfOpenInFlight = 0;
      bucket.halfOpenCompleted = 0;
      bucket.halfOpenFailures = 0;
    }
    return bucket.state;
  }

  isOpen(dependency: string, config: Partial<CircuitBreakerConfig> = {}): boolean {
    return this.getState(dependency, config) === 'OPEN';
  }

  /**
   * Acquires execution permission under Circuit Breaker (T11, T12).
   * - OPEN -> throws 503 NOT_EXECUTED immediately
   * - HALF_OPEN -> caps concurrent probes at maxHalfOpenProbes; excess throws 503 NOT_EXECUTED
   */
  beforeCall(dependency: string, config: Partial<CircuitBreakerConfig> = {}): () => void {
    const cfg = { ...this.defaultConfig, ...config };
    const state = this.getState(dependency, cfg);
    const bucket = this.getBucket(dependency);

    if (state === 'OPEN') {
      const remainingWaitMs = Math.max(1000, cfg.openWaitMs - (Date.now() - bucket.openedAt));
      throw new ServiceUnavailableException({
        statusCode: 503,
        errorCode: ServiceHubErrorCode.DEPENDENCY_UNAVAILABLE,
        message: `Circuit breaker OPEN for ${dependency}`,
        outcome: 'NOT_EXECUTED',
        retryable: true,
        retryAfterMs: remainingWaitMs,
      });
    }

    if (state === 'HALF_OPEN') {
      if (bucket.halfOpenInFlight + bucket.halfOpenCompleted >= cfg.maxHalfOpenProbes) {
        throw new ServiceUnavailableException({
          statusCode: 503,
          errorCode: ServiceHubErrorCode.DEPENDENCY_UNAVAILABLE,
          message: `Circuit breaker HALF_OPEN probe limit (${cfg.maxHalfOpenProbes}) reached for ${dependency}`,
          outcome: 'NOT_EXECUTED',
          retryable: true,
          retryAfterMs: 1000,
        });
      }
      bucket.halfOpenInFlight += 1;
      let finished = false;
      return () => {
        if (finished) return;
        finished = true;
        bucket.halfOpenInFlight = Math.max(0, bucket.halfOpenInFlight - 1);
      };
    }

    return () => undefined;
  }

  recordOutcome(
    dependency: string,
    outcome: { failed: boolean; durationMs: number },
    config: Partial<CircuitBreakerConfig> = {},
  ): void {
    const cfg = { ...this.defaultConfig, ...config };
    const bucket = this.getBucket(dependency);
    const slow = outcome.durationMs >= cfg.slowCallDurationMs;

    if (bucket.state === 'HALF_OPEN') {
      bucket.halfOpenCompleted += 1;
      if (outcome.failed) {
        bucket.halfOpenFailures += 1;
        bucket.state = 'OPEN';
        bucket.openedAt = Date.now();
        bucket.samples = [];
        return;
      }
      if (bucket.halfOpenCompleted >= cfg.maxHalfOpenProbes && bucket.halfOpenFailures === 0) {
        bucket.state = 'CLOSED';
        bucket.samples = [];
      }
      return;
    }

    bucket.samples.push({ failed: outcome.failed, slow, at: Date.now() });
    if (bucket.samples.length > cfg.slidingWindowSize) {
      bucket.samples.shift();
    }

    if (bucket.samples.length < cfg.minimumNumberOfCalls) {
      return;
    }

    const total = bucket.samples.length;
    const failedCount = bucket.samples.filter((s) => s.failed).length;
    const slowCount = bucket.samples.filter((s) => s.slow).length;
    const failureRate = (failedCount / total) * 100;
    const slowRate = (slowCount / total) * 100;

    if (
      failureRate >= cfg.failureRateThresholdPercent ||
      slowRate >= cfg.slowCallRateThresholdPercent
    ) {
      bucket.state = 'OPEN';
      bucket.openedAt = Date.now();
    }
  }
}
