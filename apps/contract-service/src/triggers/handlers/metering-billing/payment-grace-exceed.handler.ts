import { Injectable } from '@nestjs/common';
import { BillingEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class PaymentGraceExceedHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_PAYMENT_GRACE_EXCEED';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const invoiceId = inputSnapshot?.invoiceId || 'UNKNOWN_INVOICE';
    const overdueAmount = Number(inputSnapshot?.overdueAmount || 0);
    const customCureDays = (contract as any)?.termsParameters?.curePeriodDays;
    const curePeriodDays = Number(inputSnapshot?.curePeriodDays || customCureDays || 10);
    const cureDeadline = new Date(now.getTime() + curePeriodDays * 24 * 3600 * 1000);

    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: BillingEventPatterns.CURE_PERIOD_ACTIVATED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        invoiceId,
        overdueAmount,
        curePeriodDays,
        cureDeadline: cureDeadline.toISOString(),
        activatedAt: now.toISOString(),
        message: `Hóa đơn đã quá hạn thanh toán. Kích hoạt thời hạn khắc phục ${curePeriodDays} ngày (Cure Period). Vui lòng hoàn tất thanh toán trước ngày ${cureDeadline.toLocaleDateString('vi-VN')} để tránh bị áp dụng chế tài vi phạm.`,
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'CURE_PERIOD_ACTIVATED',
      resultPayload: { curePeriodActivated: true, curePeriodDays, cureDeadline: cureDeadline.toISOString() },
    };
  }
}

