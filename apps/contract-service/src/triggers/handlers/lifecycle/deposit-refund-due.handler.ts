import { Injectable } from '@nestjs/common';
import { ContractEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class DepositRefundDueHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_DEPOSIT_REFUND_DUE';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;
    const customRefundDays = (contract as any)?.termsParameters?.depositRefundDays;
    const refundDays = Number(inputSnapshot?.refundDays || customRefundDays || 15);
    const depositAmount = Math.round(Number((contract as any)?.depositAmount || 0));

    if (!contract.customerId || !contract.providerId || !Number.isSafeInteger(depositAmount) || depositAmount <= 0) {
      throw new Error(`Hợp đồng ${contract.id} thiếu thông tin khách hàng, nhà cung cấp hoặc số tiền cọc hợp lệ.`);
    }

    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.DEPOSIT_REFUND_DUE,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        refundDays,
        notifiedAt: now.toISOString(),
        message: `Hợp đồng đã hết hạn ${refundDays} ngày. Vui lòng rà soát biên bản bàn giao, hư hại và công nợ để tiếp tục xử lý tiền cọc. Thông báo này không tự phê duyệt hoặc tạo giao dịch hoàn tiền.`,
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'DEPOSIT_REFUND_REMINDER_SENT',
      resultPayload: { refundDueNotified: true, depositRefundRequested: false },
    };
  }
}

