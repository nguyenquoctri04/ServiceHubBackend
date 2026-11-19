import { Injectable } from '@nestjs/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class DepositRefundDueHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_DEPOSIT_REFUND_DUE';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId } = ctx;

    await outboxService.publishLocal(tx, {
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: 'contract.deposit_refund_due.v1',
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        notifiedAt: now.toISOString(),
        message: 'Sau 15 ngày hết hạn và không có biên bản hư hại. Mở khóa nghĩa vụ hoàn trả 100% tiền cọc cho khách hàng.',
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'DEPOSIT_REFUND_REMINDER_SENT',
      resultPayload: { refundDueNotified: true },
    };
  }
}

