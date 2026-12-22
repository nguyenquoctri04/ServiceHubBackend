import { Injectable } from '@nestjs/common';
import { ContractEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';
import { ContractStatus } from '@prisma/client-contract';

@Injectable()
export class ContractExpireHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_CONTRACT_EXPIRE';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId } = ctx;

    // Guard: Chỉ chuyển sang EXPIRED nếu hợp đồng đang ở trạng thái ACTIVE (tránh can thiệp hợp đồng đã CANCELLED / TERMINATED)
    if (contract.status && contract.status !== ContractStatus.ACTIVE) {
      return {
        success: true,
        actionTaken: 'NOOP_NOT_ACTIVE',
        resultPayload: { currentStatus: contract.status },
      };
    }

    await tx.contract.update({
      where: { id: contract.id },
      data: {
        status: ContractStatus.EXPIRED,
        updatedAt: now,
        revision: { increment: 1 },
      },
    });

    await outboxService.publishLocal(tx, {
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: contract.id,
      aggregateRevision: contract.revision + 1,
      orderingKey: contract.id,
      eventType: ContractEventPatterns.EXPIRED,
      payload: {
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        roomId: contract.roomId,
        expiredAt: now.toISOString(),
        executionId,
      },
    });

    return {
      success: true,
      actionTaken: 'CONTRACT_EXPIRED',
      resultPayload: { expired: true },
    };
  }
}

