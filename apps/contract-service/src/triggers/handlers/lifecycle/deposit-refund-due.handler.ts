import { Injectable } from '@nestjs/common';
import { BillingEventPatterns } from '@app/common';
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
        refundDays,
        notifiedAt: now.toISOString(),
        message: `Sau ${refundDays} ngày hết hạn và không có biên bản hư hại. Mở khóa nghĩa vụ hoàn trả 100% tiền cọc cho khách hàng.`,
        executionId,
      },
    });

    // Gửi yêu cầu hoàn cọc sang billing; ledger được tạo idempotent theo contractId.
    await outboxService.publishLocal(tx, {
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: BillingEventPatterns.DEPOSIT_REFUND_REQUESTED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        depositAmount,
        executionId,
        reason: `Hoàn tiền cọc sau ${refundDays} ngày kể từ khi hết hạn hợp đồng.`,
        requestedAt: now.toISOString(),
      },
    });

    return {
      success: true,
      actionTaken: 'DEPOSIT_REFUND_REMINDER_SENT',
      resultPayload: { refundDueNotified: true, depositRefundRequested: true },
    };
  }
}

