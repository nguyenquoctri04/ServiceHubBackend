import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { RmqContext } from '@nestjs/microservices';
import { Observable, from, throwError } from 'rxjs';
import { catchError, mergeMap, tap } from 'rxjs/operators';
import { FailureClassifierService } from './failure-classifier.service';
import { RetryHandoffService } from './retry-handoff.service';
import { RmqMessageSettlementService } from './rmq-message-settlement.service';

@Injectable()
export class RmqSettlementInterceptor implements NestInterceptor {
  constructor(
    private readonly settlement: RmqMessageSettlementService,
    private readonly classifier: FailureClassifierService,
    private readonly retryHandoff: RetryHandoffService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    if (context.getType() !== 'rpc') {
      return next.handle();
    }

    const rmqCtx = context.switchToRpc().getContext<RmqContext>();
    if (!rmqCtx || this.settlement.isNoAckContext(rmqCtx)) {
      return next.handle();
    }

    return next.handle().pipe(
      tap(() => {
        this.settlement.ackOnce(rmqCtx);
      }),
      catchError((err) =>
        from(this.settleOnError(rmqCtx, err)).pipe(
          mergeMap(() => throwError(() => err)),
        ),
      ),
    );
  }

  private async settleOnError(rmqCtx: RmqContext, err: unknown): Promise<void> {
    if (this.settlement.isSettled(rmqCtx)) {
      return;
    }
    const failureClass = this.classifier.classify(err);
    const reason = (err as any)?.errorCode || (err as any)?.message || 'HANDLER_ERROR';
    if (failureClass === 'TRANSIENT') {
      await this.retryHandoff.handoffOrDlq(rmqCtx, String(reason));
    } else {
      this.settlement.nackToDlqOnce(rmqCtx, `${failureClass}: ${String(reason)}`);
    }
  }
}
