import { Injectable } from '@nestjs/common';
import { EventAggregateTypes, MeteringEventPatterns } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class MeterSpikeAlertHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_METER_SPIKE_ALERT';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const currentUsage = Number(inputSnapshot?.currentUsage || 0);
    const averageUsage = Number(inputSnapshot?.averageUsage || 0);
    const utilityType = inputSnapshot?.utilityType || 'ELECTRICITY'; // ELECTRICITY | WATER
    const thresholdPercent = Number(inputSnapshot?.thresholdPercent || 200);

    const isSpike = averageUsage > 0 && currentUsage >= averageUsage * (thresholdPercent / 100);

    if (isSpike) {
      const spikeRatio = Math.round((currentUsage / averageUsage) * 100);

      await outboxService.publishLocal(tx, {
        aggregateType: EventAggregateTypes.CONTRACT,
        aggregateId: contract.id,
        aggregateRevision: contract.revision,
        orderingKey: contract.id,
        eventType: MeteringEventPatterns.SPIKE_ALERT,
        payload: {
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          providerId: contract.providerId,
          customerId: contract.customerId,
          roomId: contract.roomId,
          utilityType,
          currentUsage,
          averageUsage,
          spikeRatio,
          thresholdPercent,
          alertedAt: now.toISOString(),
          message: `Cảnh báo: Sản lượng ${utilityType === 'ELECTRICITY' ? 'điện' : 'nước'} tăng vọt ${spikeRatio}% so với mức tiêu thụ trung bình. Vui lòng kiểm tra thiết bị rò rỉ hoặc bất thường.`,
          executionId,
        },
      });

      return {
        success: true,
        actionTaken: 'METER_SPIKE_ALERT_SENT',
        resultPayload: { spikeDetected: true, currentUsage, averageUsage, spikeRatio },
      };
    }

    return {
      success: true,
      actionTaken: 'NOOP_NO_SPIKE',
      resultPayload: { spikeDetected: false, currentUsage, averageUsage },
    };
  }
}

