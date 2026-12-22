import { Injectable } from '@nestjs/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';
import { ContractStatus } from '@prisma/client-contract';
import { ContractEventPatterns, EventAggregateTypes } from '@app/common';

@Injectable()
export class SignExpiryHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_SIGN_EXPIRY';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId } = ctx;

    // Guard: Nếu hợp đồng không còn ở trạng thái chờ ký (đã ký ACTIVE hoặc đã CANCELLED) -> Bỏ qua
    if (contract.status && contract.status !== ContractStatus.PENDING_SIGNATURE) {
      return {
        success: true,
        actionTaken: 'NOOP_NOT_PENDING_SIGNATURE',
        resultPayload: { currentStatus: contract.status },
      };
    }

    const createdAt = new Date(contract.createdAt);
    const diffHours = (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60);

    if (diffHours >= 168) {
      // Quá 7 ngày (168h): Hủy dự thảo và giải phóng phòng
      await tx.contract.update({
        where: { id: contract.id },
        data: {
          status: ContractStatus.CANCELLED,
          updatedAt: now,
          revision: { increment: 1 },
        },
      });

      await outboxService.publishLocal(tx, {
        aggregateType: EventAggregateTypes.CONTRACT,
        aggregateId: contract.id,
        aggregateRevision: contract.revision + 1,
        orderingKey: contract.id,
        eventType: ContractEventPatterns.CANCELLED,
        payload: {
          contractId: contract.id,
          reason: 'Hết thời hạn ký số (quá 7 ngày chờ ký). Tự động hủy hợp đồng và giải phóng phòng.',
          cancelledAt: now.toISOString(),
          executionId,
        },
      });

      return {
        success: true,
        actionTaken: 'CANCELLED_SIGN_EXPIRY',
        resultPayload: { cancelled: true, diffHours },
      };
    } else {
      // 48h nhắc ký: Gửi thông báo nhắc nhở ký số
      await outboxService.publishLocal(tx, {
        aggregateType: EventAggregateTypes.CONTRACT,
        aggregateId: contract.id,
        aggregateRevision: contract.revision,
        orderingKey: contract.id,
        eventType: ContractEventPatterns.SIGN_REMINDER,
        payload: {
          contractId: contract.id,
          providerId: contract.providerId,
          customerId: contract.customerId,
          contractNumber: contract.contractNumber,
          diffHours,
          remindedAt: now.toISOString(),
          executionId,
        },
      });

      return {
        success: true,
        actionTaken: 'SIGN_REMINDER_SENT',
        resultPayload: { reminded: true, diffHours },
      };
    }
  }
}

