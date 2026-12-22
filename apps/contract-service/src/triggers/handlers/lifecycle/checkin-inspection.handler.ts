import { Injectable } from '@nestjs/common';
import { ContractEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class CheckinInspectionHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_CHECKIN_INSPECTION_CONFIRM';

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
      eventType: ContractEventPatterns.CHECKIN_CONFIRMED,
      payload: {
        contractId: contract.id,
        providerId: contract.providerId,
        customerId: contract.customerId,
        roomId: contract.roomId,
        confirmedAt: now.toISOString(),
        message: 'Hiện trạng bàn giao phòng đã được tự động xác nhận sau 48h nhận phòng.',
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'CHECKIN_AUTO_CONFIRMED',
      resultPayload: { checkinConfirmed: true },
    };
  }
}

