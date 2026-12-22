import { Injectable } from '@nestjs/common';
import { BillingEventPatterns, ContractEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class WarrantyExpiryHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_WARRANTY_EXPIRY';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const serviceName = inputSnapshot?.serviceName || 'Dịch vụ đã hoàn tất';
    const customWarrantyMonths = (contract as any)?.termsParameters?.warrantyPeriodMonths;
    const warrantyMonths = Number(
      inputSnapshot?.warrantyMonths ?? (customWarrantyMonths !== undefined ? customWarrantyMonths : 3)
    );
    const retainedDepositAmount = Number(inputSnapshot?.retainedDepositAmount || 0);

    // Phát sự kiện hết hạn bảo hành
    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.WARRANTY_EXPIRED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        serviceName,
        warrantyMonths,
        expiredAt: now.toISOString(),
        message: `Thời hạn bảo hành ${warrantyMonths} tháng của dịch vụ "${serviceName}" đã kết thúc. Ca dịch vụ chính thức đóng hoàn toàn.`,
        executionId,
      },
    });

    // Nếu có tiền bảo lãnh bảo hành được tạm giữ (retained warranty deposit) -> phát yêu cầu giải tỏa hoàn trả cho Provider
    if (retainedDepositAmount > 0) {
      await outboxService.publishLocal(tx, {
        aggregateType: EventAggregateTypes.CONTRACT,
        aggregateId: contract.id,
        aggregateRevision: contract.revision,
        orderingKey: contract.id,
        eventType: BillingEventPatterns.WARRANTY_DEPOSIT_RELEASED,
        payload: {
          contractId: contract.id,
          providerId: contract.providerId,
          customerId: contract.customerId,
          retainedDepositAmount,
          releasedAt: now.toISOString(),
          reason: 'Hết hạn bảo hành không có sự cố phát sinh. Giải tỏa 100% tiền bảo lãnh.',
          executionId,
        },
      });
    }

    return {
      success: true,
      actionTaken: 'WARRANTY_EXPIRED_CLOSED',
      resultPayload: {
        warrantyClosed: true,
        warrantyMonths,
        retainedDepositReleased: retainedDepositAmount > 0,
        retainedDepositAmount,
      },
    };
  }
}

