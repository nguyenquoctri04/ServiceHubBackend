import { Injectable } from '@nestjs/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';
import { ContractStatus } from '@prisma/client-contract';
import { ContractEventPatterns } from '@app/common/constants/event.patterns';

@Injectable()
export class PrepaymentExpiryHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_PREPAYMENT_EXPIRY';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId } = ctx;

    if (contract.status !== ContractStatus.PENDING_PAYMENT) {
      return {
        success: true,
        actionTaken: 'NOOP_NOT_PENDING_PAYMENT',
        resultPayload: { currentStatus: contract.status },
      };
    }

    await tx.contract.update({
      where: { id: contract.id },
      data: {
        status: ContractStatus.CANCELLED,
        updatedAt: now,
        revision: { increment: 1 },
      },
    });

    // Phát Outbox Event yêu cầu Billing hủy hóa đơn trả trước với Idempotency Key
    await outboxService.publishLocal(tx, {
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: contract.revision + 1,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.CANCELLED,
      payload: {
        contractId: contract.id,
        reason: 'Hết hạn thanh toán trả trước (quá 2 giờ). Tự động hủy hợp đồng và hóa đơn cước.',
        cancelledAt: now.toISOString(),
        idempotencyKey: `CANCEL_PREPAY_${contract.id}`,
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'CANCELLED_PREPAYMENT_EXPIRED',
      resultPayload: { cancelled: true },
    };
  }
}

