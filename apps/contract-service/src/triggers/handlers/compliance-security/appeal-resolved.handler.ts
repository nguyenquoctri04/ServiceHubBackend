import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ContractEventPatterns, ContractSyncEventPatterns, EventAggregateTypes, hasActiveProjectionRoute } from '@app/common';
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
      const syncTargets =
        hasActiveProjectionRoute(ContractSyncEventPatterns.RESTRICTION_SYNCED) &&
        typeof (outboxService as any)?.enqueueEvent === 'function' &&
        tx?.outboxMessage &&
        tx.restriction?.findMany
          ? await tx.restriction.findMany({
              where: {
                violationAction: { violationCaseId },
                isDeleted: false,
              },
            })
          : [];

      const updateRes = await tx.restriction.updateMany({
        where: {
          violationAction: { violationCaseId },
          isDeleted: false,
        },
        data: {
          isDeleted: true,
          revision: { increment: 1 },
          updatedAt: now,
        },
      });
      liftedRestrictionsCount = updateRes.count;

      if (liftedRestrictionsCount > 0 && syncTargets.length > 0) {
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
    }

    // Phát sự kiện giải tỏa chế tài và hoàn tiền phạt (nếu có)
    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.APPEAL_REMEDIED,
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

