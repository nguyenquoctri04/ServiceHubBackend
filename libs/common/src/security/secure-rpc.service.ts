import { Inject, Injectable, RequestTimeoutException } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, throwError } from 'rxjs';
import { timeout, catchError } from 'rxjs/operators';
import { HmacService } from './hmac.service';
import { ServiceIdentity } from './hmac.type';
import { injectTraceContextForHop } from '../observability/otel-context.util';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';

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
        deadlineEpochMs: opts.deadlineEpochMs,
        idempotencyKey: opts.idempotencyKey,
        traceparent: traceCarrier.traceparent,
        tracestate: traceCarrier.tracestate,
      },
    );

    return firstValueFrom(
      client.send<T>(pattern, request).pipe(
        timeout(timeoutMs),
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
