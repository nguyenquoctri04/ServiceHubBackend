import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ContractSyncEventPatterns, hasActiveProjectionRoute } from '@app/common';
import {
  ITriggerHandler,
  TriggerHandlerContext,
  TriggerHandlerResult,
  resolveContractActivationStatus,
} from '../trigger-handler.interface';
import { ContractStatus } from '@prisma/client-contract';
import { ContractEventPatterns, BillingEventPatterns } from '@app/common/constants/event.patterns';

@Injectable()
export class PaymentSuccessHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_PAYMENT_SUCCESS';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const invoiceId = inputSnapshot?.invoiceId;
    const amount = Number(inputSnapshot?.amount || 0);

    let contractActivated = false;
    let contractStatusChanged = false;
    const nextStatus = resolveContractActivationStatus(contract.startDate, now);

    // Nếu hợp đồng đang chờ thanh toán trả trước (PENDING_PAYMENT) -> Chuyển sang ACTIVE
    if (contract.status === ContractStatus.PENDING_PAYMENT) {
      const paymentDeadlineAt = contract.signedAt
        ? new Date(contract.signedAt.getTime() + 2 * 60 * 60 * 1000)
        : null;
      const latestRequiredPaidAt = inputSnapshot?.paidAt
        ? new Date(inputSnapshot.paidAt)
        : null;
      const paidBeforeDeadline = Boolean(
        paymentDeadlineAt &&
        latestRequiredPaidAt &&
        Number.isFinite(latestRequiredPaidAt.getTime()) &&
        latestRequiredPaidAt <= paymentDeadlineAt,
      );

      if (paidBeforeDeadline) {
        await tx.contract.update({
          where: { id: contract.id },
          data: {
            status: nextStatus,
            updatedAt: now,
            revision: { increment: 1 },
          },
        });
        contractStatusChanged = true;
        contractActivated = nextStatus === ContractStatus.ACTIVE;
      }

      if (contractActivated) {
        await outboxService.publishLocal(tx, {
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
            reason: 'Thanh toán cước trả trước thành công.',
            executionId,
          },
        });
      } else if (
        contractStatusChanged &&
        hasActiveProjectionRoute(ContractSyncEventPatterns.CONTRACT_SYNCED) &&
        typeof (outboxService as any)?.enqueueEvent === 'function' &&
        tx?.outboxMessage
      ) {
        await (outboxService as any).enqueueEvent(tx, {
          eventType: ContractSyncEventPatterns.CONTRACT_SYNCED,
          aggregateType: 'Contract',
          aggregateId: contract.id,
          aggregateRevision: contract.revision + 1,
          correlationId: randomUUID(),
          providerId: contract.providerId,
          payload: {
            id: contract.id,
            contractId: contract.id,
            contractNumber: contract.contractNumber,
            providerId: contract.providerId,
            customerId: contract.customerId,
            roomId: contract.roomId ?? null,
            status: nextStatus,
            isExecutionPaused: Boolean((contract as any).isExecutionPaused),
            settlementStatus: (contract as any).settlementStatus || 'NONE',
            startDate: contract.startDate instanceof Date ? contract.startDate.toISOString() : contract.startDate,
            endDate: contract.endDate ? new Date(contract.endDate).toISOString() : null,
            revision: contract.revision + 1,
            updatedAt: now.toISOString(),
          },
        });
      }

    }

    // Phát sự kiện đối soát gạch nợ thành công
    await outboxService.publishLocal(tx, {
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: contract.revision + (contractStatusChanged ? 1 : 0),
      orderingKey: contract.id,
      eventType: 'billing.payment_reconciled.v1',
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        invoiceId,
        amount,
        reconciledAt: now.toISOString(),
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'PAYMENT_SUCCESS_RECONCILED',
      resultPayload: { contractActivated, reconciled: true, invoiceId, amount },
    };
  }
}

