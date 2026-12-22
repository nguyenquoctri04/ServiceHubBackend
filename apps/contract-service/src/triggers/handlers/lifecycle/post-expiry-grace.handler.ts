import { Injectable } from '@nestjs/common';
import { ContractEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class PostExpiryGraceHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_POST_EXPIRY_GRACE';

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
      eventType: ContractEventPatterns.POST_EXPIRY_GRACE_CLOSED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        closedAt: now.toISOString(),
        message: 'Đã hết thời hạn 3 ngày hậu hợp đồng. Quyền tạo báo cáo vi phạm khấu trừ tiền cọc đã chính thức đóng.',
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'POST_EXPIRY_GRACE_CLOSED',
      resultPayload: { graceClosed: true },
    };
  }
}

