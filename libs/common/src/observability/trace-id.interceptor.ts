import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { HTTP_HEADERS } from '../contracts/amqp-headers.constants';
import {
  extractTraceContext,
  runWithTraceContext,
} from './otel-context.util';

@Injectable()
export class TraceIdInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const ctxType = context.getType();
    if (ctxType === 'http') {
      const http = context.switchToHttp();
      const request = http.getRequest();
      const response = http.getResponse();

      const activeCtx = extractTraceContext(request?.headers);
      request.traceId = activeCtx.traceId;
      request.traceparent = activeCtx.traceparent;
      if (activeCtx.tracestate) {
        request.tracestate = activeCtx.tracestate;
      }

      if (response && typeof response.setHeader === 'function') {
        response.setHeader(HTTP_HEADERS.TRACE_ID_RESPONSE, activeCtx.traceId);
      }

      return new Observable((subscriber) =>
        runWithTraceContext(activeCtx, () => next.handle().subscribe(subscriber)),
      );
    }

    if (ctxType === 'rpc') {
      const rpcCtx = context.switchToRpc();
      const data = rpcCtx.getData() as any;
      const carrier = data?.meta || data || {};
      const activeCtx = extractTraceContext(carrier);
      return new Observable((subscriber) =>
        runWithTraceContext(activeCtx, () => next.handle().subscribe(subscriber)),
      );
    }

    return next.handle();
  }
}
