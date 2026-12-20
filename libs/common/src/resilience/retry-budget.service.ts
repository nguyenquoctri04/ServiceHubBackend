import { Injectable } from '@nestjs/common';

export interface RetryBudgetConfig {
  maxTokens: number;
  refillPerSecond: number;
  retryCost: number;
  successCredit: number;
}

interface BudgetBucket {
  tokens: number;
  lastRefillAt: number;
}

@Injectable()
export class RetryBudgetService {
  private readonly buckets = new Map<string, BudgetBucket>();
  private readonly defaultConfig: RetryBudgetConfig = {
    maxTokens: 50,
    refillPerSecond: 10,
    retryCost: 5,
    successCredit: 1,
  };

  private getBucket(dependency: string, cfg: RetryBudgetConfig): BudgetBucket {
    let bucket = this.buckets.get(dependency);
    const now = Date.now();
    if (!bucket) {
      bucket = { tokens: cfg.maxTokens, lastRefillAt: now };
      this.buckets.set(dependency, bucket);
      return bucket;
    }
    const elapsedSec = Math.max(0, (now - bucket.lastRefillAt) / 1000);
    bucket.tokens = Math.min(cfg.maxTokens, bucket.tokens + elapsedSec * cfg.refillPerSecond);
    bucket.lastRefillAt = now;
    return bucket;
  }

  recordSuccess(dependency: string, config: Partial<RetryBudgetConfig> = {}): void {
    const cfg = { ...this.defaultConfig, ...config };
    const bucket = this.getBucket(dependency, cfg);
    bucket.tokens = Math.min(cfg.maxTokens, bucket.tokens + cfg.successCredit);
  }

  tryConsumeRetry(dependency: string, config: Partial<RetryBudgetConfig> = {}): boolean {
    const cfg = { ...this.defaultConfig, ...config };
    const bucket = this.getBucket(dependency, cfg);
    if (bucket.tokens < cfg.retryCost) {
      return false;
    }
    bucket.tokens -= cfg.retryCost;
    return true;
  }
}
