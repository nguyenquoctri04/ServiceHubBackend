import { Injectable } from '@nestjs/common';
import { EventAggregateTypes, MeteringEventPatterns } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class MeterOverdueReadHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_METER_OVERDUE_READ';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const overdueDays = Number(inputSnapshot?.overdueDays || 3);
    const utilityType = inputSnapshot?.utilityType || 'ALL';

    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: MeteringEventPatterns.OVERDUE_READING,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        roomId: contract.roomId,
        overdueDays,
        utilityType,
        alertedAt: now.toISOString(),
        message: `Đã quá hạn ${overdueDays} ngày kể từ ngày chốt sổ nhưng chưa có số đo mới. Bật cờ cảnh báo trên dashboard.`,
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'METER_OVERDUE_ALERT_SENT',
      resultPayload: { overdueAlerted: true, overdueDays },
    };
  }
}

