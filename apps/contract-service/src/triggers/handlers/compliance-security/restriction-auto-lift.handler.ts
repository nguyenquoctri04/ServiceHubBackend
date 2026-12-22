import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ContractEventPatterns, ContractSyncEventPatterns, EventAggregateTypes, hasActiveProjectionRoute } from '@app/common';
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
    const syncTargets =
      hasActiveProjectionRoute(ContractSyncEventPatterns.RESTRICTION_SYNCED) &&
      typeof (outboxService as any)?.enqueueEvent === 'function' &&
      tx?.outboxMessage &&
      tx.restriction?.findMany
        ? await tx.restriction.findMany({
            where: restrictionId
              ? { id: restrictionId, isDeleted: false }
              : { providerId, isDeleted: false, endAt: { lte: now } },
          })
        : [];

    if (restrictionId && tx.restriction?.updateMany) {
      const updateResult = await tx.restriction.updateMany({
        where: {
          id: restrictionId,
          isDeleted: false,
        },
        data: {
          isDeleted: true,
          revision: { increment: 1 },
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
          revision: { increment: 1 },
          updatedAt: now,
        },
      });
      liftedCount = updateResult.count;
    }

    if (liftedCount > 0 && syncTargets.length > 0) {
      for (const item of syncTargets) {
        await (outboxService as any).enqueueEvent(tx, {
          eventType: ContractSyncEventPatterns.RESTRICTION_SYNCED,
          aggregateType: 'Restriction',
          aggregateId: item.id,
          aggregateRevision: ((item as any).revision ?? 1) + 1,
          correlationId: randomUUID(),
          providerId: item.providerId ?? undefined,
          payload: {
            id: item.id,
            restrictionId: item.id,
            scopeType: item.scopeType,
            providerId: item.providerId ?? null,
            customerId: item.customerId ?? null,
            serviceId: item.serviceId ?? null,
            reason: item.reason ?? null,
            startAt: (item.startAt ?? now).toISOString(),
            endAt: item.endAt ? new Date(item.endAt).toISOString() : null,
            liftedAt: now.toISOString(),
            isDeleted: true,
            revision: ((item as any).revision ?? 1) + 1,
            updatedAt: now.toISOString(),
          },
        });
      }
    }

    // Phát sự kiện thông báo gỡ bỏ lệnh hạn chế tài khoản
    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.RESTRICTION_LIFTED,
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

