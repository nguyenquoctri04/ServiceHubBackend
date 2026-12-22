import { Injectable } from '@nestjs/common';
import { BillingEventPatterns, ContractEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class SilentAcceptanceHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_SILENT_ACCEPTANCE';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const customHours = (contract as any)?.termsParameters?.silentAcceptanceHours;
    const customDays = customHours ? customHours / 24 : (contract as any)?.termsParameters?.silentAcceptanceDays;
    const acceptanceDays = Number(inputSnapshot?.acceptanceDays || customDays || 2); // Ưu tiên cấu hình hợp đồng, mặc định 48h (2 ngày)
    const milestoneId = inputSnapshot?.milestoneId;
    const serviceName = inputSnapshot?.serviceName || 'Dịch vụ hoàn tất';
    const amountToRelease = Number(inputSnapshot?.amountToRelease || 0);

    // Phát sự kiện nghiệm thu im lặng tự động được xác lập
    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.SERVICE_AUTO_ACCEPTED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        milestoneId,
        serviceName,
        acceptanceDays,
        acceptedAt: now.toISOString(),
        message: `Hết thời hạn ${acceptanceDays} ngày nghiệm thu không có khiếu nại. Dịch vụ "${serviceName}" đã được tự động nghiệm thu thành công.`,
        executionId,
      },
    });

    // Phát sự kiện yêu cầu Billing giải phóng tiền tạm giữ (Escrow) sang cho Provider
    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: BillingEventPatterns.ESCROW_RELEASE_REQUESTED,
      payload: {
        contractId: contract.id,
        providerId: contract.providerId,
        customerId: contract.customerId,
        milestoneId,
        amountToRelease,
        releasedAt: now.toISOString(),
        reason: 'Nghiệm thu im lặng hợp lệ theo điều khoản hợp đồng.',
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'SILENT_ACCEPTANCE_CONFIRMED',
      resultPayload: {
        autoAccepted: true,
        acceptanceDays,
        escrowReleased: true,
        amountToRelease,
      },
    };
  }
}

