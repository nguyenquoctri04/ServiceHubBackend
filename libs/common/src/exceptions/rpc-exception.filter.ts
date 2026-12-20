import {
  ArgumentsHost,
  Catch,
  HttpException,
  Logger,
  RpcExceptionFilter as NestRpcExceptionFilter,
} from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { Observable, throwError } from 'rxjs';
import {
  FailureClass,
  OperationOutcome,
  ServiceHubErrorCode,
} from '../contracts/error-taxonomy.types';
import { getActiveTraceContext } from '../observability/otel-context.util';
import { redactString } from '../observability/structured-logger.service';
import { mapPrismaException } from './prisma-exception.mapper';

export interface NormalizedRpcError {
  statusCode: number;
  errorCode: ServiceHubErrorCode | string;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  outcome?: OperationOutcome;
  failureClass: FailureClass;
  traceId: string;
}

@Catch()
export class RpcExceptionFilter implements NestRpcExceptionFilter<any> {
  private readonly logger = new Logger(RpcExceptionFilter.name);

  catch(exception: any, host: ArgumentsHost): Observable<any> {
    if (host.getType() !== 'rpc') {
      return throwError(() => exception);
    }

    const normalized = this.normalize(exception);
    this.logger.warn(
      `RPC error [${normalized.statusCode}/${normalized.errorCode}] traceId=${normalized.traceId}: ${redactString(normalized.message)}`,
    );
    return throwError(() => normalized);
  }

  normalize(exception: any): NormalizedRpcError {
    const traceId = getActiveTraceContext().traceId;
    const prismaMapped = mapPrismaException(exception);
    if (prismaMapped) {
      return {
        statusCode: prismaMapped.status,
        errorCode: prismaMapped.errorCode,
        message: prismaMapped.message,
        retryable: prismaMapped.retryable,
        ...(prismaMapped.retryAfterMs !== undefined ? { retryAfterMs: prismaMapped.retryAfterMs } : {}),
        ...(prismaMapped.outcome ? { outcome: prismaMapped.outcome } : {}),
        failureClass: prismaMapped.failureClass,
        traceId,
      };
    }

    let raw: any = exception;
    if (exception instanceof RpcException) {
      raw = exception.getError();
    } else if (exception instanceof HttpException) {
      const resp = exception.getResponse();
      raw =
        typeof resp === 'object' && resp !== null
          ? { statusCode: exception.getStatus(), ...(resp as object) }
          : { statusCode: exception.getStatus(), message: resp };
    } else if (exception instanceof Error) {
      raw = {
        statusCode: (exception as any).statusCode || 500,
        errorCode: (exception as any).errorCode,
        message: exception.message,
        failureClass: (exception as any).failureClass,
        outcome: (exception as any).outcome,
      };
    }

    const statusCode =
      typeof raw?.statusCode === 'number' && Number.isInteger(raw.statusCode)
        ? raw.statusCode
        : 500;
    const errorCode =
      raw?.errorCode ||
      (statusCode === 401
        ? ServiceHubErrorCode.AUTHENTICATION_FAILED
        : statusCode === 403
          ? ServiceHubErrorCode.FORBIDDEN
          : statusCode === 404
            ? ServiceHubErrorCode.NOT_FOUND
            : statusCode === 409
              ? ServiceHubErrorCode.CONFLICT
              : statusCode === 422
                ? ServiceHubErrorCode.IDEMPOTENCY_KEY_REUSED
                : statusCode === 429
                  ? ServiceHubErrorCode.RATE_LIMIT_EXCEEDED
                  : statusCode === 503
                    ? ServiceHubErrorCode.DEPENDENCY_UNAVAILABLE
                    : statusCode === 504
                      ? ServiceHubErrorCode.DEADLINE_EXCEEDED
                      : statusCode >= 400 && statusCode < 500
                        ? ServiceHubErrorCode.VALIDATION_FAILED
                        : ServiceHubErrorCode.INTERNAL_ERROR);

    const failureClass: FailureClass =
      raw?.failureClass ||
      (errorCode === ServiceHubErrorCode.INVALID_SIGNATURE ||
      errorCode === ServiceHubErrorCode.UNAUTHORIZED_EVENT_SOURCE ||
      errorCode === ServiceHubErrorCode.REPLAY_DETECTED ||
      statusCode === 401
        ? 'SECURITY'
        : statusCode === 503 || statusCode === 504 || statusCode === 429
          ? 'TRANSIENT'
          : statusCode >= 400 && statusCode < 500
            ? 'PERMANENT'
            : 'UNKNOWN');

    const rawMessage =
      typeof raw === 'string'
        ? raw
        : Array.isArray(raw?.message)
          ? raw.message.join(', ')
          : raw?.message || raw?.error || 'Internal RPC error';

    const message =
      statusCode >= 500 && failureClass === 'UNKNOWN'
        ? 'Hệ thống đang gặp sự cố khi xử lý yêu cầu.'
        : redactString(String(rawMessage));

    return {
      statusCode,
      errorCode,
      message,
      retryable:
        typeof raw?.retryable === 'boolean'
          ? raw.retryable
          : failureClass === 'TRANSIENT',
      ...(typeof raw?.retryAfterMs === 'number' ? { retryAfterMs: raw.retryAfterMs } : {}),
      ...(raw?.outcome ? { outcome: raw.outcome } : {}),
      failureClass,
      traceId,
    };
  }
}
