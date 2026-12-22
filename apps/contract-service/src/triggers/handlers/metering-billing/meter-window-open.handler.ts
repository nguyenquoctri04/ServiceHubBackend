import { Injectable } from '@nestjs/common';
import { EventAggregateTypes, MeteringEventPatterns } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class MeterWindowOpenHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_METER_WINDOW_OPEN';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const periodMonth = inputSnapshot?.periodMonth || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: MeteringEventPatterns.WINDOW_OPENED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        roomId: contract.roomId,
        periodMonth,
        openedAt: now.toISOString(),
        message: 'Kỳ chốt số điện nước đã mở. Vui lòng ghi nhận và xác nhận chỉ số tiêu thụ mới.',
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'METER_WINDOW_OPENED',
      resultPayload: { windowOpened: true, periodMonth },
    };
  }
}

