import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';

export interface BulkheadConfig {
  maxConcurrent: number;
  maxQueue: number;
  queueTimeoutMs?: number;
}

interface DependencyBulkheadState {
  active: number;
  queue: Array<{
    resolve: (release: () => void) => void;
    reject: (err: Error) => void;
    timer?: NodeJS.Timeout;
  }>;
}

@Injectable()
export class RpcBulkheadService {
  private readonly states = new Map<string, DependencyBulkheadState>();
  private readonly defaultConfig: BulkheadConfig = {
    maxConcurrent: 32,
    maxQueue: 64,
    queueTimeoutMs: 1500,
  };

  private getState(dependency: string): DependencyBulkheadState {
    let state = this.states.get(dependency);
    if (!state) {
      state = { active: 0, queue: [] };
      this.states.set(dependency, state);
    }
    return state;
  }

  getMetrics(dependency: string) {
    const state = this.getState(dependency);
    return { active: state.active, queued: state.queue.length };
  }

  /**
   * Acquires a concurrency permit for a single RPC attempt.
   * Callers MUST release the returned handle immediately in `finally` (before retry backoff sleep).
   */
  async acquirePermit(
    dependency: string,
    config: Partial<BulkheadConfig> = {},
  ): Promise<() => void> {
    const cfg = { ...this.defaultConfig, ...config };
    const state = this.getState(dependency);

    if (state.active < cfg.maxConcurrent) {
      state.active += 1;
      return this.makeReleaseFn(dependency, cfg.maxConcurrent);
    }

    if (state.queue.length >= cfg.maxQueue) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        errorCode: ServiceHubErrorCode.DEPENDENCY_UNAVAILABLE,
        message: `Bulkhead capacity saturated for ${dependency}`,
        outcome: 'NOT_EXECUTED',
        retryable: true,
        retryAfterMs: 1000,
      });
    }

    return new Promise<() => void>((resolve, reject) => {
      const entry: DependencyBulkheadState['queue'][number] = {
        resolve,
        reject,
      };
      if (cfg.queueTimeoutMs && cfg.queueTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const idx = state.queue.indexOf(entry);
          if (idx >= 0) {
            state.queue.splice(idx, 1);
            reject(
              new ServiceUnavailableException({
                statusCode: 503,
                errorCode: ServiceHubErrorCode.DEPENDENCY_UNAVAILABLE,
                message: `Bulkhead queue wait timeout for ${dependency}`,
                outcome: 'NOT_EXECUTED',
                retryable: true,
                retryAfterMs: 1000,
              }),
            );
          }
        }, cfg.queueTimeoutMs);
        entry.timer.unref?.();
      }
      state.queue.push(entry);
    });
  }

  private makeReleaseFn(dependency: string, maxConcurrent = this.defaultConfig.maxConcurrent): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const state = this.getState(dependency);
      state.active = Math.max(0, state.active - 1);
      while (state.queue.length > 0 && state.active < maxConcurrent) {
        const next = state.queue.shift()!;
        if (next.timer) clearTimeout(next.timer);
        state.active += 1;
        next.resolve(this.makeReleaseFn(dependency, maxConcurrent));
        return;
      }
    };
  }
}
