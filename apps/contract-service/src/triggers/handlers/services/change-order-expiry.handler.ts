import { Injectable } from '@nestjs/common';
import { ContractEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class ChangeOrderExpiryHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_CHANGE_ORDER_EXPIRY';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const changeOrderId = inputSnapshot?.changeOrderId || 'UNKNOWN_CHANGE_ORDER';
    const description = inputSnapshot?.description || 'Báo giá phụ tùng / phát sinh';
    const proposedAmount = Number(inputSnapshot?.proposedAmount || 0);

    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.CHANGE_ORDER_CANCELLED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        changeOrderId,
        description,
        proposedAmount,
        cancelledAt: now.toISOString(),
        message: `Quá 24 giờ khách hàng không phê duyệt báo giá phát sinh "${description}". Báo giá đã tự động bị hủy bỏ.`,
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'CHANGE_ORDER_AUTO_CANCELLED',
      resultPayload: {
        changeOrderId,
        cancelled: true,
        proposedAmount,
      },
    };
  }
}

