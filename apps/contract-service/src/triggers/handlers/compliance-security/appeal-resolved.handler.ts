import { Injectable } from '@nestjs/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class AppealResolvedHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_APPEAL_RESOLVED';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const appealId = inputSnapshot?.appealId;
    const violationCaseId = inputSnapshot?.violationCaseId;
    const refundPenaltyAmount = Number(inputSnapshot?.refundPenaltyAmount || 0);
    const resolutionNote = inputSnapshot?.resolutionNote || 'Khiếu nại được chấp thuận sau khi xem xét bổ sung chứng cứ.';

    // Gỡ bỏ các restriction phát sinh từ violation case này
    let liftedRestrictionsCount = 0;
    if (violationCaseId && tx.restriction?.updateMany) {
      const updateRes = await tx.restriction.updateMany({
        where: {
          violationAction: { violationCaseId },
          isDeleted: false,
        },
        data: {
          isDeleted: true,
          updatedAt: now,
        },
      });
      liftedRestrictionsCount = updateRes.count;
    }

    // Phát sự kiện giải tỏa chế tài và hoàn tiền phạt (nếu có)
    await outboxService.publishLocal(tx, {
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: 'contract.appeal_remedied.v1',
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        appealId,
        violationCaseId,
        refundPenaltyAmount,
        resolutionNote,
        remediedAt: now.toISOString(),
        message: `Khiếu nại được duyệt chấp thuận. Lệnh xử phạt đã được hủy bỏ và gỡ bỏ toàn bộ hạn chế. ${refundPenaltyAmount > 0 ? `Hoàn trả ${refundPenaltyAmount.toLocaleString('vi-VN')} VND tiền phạt vi phạm.` : ''}`,
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'APPEAL_REMEDY_APPLIED',
      resultPayload: {
        appealId,
        violationCaseId,
        liftedRestrictionsCount,
        refundPenaltyAmount,
        resolved: true,
      },
    };
  }
}

