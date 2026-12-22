import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ContractSyncEventPatterns, EventAggregateTypes, hasActiveProjectionRoute, SecurityEventPatterns } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class IntegrityTamperHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_INTEGRITY_TAMPER';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const actualPdfHash = inputSnapshot?.actualPdfHash || '';
    const revisionNumber = Number(inputSnapshot?.revisionNumber || contract.revision || 1);

    // Truy vấn bản ghi ContractRevision để lấy hash gốc đã được đóng băng bất biến
    let expectedPdfHash = inputSnapshot?.expectedPdfHash;
    if (!expectedPdfHash && tx.contractRevision?.findFirst) {
      const revision = await tx.contractRevision.findFirst({
        where: {
          contractId: contract.id,
          revisionNumber,
        },
      });
      if (revision) {
        expectedPdfHash = revision.renderedPdfHash;
      }
    }

    // Nếu không có hash gốc để so sánh -> Cảnh báo thiếu bản ghi đối soát
    if (!expectedPdfHash) {
      return {
        success: false,
        actionTaken: 'FAILED_REVISION_NOT_FOUND',
        resultPayload: {
          error: `Không tìm thấy ContractRevision số ${revisionNumber} để đối soát hash.`,
        },
      };
    }

    // 1. Trường hợp Hash trùng khớp: Toàn vẹn dữ liệu được bảo toàn
    if (actualPdfHash.toLowerCase() === expectedPdfHash.toLowerCase()) {
      return {
        success: true,
        actionTaken: 'INTEGRITY_VERIFIED_CLEAN',
        resultPayload: {
          matches: true,
          expectedPdfHash,
          actualPdfHash,
          verifiedAt: now.toISOString(),
        },
      };
    }

    // 2. Trường hợp Hash sai lệch: Phát hiện can thiệp sửa đổi trái phép (TAMPERING DETECTED)
    // Lập tức đóng băng hợp đồng khẩn cấp để ngăn chặn mọi giao dịch tiếp theo
    await tx.$queryRaw`SELECT "id" FROM "contract" WHERE "id" = ${contract.id}::uuid FOR UPDATE`;
    await tx.contract.update({
      where: { id: contract.id },
      data: {
        isExecutionPaused: true,
        revision: { increment: 1 },
        updatedAt: now,
      },
    });
    await tx.contractFreezeReason.upsert({
      where: {
        contractId_reasonType_reasonId: {
          contractId: contract.id,
          reasonType: 'ADMIN',
          reasonId: executionId,
        },
      },
      create: {
        contractId: contract.id,
        reasonType: 'ADMIN',
        reasonId: executionId,
      },
      update: { status: 'ACTIVE', releasedAt: null },
    });

    const nextRevision = (contract.revision || 1) + 1;

    // Phát sự kiện an ninh mức độ CRITICAL ra Outbox
    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: nextRevision,
      orderingKey: contract.id,
      eventType: SecurityEventPatterns.INTEGRITY_TAMPER_DETECTED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        revisionNumber,
        expectedPdfHash,
        actualPdfHash,
        detectedAt: now.toISOString(),
        severity: 'CRITICAL',
        actionEnforced: 'CONTRACT_EXECUTION_PAUSED',
        message: `CẢNH BÁO AN NINH: Phát hiện sai lệch mã băm PDF SHA-256 trên hợp đồng ${contract.contractNumber}. Hợp đồng đã bị đóng băng khẩn cấp để điều tra.`,
        executionId,
      },
    });

    if (
      hasActiveProjectionRoute(ContractSyncEventPatterns.CONTRACT_SYNCED) &&
      typeof (outboxService as any)?.enqueueEvent === 'function' &&
      tx?.outboxMessage
    ) {
      await (outboxService as any).enqueueEvent(tx, {
        eventType: ContractSyncEventPatterns.CONTRACT_SYNCED,
        aggregateType: 'Contract',
        aggregateId: contract.id,
        aggregateRevision: nextRevision,
        correlationId: randomUUID(),
        providerId: contract.providerId,
        payload: {
          id: contract.id,
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          providerId: contract.providerId,
          customerId: contract.customerId,
          roomId: contract.roomId ?? null,
          status: contract.status,
          isExecutionPaused: true,
          settlementStatus: (contract as any).settlementStatus || 'NONE',
          startDate: contract.startDate instanceof Date ? contract.startDate.toISOString() : contract.startDate,
          endDate: contract.endDate ? new Date(contract.endDate).toISOString() : null,
          revision: nextRevision,
          updatedAt: now.toISOString(),
        },
      });
    }

    return {
      success: true,
      actionTaken: 'INTEGRITY_TAMPER_DETECTED_FROZEN',
      resultPayload: {
        matches: false,
        expectedPdfHash,
        actualPdfHash,
        isExecutionPaused: true,
        securityAlertTriggered: true,
      },
    };
  }
}

