import { Injectable } from '@nestjs/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class RestrictionAutoLiftHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_RESTRICTION_AUTO_LIFT';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const restrictionId = inputSnapshot?.restrictionId;
    const providerId = inputSnapshot?.providerId || contract.providerId;
    const scopeType = inputSnapshot?.scopeType || 'PLATFORM';

    // Cập nhật gỡ bỏ hạn chế trong cơ sở dữ liệu (đánh dấu isDeleted: true)
    let liftedCount = 0;
    if (restrictionId && tx.restriction?.updateMany) {
      const updateResult = await tx.restriction.updateMany({
        where: {
          id: restrictionId,
          isDeleted: false,
        },
        data: {
          isDeleted: true,
          updatedAt: now,
        },
      });
      liftedCount = updateResult.count;
    } else if (tx.restriction?.updateMany) {
      const updateResult = await tx.restriction.updateMany({
        where: {
          providerId,
          isDeleted: false,
          endAt: { lte: now },
        },
        data: {
          isDeleted: true,
          updatedAt: now,
        },
      });
      liftedCount = updateResult.count;
    }

    // Phát sự kiện thông báo gỡ bỏ lệnh hạn chế tài khoản
    await outboxService.publishLocal(tx, {
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: 'contract.restriction_lifted.v1',
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId,
        restrictionId,
        scopeType,
        liftedAt: now.toISOString(),
        message: 'Thời hạn chế tài hạn chế quyền đã kết thúc. Tính năng tài khoản đã được tự động khôi phục hoàn toàn.',
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'RESTRICTION_AUTO_LIFTED',
      resultPayload: {
        restrictionId,
        providerId,
        liftedCount,
        restored: true,
      },
    };
  }
}

