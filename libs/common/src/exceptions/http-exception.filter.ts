import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { HTTP_HEADERS } from '../contracts/amqp-headers.constants';
import {
  OperationOutcome,
  ProblemDetailsResponse,
  ServiceHubErrorCode,
} from '../contracts/error-taxonomy.types';
import { getActiveTraceContext } from '../observability/otel-context.util';
import { redactString } from '../observability/structured-logger.service';
import { mapPrismaException } from './prisma-exception.mapper';

const STATUS_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

function defaultErrorCodeForStatus(status: number): ServiceHubErrorCode {
  switch (status) {
    case 400:
      return ServiceHubErrorCode.VALIDATION_FAILED;
    case 401:
      return ServiceHubErrorCode.AUTHENTICATION_FAILED;
    case 403:
      return ServiceHubErrorCode.FORBIDDEN;
    case 404:
      return ServiceHubErrorCode.NOT_FOUND;
    case 409:
      return ServiceHubErrorCode.CONFLICT;
    case 422:
      return ServiceHubErrorCode.IDEMPOTENCY_KEY_REUSED;
    case 429:
      return ServiceHubErrorCode.RATE_LIMIT_EXCEEDED;
    case 503:
      return ServiceHubErrorCode.DEPENDENCY_UNAVAILABLE;
    case 504:
      return ServiceHubErrorCode.DEADLINE_EXCEEDED;
    default:
      return ServiceHubErrorCode.INTERNAL_ERROR;
  }
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: any, host: ArgumentsHost): void {
    if (host.getType() !== 'http') {
      return;
    }

    const ctx = host.switchToHttp();
    const request = ctx.getRequest();
    const response = ctx.getResponse();

    const traceId = request?.traceId || getActiveTraceContext().traceId;
    const instance = request?.originalUrl || request?.url || '/';

    const prismaMapped = mapPrismaException(exception);
    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let errorCode: string = ServiceHubErrorCode.INTERNAL_ERROR;
    let message = 'Hệ thống đang gặp sự cố khi xử lý dữ liệu. Vui lòng thử lại sau.';
    let retryable = false;
    let retryAfterMs: number | undefined;
    let outcome: OperationOutcome | undefined;

    if (prismaMapped) {
      status = prismaMapped.status;
      errorCode = prismaMapped.errorCode;
      message = prismaMapped.message;
      retryable = prismaMapped.retryable;
      retryAfterMs = prismaMapped.retryAfterMs;
      outcome = prismaMapped.outcome;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const resp = exception.getResponse() as any;
      if (typeof resp === 'string') {
        message = resp;
        errorCode = defaultErrorCodeForStatus(status);
      } else if (resp && typeof resp === 'object') {
        errorCode = resp.errorCode || defaultErrorCodeForStatus(status);
        const rawMsg = resp.message ?? resp.detail ?? exception.message;
        message = Array.isArray(rawMsg)
          ? rawMsg.map((m) => String(m).trim()).filter(Boolean).join(', ')
          : String(rawMsg || STATUS_TITLES[status] || 'Request failed');
        retryable = typeof resp.retryable === 'boolean' ? resp.retryable : status === 503 || status === 504 || status === 429;
        retryAfterMs = typeof resp.retryAfterMs === 'number' ? resp.retryAfterMs : undefined;
        outcome = resp.outcome;
      }
    } else if (exception && typeof exception === 'object') {
      const rawStatus = exception.statusCode ?? exception.status;
      if (typeof rawStatus === 'number' && rawStatus >= 100 && rawStatus <= 599) {
        status = rawStatus;
      }
      errorCode = exception.errorCode || defaultErrorCodeForStatus(status);
      message = String(exception.message || exception.error || message);
      retryable = typeof exception.retryable === 'boolean' ? exception.retryable : status === 503 || status === 504 || status === 429;
      retryAfterMs = typeof exception.retryAfterMs === 'number' ? exception.retryAfterMs : undefined;
      outcome = exception.outcome;
    }

    // D-09: Enforce strict HTTP status mapping by errorCode
    if (errorCode === ServiceHubErrorCode.REPLAY_DETECTED) {
      status = HttpStatus.CONFLICT;
      retryable = false;
    } else if (errorCode === ServiceHubErrorCode.IDEMPOTENCY_KEY_REUSED) {
      status = HttpStatus.UNPROCESSABLE_ENTITY;
      retryable = false;
    } else if (errorCode === ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS) {
      status = HttpStatus.CONFLICT;
      retryable = true;
      retryAfterMs = retryAfterMs ?? 1000;
    } else if (
      errorCode === ServiceHubErrorCode.REPLAY_STORE_UNAVAILABLE ||
      errorCode === ServiceHubErrorCode.AUTH_FRESHNESS_UNAVAILABLE ||
      errorCode === ServiceHubErrorCode.NOT_EXECUTED
    ) {
      status = HttpStatus.SERVICE_UNAVAILABLE;
      retryable = true;
      retryAfterMs = retryAfterMs ?? 2000;
    }

    // Sanitize 5xx or technical leakage
    const lower = message.toLowerCase();
    const looksTechnical =
      lower.includes('prismaclient') ||
      lower.includes('sqlstate') ||
      lower.includes('postgres') ||
      lower.includes('econnrefused') ||
      lower.includes('syntaxerror') ||
      lower.includes('typeerror') ||
      lower.includes('referenceerror');
    if (looksTechnical || status >= 500) {
      if (status === 500 || looksTechnical) {
        message = 'Hệ thống đang gặp sự cố khi xử lý dữ liệu. Vui lòng thử lại sau.';
      }
    }

    this.logger.error(
      `HTTP ${status} [${errorCode}] traceId=${traceId}: ${redactString(message)}`,
    );

    if (typeof response.setHeader === 'function') {
      response.setHeader(HTTP_HEADERS.TRACE_ID_RESPONSE, traceId);
      // RFC 9110 Retry-After MUST be integer seconds (never ms)
      if (typeof retryAfterMs === 'number' && retryAfterMs > 0) {
        const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
        response.setHeader(HTTP_HEADERS.RETRY_AFTER, String(retryAfterSeconds));
      }
    }

    const body: ProblemDetailsResponse = {
      type: `https://servicehub.local/errors/${String(errorCode).toLowerCase()}`,
      title: STATUS_TITLES[status] || 'Error',
      status,
      detail: message,
      instance,
      errorCode,
      retryable,
      ...(typeof retryAfterMs === 'number' ? { retryAfterMs } : {}),
      ...(outcome ? { outcome } : {}),
      traceId,
      success: false,
      data: null,
      message,
    };

    response.status(status).json(body);
  }
}
