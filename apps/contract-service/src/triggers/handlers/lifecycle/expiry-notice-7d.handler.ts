import { Injectable } from '@nestjs/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class ExpiryNotice7DHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_EXPIRY_NOTICE_7D';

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
      eventType: 'contract.expiry_notice_7d.v1',
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        endDate: contract.endDate,
        remindedAt: now.toISOString(),
        message: 'Hợp đồng sắp hết hạn trong 7 ngày. Vui lòng xem checklist kiểm kê tài sản và lịch bàn giao phòng.',
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'EXPIRY_NOTICE_7D_SENT',
      resultPayload: { notified: true },
    };
  }
}

