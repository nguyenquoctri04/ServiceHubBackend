import { Injectable } from '@nestjs/common';
import { ContractEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class DepositCheckHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_DEPOSIT_CHECK';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId } = ctx;

    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.DEPOSIT_CHECK_REMINDER,
      payload: {
        contractId: contract.id,
        providerId: contract.providerId,
        customerId: contract.customerId,
        contractNumber: contract.contractNumber,
        remindedAt: now.toISOString(),
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'DEPOSIT_CHECK_REMINDER_SENT',
      resultPayload: { notified: true },
    };
  }
}

