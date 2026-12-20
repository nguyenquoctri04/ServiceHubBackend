import { ArgumentsHost, Catch, ExceptionFilter, Logger, Optional } from '@nestjs/common';
import type { RmqContext } from '@nestjs/microservices';
import { Observable, from, throwError } from 'rxjs';
import { mergeMap } from 'rxjs/operators';
import { HttpExceptionFilter } from '../exceptions/http-exception.filter';
import { RpcExceptionFilter } from '../exceptions/rpc-exception.filter';
import { FailureClassifierService } from './failure-classifier.service';
import { RetryHandoffService } from './retry-handoff.service';
import { RmqMessageSettlementService } from './rmq-message-settlement.service';

/**
 * Global exception filter for RMQ consumers (ADR-006).
 * Catches Guard rejections (e.g. HmacGuard which executes BEFORE interceptors in NestJS 10.4.22)
 * as well as any unsettled Pipe/Handler errors, settling each message exactly once.
 */
@Catch()
export class RmqSettlementExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(RmqSettlementExceptionFilter.name);
  private readonly rpcFilter = new RpcExceptionFilter();
  private readonly httpFilter = new HttpExceptionFilter();

  constructor(
    private readonly settlement: RmqMessageSettlementService,
    private readonly classifier: FailureClassifierService,
    private readonly retryHandoff: RetryHandoffService,
    @Optional() private readonly innerRpcFilter?: RpcExceptionFilter,
  ) {}

  catch(exception: any, host: ArgumentsHost): any {
    if (host.getType() === 'http') {
      return this.httpFilter.catch(exception, host);
    }
    if (host.getType() !== 'rpc') {
      return throwError(() => exception);
    }

    const rmqCtx = host.switchToRpc().getContext<RmqContext>();
    const normalized = (this.innerRpcFilter || this.rpcFilter).normalize(exception);

    if (!rmqCtx || this.settlement.isNoAckContext(rmqCtx) || this.settlement.isSettled(rmqCtx)) {
      return throwError(() => normalized);
    }

    return from(this.settleUnsettled(rmqCtx, exception, normalized.errorCode)).pipe(
      mergeMap(() => throwError(() => normalized)),
    );
  }

  private async settleUnsettled(
    rmqCtx: RmqContext,
    exception: unknown,
    errorCode: string,
  ): Promise<void> {
    try {
      const failureClass = this.classifier.classify(exception);
      if (failureClass === 'TRANSIENT') {
        await this.retryHandoff.handoffOrDlq(rmqCtx, errorCode);
      } else {
        this.settlement.nackToDlqOnce(rmqCtx, `${failureClass}: ${errorCode}`);
      }
    } catch (settleErr: any) {
      this.logger.error(`Failed to settle RMQ message: ${settleErr?.message || settleErr}`);
    }
  }
}
