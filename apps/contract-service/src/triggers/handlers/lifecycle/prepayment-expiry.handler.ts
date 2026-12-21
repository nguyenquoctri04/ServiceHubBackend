import { Inject, Injectable, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { SecureRpcService } from '@app/common';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';
import { ContractStatus } from '@prisma/client-contract';
import { ContractEventPatterns } from '@app/common/constants/event.patterns';
import { SagaOrchestratorService } from '../../../sagas/saga-orchestrator.service';

@Injectable()
export class PrepaymentExpiryHandler implements ITriggerHandler {
  constructor(
    @Optional() @Inject('BILLING_SERVICE') private readonly billingClient?: ClientProxy,
    @Optional() private readonly secureRpc?: SecureRpcService,
    @Optional() private readonly sagaOrchestrator?: SagaOrchestratorService,
  ) {}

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

    if (this.billingClient && this.secureRpc) {
      const deadlineAt = contract.signedAt
        ? new Date(contract.signedAt.getTime() + 2 * 60 * 60 * 1000).toISOString()
        : undefined;
      const paymentCheck = await this.secureRpc.send<{
        completeBeforeDeadline: boolean;
      }>(
        this.billingClient,
        { cmd: CustomerPatterns.CHECK_CONTRACT_REQUIRED_PAYMENTS },
        { contractId: contract.id, deadlineAt },
        10_000,
      );
      if (paymentCheck.completeBeforeDeadline) {
        return {
          success: true,
          actionTaken: 'NOOP_REQUIRED_PAYMENTS_PAID_BEFORE_DEADLINE',
          resultPayload: { completeBeforeDeadline: true },
        };
      }
    }

    // Wave 5: Delegate expiry cancellation through ContractExpiryVoidSaga (Billing soft-void first -> CANCELLED on reply)
    if (this.sagaOrchestrator && (tx as any)?.sagaInstance && (tx as any)?.outboxMessage) {
      const deadlineAt = (
        contract.signedAt ? new Date(contract.signedAt.getTime() + 2 * 60 * 60 * 1000) : now
      ).toISOString();
      const sagaRes = await this.sagaOrchestrator.startContractExpiryVoidSaga({
        contractId: contract.id,
        providerId: contract.providerId,
        deadlineAt,
        reason: 'Hết hạn thanh toán trả trước (quá 2 giờ). Khởi tạo Expiry Void Saga.',
      });
      return {
        success: true,
        actionTaken: 'STARTED_EXPIRY_VOID_SAGA',
        resultPayload: { sagaStarted: sagaRes.started, sagaId: sagaRes.saga?.id },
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

    // Fallback when running isolated trigger tests without SagaInstance/OutboxMessage tables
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

