import { ArgumentsHost, Catch, HttpException, Logger } from '@nestjs/common';
import { BaseWsExceptionFilter, WsException } from '@nestjs/websockets';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';
import { getActiveTraceContext } from '../observability/otel-context.util';
import { redactString } from '../observability/structured-logger.service';

@Catch()
export class WsExceptionFilter extends BaseWsExceptionFilter {
  private readonly logger = new Logger(WsExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const client = host.switchToWs().getClient();
    const traceId = getActiveTraceContext().traceId;

    let errorCode: string = ServiceHubErrorCode.INTERNAL_ERROR;
    let message = 'WebSocket request failed';
    let status = 500;

    if (exception instanceof WsException) {
      const err = exception.getError();
      if (typeof err === 'string') {
        message = err;
        status = 400;
        errorCode = ServiceHubErrorCode.VALIDATION_FAILED;
      } else if (err && typeof err === 'object') {
        const obj = err as Record<string, any>;
        status = typeof obj.statusCode === 'number' ? obj.statusCode : 400;
        errorCode = obj.errorCode || ServiceHubErrorCode.VALIDATION_FAILED;
        message = String(obj.message || message);
      }
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const resp = exception.getResponse() as any;
      errorCode = resp?.errorCode || ServiceHubErrorCode.VALIDATION_FAILED;
      message = typeof resp === 'string' ? resp : String(resp?.message || exception.message);
    } else if (exception instanceof Error) {
      message = exception.message;
    }

    this.logger.warn(`WS error [${status}/${errorCode}] traceId=${traceId}: ${redactString(message)}`);

    if (client && typeof client.emit === 'function') {
      client.emit('exception', {
        status,
        errorCode,
        message: status >= 500 ? 'Hệ thống gặp sự cố kết nối thời gian thực.' : redactString(message),
        traceId,
      });
    }
  }
}
