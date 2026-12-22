import { Inject, Injectable, RequestTimeoutException } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, throwError } from 'rxjs';
import { timeout, catchError } from 'rxjs/operators';
import { HmacService } from './hmac.service';
import { ServiceIdentity } from './hmac.type';
import { injectTraceContextForHop } from '../observability/otel-context.util';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';
import { RpcBulkheadService } from '../resilience/rpc-bulkhead.service';
import { RpcCircuitBreakerService } from '../resilience/rpc-circuit-breaker.service';
import { assertDeadlineNotExpired, mintDeadlineEpochMs } from '../resilience/deadline-context.util';

export const SERVICE_IDENTITY = 'SERVICE_IDENTITY';

export interface SecureRpcSendOptions {
  timeoutMs?: number;
  deadlineEpochMs?: number;
  idempotencyKey?: string;
  sigVersion?: 1 | 2;
}

@Injectable()
export class SecureRpcService {
  constructor(
    private readonly hmacService: HmacService,
    private readonly bulkhead: RpcBulkheadService,
    private readonly circuitBreaker: RpcCircuitBreakerService,
    @Inject(SERVICE_IDENTITY)
    private readonly identity: ServiceIdentity,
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

    return firstValueFrom(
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
