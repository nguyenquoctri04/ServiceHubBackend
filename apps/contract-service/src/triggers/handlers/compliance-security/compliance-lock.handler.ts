import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ComplianceEventPatterns, ContractSyncEventPatterns, EventAggregateTypes, hasActiveProjectionRoute } from '@app/common';
import { RestrictionScopeType } from '@prisma/client-contract';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class ComplianceLockHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_COMPLIANCE_LOCK';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const documentType = inputSnapshot?.documentType || 'Giấy phép kinh doanh / Chứng chỉ hành nghề';
    const documentNumber = inputSnapshot?.documentNumber || 'N/A';
    const providerId = inputSnapshot?.providerId || contract.providerId;
    const violationActionId = inputSnapshot?.violationActionId;

    let restrictionCreated = false;
    let restrictionId: string | undefined;

    // Nếu có violationActionId hợp lệ trong context, tạo Restriction khóa quyền
    if (violationActionId && tx.restriction?.create) {
      const r = await tx.restriction.create({
        data: {
          violationActionId,
          providerId,
          scopeType: RestrictionScopeType.PLATFORM,
          reason: `Giấy tờ tuân thủ pháp lý "${documentType}" (Số: ${documentNumber}) đã hết hạn. Tạm khóa quyền tạo hợp đồng mới và nhận ca.`,
          startAt: now,
          createdBy: providerId,
          isDeleted: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      restrictionCreated = true;
      restrictionId = r.id;

      if (
        hasActiveProjectionRoute(ContractSyncEventPatterns.RESTRICTION_SYNCED) &&
        typeof (outboxService as any)?.enqueueEvent === 'function' &&
        tx?.outboxMessage
      ) {
        await (outboxService as any).enqueueEvent(tx, {
          eventType: ContractSyncEventPatterns.RESTRICTION_SYNCED,
          aggregateType: 'Restriction',
          aggregateId: r.id,
          aggregateRevision: (r as any).revision ?? 1,
          correlationId: randomUUID(),
          providerId: r.providerId ?? providerId,
          payload: {
            id: r.id,
            restrictionId: r.id,
            scopeType: r.scopeType,
            providerId: r.providerId ?? null,
            customerId: (r as any).customerId ?? null,
            serviceId: (r as any).serviceId ?? null,
            reason: r.reason ?? null,
            startAt: (r.startAt ?? now).toISOString(),
            endAt: (r as any).endAt ? new Date((r as any).endAt).toISOString() : null,
            isDeleted: Boolean(r.isDeleted),
            revision: (r as any).revision ?? 1,
            updatedAt: ((r as any).updatedAt ?? now).toISOString(),
          },
        });
      }
    }

    // Phát sự kiện khóa quyền nhận đơn/tạo hợp đồng mới
    const approvedBy = inputSnapshot?.approvedBy || inputSnapshot?.adminUserId;
    if (approvedBy) {
      await outboxService.publishLocal(tx, {
        aggregateType: EventAggregateTypes.CONTRACT,
        aggregateId: contract.id,
        aggregateRevision: contract.revision,
        orderingKey: contract.id,
        eventType: ComplianceEventPatterns.PROVIDER_LOCK_APPROVED,
        payload: {
          decisionId: violationActionId || executionId,
          approvedBy,
          approvedAt: now.toISOString(),
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          providerId,
          documentType,
          documentNumber,
          restrictionId,
          violationCaseId: inputSnapshot?.violationCaseId,
          reason: `Giấy tờ tuân thủ pháp lý "${documentType}" đã hết hạn.`,
          lockedAt: now.toISOString(),
          message: `Tài khoản tạm thời bị khóa quyền tạo hợp đồng mới do giấy tờ "${documentType}" đã hết hạn. Vui lòng nộp tài liệu gia hạn để được mở khóa.`,
          executionId,
        },
      });
    }

    return {
      success: true,
      actionTaken: 'COMPLIANCE_LOCK_APPLIED',
      resultPayload: {
        providerId,
        documentType,
        locked: true,
        restrictionCreated,
        restrictionId,
      },
    };
  }
}

