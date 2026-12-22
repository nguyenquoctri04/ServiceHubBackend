import { Inject, Injectable, Optional, RequestTimeoutException } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, throwError } from 'rxjs';
import { timeout, catchError } from 'rxjs/operators';
import { HmacService } from './hmac.service';
import { ServiceIdentity } from './hmac.type';
import { injectTraceContextForHop } from '../observability/otel-context.util';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';
import { RpcBulkheadService } from '../resilience/rpc-bulkhead.service';
import { RpcCircuitBreakerService } from '../resilience/rpc-circuit-breaker.service';
import { RetryBudgetService } from '../resilience/retry-budget.service';
import { assertDeadlineNotExpired, mintDeadlineEpochMs } from '../resilience/deadline-context.util';

export const SERVICE_IDENTITY = 'SERVICE_IDENTITY';

export interface SecureRpcSendOptions {
  timeoutMs?: number;
  deadlineEpochMs?: number;
  idempotencyKey?: string;
  sigVersion?: 1 | 2;
  /** Enables bounded transient retries ONLY for strictly idempotent read RPCs. */
  retryableRead?: boolean;
  maxAttempts?: number;
  retryDelayMs?: number;
}

@Injectable()
export class SecureRpcService {
  constructor(
    private readonly hmacService: HmacService,
    private readonly bulkhead: RpcBulkheadService,
    private readonly circuitBreaker: RpcCircuitBreakerService,
    @Inject(SERVICE_IDENTITY)
    private readonly identity: ServiceIdentity,
    @Optional() private readonly retryBudget?: RetryBudgetService,
  ) {}

  async send<T = any>(
    client: ClientProxy,
    pattern: string | object,
    data: any = {},
    timeoutOrOptions: number | SecureRpcSendOptions = 15000,
  ): Promise<T> {
    const opts: SecureRpcSendOptions =
      typeof timeoutOrOptions === 'number'
        ? { timeoutMs: timeoutOrOptions }
        : timeoutOrOptions;
    const timeoutMs = opts.timeoutMs ?? 15000;
    const deadlineEpochMs = opts.deadlineEpochMs ?? mintDeadlineEpochMs('DEFAULT', timeoutMs);
    const dependency = this.getDependencyKey(client, pattern);
    const maxAttempts = opts.retryableRead ? Math.max(1, Math.min(3, opts.maxAttempts ?? 2)) : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await this.sendAttempt<T>(client, pattern, data, dependency, timeoutMs, deadlineEpochMs, opts);
        this.retryBudget?.recordSuccess(dependency);
        return res;
      } catch (err: any) {
        const canRetry =
          opts.retryableRead === true &&
          attempt < maxAttempts &&
          this.isRetryableReadError(err) &&
          this.hasRemainingTime(deadlineEpochMs) &&
          (this.retryBudget ? this.retryBudget.tryConsumeRetry(dependency) : true);

        if (!canRetry) {
          throw err;
        }
        const delayMs = opts.retryDelayMs ?? 100 * attempt;
        await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, Math.max(1, deadlineEpochMs - Date.now() - 10))));
      }
    }

    throw new RequestTimeoutException({
      statusCode: 504,
      errorCode: ServiceHubErrorCode.DEADLINE_EXCEEDED,
      message: 'Service unavailable or timed out',
      outcome: 'UNKNOWN',
      retryable: false,
    });
  }

  private async sendAttempt<T>(
    client: ClientProxy,
    pattern: string | object,
    data: any,
    dependency: string,
    timeoutMs: number,
    deadlineEpochMs: number,
    opts: SecureRpcSendOptions,
  ): Promise<T> {
    assertDeadlineNotExpired(deadlineEpochMs, 'GATEWAY_PRE_PUBLISH');
    const releaseBulkhead = await this.bulkhead.acquirePermit(dependency);
    let releaseProbe: (() => void) | undefined;
    const startedAt = Date.now();
    let failed = false;
    try {
      const sendRemainingMs = assertDeadlineNotExpired(deadlineEpochMs, 'GATEWAY_PRE_PUBLISH');
      releaseProbe = this.circuitBreaker.beforeCall(dependency);
      const boundedTimeoutMs = Math.max(1, Math.min(timeoutMs, sendRemainingMs));
      const patternKey =
        typeof pattern === 'string' ? pattern : JSON.stringify(pattern);

      const traceCarrier = injectTraceContextForHop();
      const request = this.hmacService.createRequest(
        this.identity.name,
        this.identity.secret,
        data,
        patternKey,
        {
          sigVersion: opts.sigVersion ?? 2,
          deadlineEpochMs,
          idempotencyKey: opts.idempotencyKey,
          traceparent: traceCarrier.traceparent,
          tracestate: traceCarrier.tracestate,
        },
      );

      return await firstValueFrom(
        client.send<T>(pattern, request).pipe(
          timeout(boundedTimeoutMs),
          catchError((err) => {
            if (err && err.name === 'TimeoutError') {
              return throwError(
                () =>
                  new RequestTimeoutException({
                    statusCode: 504,
                    errorCode: ServiceHubErrorCode.DEADLINE_EXCEEDED,
                    message: 'Service unavailable or timed out',
                    outcome: 'UNKNOWN',
                    retryable: false,
                  }),
              );
            }
            return throwError(() => err);
          }),
        ),
      );
    } catch (err: any) {
      const status = Number(err?.statusCode ?? err?.status ?? err?.error?.statusCode ?? err?.error?.status ?? 500);
      failed = status >= 500;
      throw err;
    } finally {
      if (releaseProbe) {
        this.circuitBreaker.recordOutcome(dependency, {
          failed,
          durationMs: Date.now() - startedAt,
        });
        releaseProbe();
      }
      releaseBulkhead();
    }
  }

  private isRetryableReadError(err: any): boolean {
    const code = err?.errorCode ?? err?.response?.errorCode ?? err?.error?.errorCode;
    const retryableFlag = err?.retryable ?? err?.response?.retryable ?? err?.error?.retryable;
    if (
      code === ServiceHubErrorCode.DEADLINE_EXCEEDED ||
      code === ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN ||
      code === ServiceHubErrorCode.REPLAY_STORE_UNAVAILABLE ||
      code === ServiceHubErrorCode.AUTH_FRESHNESS_UNAVAILABLE ||
      retryableFlag === false
    ) {
      return false;
    }
    const status = Number(err?.statusCode ?? err?.status ?? err?.error?.statusCode ?? err?.error?.status ?? 500);
    return status >= 500;
  }

  private hasRemainingTime(deadlineEpochMs: number): boolean {
    return deadlineEpochMs - Date.now() > 50;
  }

  private getDependencyKey(client: ClientProxy, pattern: string | object): string {
    const queue = (client as any)?.options?.queue;
    return typeof queue === 'string' ? queue : client.constructor.name;
  }

  emit(
    client: ClientProxy,
    pattern: string | object,
    data: any = {},
  ): void {
    const patternKey =
      typeof pattern === 'string' ? pattern : JSON.stringify(pattern);

    const traceCarrier = injectTraceContextForHop();
    const request = this.hmacService.createRequest(
      this.identity.name,
      this.identity.secret,
      data,
      patternKey,
      {
        sigVersion: 2,
        traceparent: traceCarrier.traceparent,
        tracestate: traceCarrier.tracestate,
      },
    );

    client.emit(pattern, request);
  }
}
