import { Injectable } from '@nestjs/common';
import { ContractEventPatterns, EventAggregateTypes } from '@app/common';
import { AppealStatus } from '@prisma/client-contract';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class AppealWindowExpireHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_APPEAL_WINDOW_EXPIRE';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const violationCaseId = inputSnapshot?.violationCaseId;
    const penaltyAmount = Number(inputSnapshot?.penaltyAmount || 0);

    // Kiểm tra xem đương sự có nộp đơn khiếu nại đang ở trạng thái chờ duyệt (PENDING) không
    let hasPendingAppeal = false;
    if (violationCaseId && tx.violationAppeal?.findFirst) {
      const appeal = await tx.violationAppeal.findFirst({
        where: {
          violationCaseId,
          status: AppealStatus.PENDING,
        },
      });
      hasPendingAppeal = !!appeal;
    }

    if (hasPendingAppeal) {
      return {
        success: true,
        actionTaken: 'APPEAL_PENDING_NOOP',
        resultPayload: {
          violationCaseId,
          hasPendingAppeal: true,
          enforced: false,
          reason: 'Đang có khiếu nại chờ giải quyết, tạm hoãn hiệu lực cưỡng chế.',
        },
      };
    }

    // Không có khiếu nại sau 7 ngày: Chốt hiệu lực thi hành quyết định xử phạt vi phạm
    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.PENALTY_ENFORCED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        violationCaseId,
        penaltyAmount,
        enforcedAt: now.toISOString(),
        message: 'Đã hết thời hạn 7 ngày khiếu nại theo quy chế. Quyết định xử lý vi phạm chính thức có hiệu lực thi hành.',
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'PENALTY_ENFORCED_NO_APPEAL',
      resultPayload: {
        violationCaseId,
        enforced: true,
        penaltyAmount,
      },
    };
  }
}

