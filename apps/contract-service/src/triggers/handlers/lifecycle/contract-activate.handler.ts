import { Injectable } from '@nestjs/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';
import { ContractStatus } from '@prisma/client-contract';
import { ContractEventPatterns } from '@app/common/constants/event.patterns';

@Injectable()
export class ContractActivateHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_CONTRACT_ACTIVATE';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId } = ctx;

    // Guard: Nếu hợp đồng đã ACTIVE hoặc đã CANCELLED / TERMINATED -> Không kích hoạt lại
    if (contract.status && contract.status !== ContractStatus.PENDING_SIGNATURE && contract.status !== ContractStatus.PENDING_PAYMENT) {
      return {
        success: true,
        actionTaken: 'NOOP_NOT_PENDING_ACTIVATION',
        resultPayload: { currentStatus: contract.status },
      };
    }

    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    const nextStatus = contract.startDate.toISOString().slice(0, 10) < today
      ? ContractStatus.WAIT
      : ContractStatus.ACTIVE;

    await tx.contract.update({
      where: { id: contract.id },
      data: {
        status: nextStatus,
        signedAt: contract.signedAt || now,
        updatedAt: now,
        revision: { increment: 1 },
      },
    });

    // Tạo bản ghi snapshot ContractRevision nếu chưa có
    const existingRevision = await tx.contractRevision.findUnique({
      where: {
        contractId_revisionNumber: {
          contractId: contract.id,
          revisionNumber: contract.revision,
        },
      },
    });

    if (!existingRevision) {
      const contractFile = await tx.contractFile.findFirst({
        where: { contractId: contract.id },
        select: { hashContract: true, pdfUrl: true },
      });

      await tx.contractRevision.create({
        data: {
          contractId: contract.id,
          revisionNumber: contract.revision,
          renderedPdfHash: contractFile?.hashContract || 'SNAPSHOT_ACTIVATED',
          signedPdfUrl: contractFile?.pdfUrl || null,
          termsSnapshot: {
            depositAmount: (contract as any).depositAmount ? Number((contract as any).depositAmount) : 0,
            termsParameters: (contract as any).termsParameters || {},
            terms: (contract as any).terms || [],
          },
          triggersSnapshot: {},
          signedAt: contract.signedAt || now,
          createdAt: now,
        },
      });
    }

    if (nextStatus === ContractStatus.ACTIVE) await outboxService.publishLocal(tx, {
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: contract.revision + 1,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.ACTIVATED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        roomId: contract.roomId,
        activatedAt: now.toISOString(),
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'ACTIVATED_CONTRACT',
      resultPayload: { activated: nextStatus === ContractStatus.ACTIVE, status: nextStatus },
    };
  }
}

