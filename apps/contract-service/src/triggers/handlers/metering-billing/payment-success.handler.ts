import { Injectable } from '@nestjs/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';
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
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    const nextStatus = contract.startDate.toISOString().slice(0, 10) < today
      ? ContractStatus.WAIT
      : ContractStatus.ACTIVE;

    // Nếu hợp đồng đang chờ thanh toán trả trước (PENDING_PAYMENT) -> Chuyển sang ACTIVE
    if (contract.status === ContractStatus.PENDING_PAYMENT) {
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

      if (contractActivated) await outboxService.publishLocal(tx, {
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

