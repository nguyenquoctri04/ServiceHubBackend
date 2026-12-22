import { Injectable } from '@nestjs/common';
import { BillingEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class PaymentRemindHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_PAYMENT_REMIND';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const invoiceId = inputSnapshot?.invoiceId || 'UNKNOWN_INVOICE';
    const dueDate = inputSnapshot?.dueDate;
    const totalAmount = Number(inputSnapshot?.totalAmount || 0);
    const daysBeforeDue = Number(inputSnapshot?.daysBeforeDue || 3);

    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: BillingEventPatterns.PAYMENT_REMIND,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        invoiceId,
        dueDate,
        totalAmount,
        daysBeforeDue,
        remindedAt: now.toISOString(),
        message: `Hóa đơn cước dịch vụ sẽ đến hạn thanh toán trong ${daysBeforeDue} ngày tới. Số tiền cần thanh toán: ${totalAmount.toLocaleString('vi-VN')} VNĐ.`,
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'PAYMENT_REMINDER_SENT',
      resultPayload: { reminded: true, daysBeforeDue, totalAmount },
    };
  }
}

