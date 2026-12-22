import { Injectable, Optional } from '@nestjs/common';
import { ComplianceEventPatterns, EventAggregateTypes } from '@app/common';
import { LegalHoldStatus } from '@prisma/client-contract';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';
import { PiiErasureOrchestratorService } from '../../../sagas/pii-erasure-orchestrator.service';

@Injectable()
export class PiiRetentionPurgeHandler implements ITriggerHandler {
  constructor(
    @Optional() private readonly piiErasureOrchestrator?: PiiErasureOrchestratorService,
  ) {}

  readonly triggerCode = 'TRIG_PII_RETENTION_PURGE';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const retentionMonths = Number(inputSnapshot?.retentionMonths || 12);

    // Wave 5 (D-05): Route through unified PiiErasureOrchestrator (PiiPurgeRequest -> ExecutePiiErasure command)
    if (
      this.piiErasureOrchestrator &&
      (tx as any)?.piiPurgeRequest &&
      (tx as any)?.outboxMessage &&
      contract.customerId
    ) {
      const orchestrated = await this.piiErasureOrchestrator.requestPiiErasure({
        identityId: contract.customerId,
        contractId: contract.id,
        requestedBy: executionId || 'TRIG_PII_RETENTION_PURGE',
        legalBasis: 'Nghị định 13/2023/NĐ-CP về bảo vệ dữ liệu cá nhân',
        targetServices: ['identity-service', 'contract-service'],
      });
      return {
        success: true,
        actionTaken: orchestrated.authorized ? 'PII_ERASURE_AUTHORIZED' : 'PURGE_BLOCKED_BY_LEGAL_HOLD',
        resultPayload: {
          contractId: contract.id,
          retentionMonths,
          authorized: orchestrated.authorized,
          blocked: !orchestrated.authorized,
          reason: orchestrated.reason ?? null,
          sagaId: orchestrated.sagaId ?? null,
        },
      };
    }

    // 1. Kiểm tra Lệnh bảo lưu chứng cứ pháp lý (Legal Hold Check)
    let activeLegalHold: any = null;
    if (tx.legalHold?.findFirst) {
      activeLegalHold = await tx.legalHold.findFirst({
        where: {
          contractId: contract.id,
          status: LegalHoldStatus.ACTIVE,
        },
      });
    }

    // Nếu đang có Lệnh bảo lưu pháp lý ACTIVE -> Tuyệt đối CHẶN việc tẩy xóa / làm mờ dữ liệu
    if (activeLegalHold) {
      await outboxService.publishLocal(tx, {
        aggregateType: EventAggregateTypes.CONTRACT,
        aggregateId: contract.id,
        aggregateRevision: contract.revision,
        orderingKey: contract.id,
        eventType: ComplianceEventPatterns.PII_PURGE_BLOCKED,
        payload: {
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          legalHoldId: activeLegalHold.id,
          reason: activeLegalHold.reason,
          blockedAt: now.toISOString(),
          message: 'Tẩy xóa dữ liệu PII bị ngăn chặn do hợp đồng đang chịu Lệnh bảo lưu chứng cứ pháp lý (Legal Hold) phục vụ tranh chấp/điều tra.',
          executionId,
        },
      });

      return {
        success: true,
        actionTaken: 'PURGE_BLOCKED_BY_LEGAL_HOLD',
        resultPayload: {
          blocked: true,
          legalHoldId: activeLegalHold.id,
          reason: activeLegalHold.reason,
        },
      };
    }

    // 2. Không có Legal Hold: Thực hiện làm mờ / tẩy xóa thông tin định danh cá nhân nhạy cảm theo NĐ 13/2023/NĐ-CP
    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision,
      orderingKey: contract.id,
      eventType: ComplianceEventPatterns.PII_PURGED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        customerId: contract.customerId,
        retentionMonths,
        purgedAt: now.toISOString(),
        legalBasis: 'Nghị định 13/2023/NĐ-CP về bảo vệ dữ liệu cá nhân (Hết thời hạn lưu trữ 12 tháng sau thanh lý)',
        message: `Đã hoàn tất tẩy xóa an toàn ảnh CCCD và dữ liệu eKYC của hợp đồng ${contract.contractNumber}.`,
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'PII_DATA_PURGED',
      resultPayload: {
        contractId: contract.id,
        retentionMonths,
        purged: true,
        masked: true,
      },
    };
  }
}

