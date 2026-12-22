import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ContractEventPatterns, EventAggregateTypes } from '@app/common';
import { OutboxService } from '@app/common/reliability/outbox.service';
import { ContractFreezeReasonStatus, ContractFreezeReasonType, TriggerExecutionStatus } from '@prisma/client-contract';
import { ContractProjectionProducerService } from '../../projections/contract-projection-producer.service';

export interface FreezeResult {
  contractId: string;
  isPaused: boolean;
  frozenExecutionsCount: number;
  reason: string;
}

export interface UnfreezeResult {
  contractId: string;
  isPaused: boolean;
  resumedExecutionsCount: number;
  resumedBy: string;
}

@Injectable()
export class DisputeFreezeService {
  private readonly logger = new Logger(DisputeFreezeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxService: OutboxService,
    @Optional() private readonly syncProducer?: ContractProjectionProducerService,
  ) { }

  /**
   * Checks if a contract's automated clause triggers are frozen.
   */
  async isContractFrozen(contractId: string): Promise<boolean> {
    const contract = await this.prisma.contract.findUnique({
      where: { id: contractId },
      select: { isExecutionPaused: true },
    });
    return contract?.isExecutionPaused ?? false;
  }

  /**
   * Freezes all active or scheduled trigger executions for a contract when
   * a dispute is opened or a formal violation case is pending investigation.
   */
  async freezeContractTriggers(
    contractId: string,
    reason: string,
    disputeRefId?: string,
    reasonType: ContractFreezeReasonType = ContractFreezeReasonType.DISPUTE,
  ): Promise<FreezeResult> {
    this.logger.warn(`Freezing contract triggers for contract ${contractId}. Reason: ${reason}`);

    return this.prisma.$transaction(async (tx) => {
      // Serialize freeze changes per contract so concurrent reasons cannot overwrite each other.
      await tx.$queryRaw`SELECT "id" FROM "contract" WHERE "id" = ${contractId}::uuid FOR UPDATE`;
      const contract = await tx.contract.update({
        where: { id: contractId },
        data: { isExecutionPaused: true, revision: { increment: 1 } },
        select: { id: true, revision: true },
      });

      const stableReasonId = disputeRefId || `${reasonType.toLowerCase()}:${contractId}`;
      await tx.contractFreezeReason.upsert({
        where: { contractId_reasonType_reasonId: { contractId, reasonType, reasonId: stableReasonId } },
        create: { contractId, reasonType, reasonId: stableReasonId },
        update: { status: ContractFreezeReasonStatus.ACTIVE, releasedAt: null },
      });

      // 2. Pause all pending and in-flight trigger executions
      const updateResult = await tx.triggerExecution.updateMany({
        where: {
          contractId,
          status: {
            in: [TriggerExecutionStatus.SCHEDULED, TriggerExecutionStatus.EVALUATING],
          },
        },
        data: {
          status: TriggerExecutionStatus.PAUSED_DISPUTE,
          resultPayload: {
            disputeFreeze: {
              reason,
              disputeRefId: disputeRefId || null,
              reasonType,
              frozenAt: new Date().toISOString(),
            },
          },
        },
      });

      // 3. Emit transactional outbox event
      await this.outboxService.publishLocal(tx, {
        aggregateType: EventAggregateTypes.CONTRACT,
        aggregateId: contract.id,
        aggregateRevision: contract.revision,
        orderingKey: contract.id,
        eventType: ContractEventPatterns.TRIGGERS_FROZEN,
        payload: {
          contractId: contract.id,
          reason,
          disputeRefId: disputeRefId || null,
          frozenCount: updateResult.count,
          frozenAt: new Date().toISOString(),
        },
      });

      if (this.syncProducer && tx.contract?.findUnique) {
        const fullContract = await tx.contract.findUnique({
          where: { id: contract.id },
          include: { services: { select: { servicePriceId: true, quantity: true } } },
        });
        if (fullContract) {
          await this.syncProducer.enqueueContractSynced(tx, fullContract, fullContract.services);
        }
      }

      return {
        contractId: contract.id,
        isPaused: true,
        frozenExecutionsCount: updateResult.count,
        reason,
      };
    });
  }

  /**
   * Unfreezes triggers for a contract when a dispute is resolved or closed.
   * Moves paused executions back to SCHEDULED for evaluation.
   */
  async unfreezeContractTriggers(
    contractId: string,
    resumedBy: string,
    notes?: string,
    reasonType: ContractFreezeReasonType = ContractFreezeReasonType.DISPUTE,
    reasonId?: string,
  ): Promise<UnfreezeResult> {
    this.logger.log(`Unfreezing contract triggers for contract ${contractId} by ${resumedBy}`);

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "contract" WHERE "id" = ${contractId}::uuid FOR UPDATE`;
      const activeReasons = await tx.contractFreezeReason.findMany({
        where: { contractId, reasonType, status: ContractFreezeReasonStatus.ACTIVE },
        select: { id: true, reasonId: true },
      });
      const reasonsToRelease = reasonId
        ? activeReasons.filter((item) => item.reasonId === reasonId)
        : activeReasons;
      if (reasonsToRelease.length) {
        await tx.contractFreezeReason.updateMany({
          where: { id: { in: reasonsToRelease.map((item) => item.id) } },
          data: { status: ContractFreezeReasonStatus.RELEASED, releasedAt: new Date() },
        });
      }
      const remainingFreezeCount = await tx.contractFreezeReason.count({
        where: { contractId, status: ContractFreezeReasonStatus.ACTIVE },
      });
      const canResume = remainingFreezeCount === 0;
      const contract = await tx.contract.update({
        where: { id: contractId },
        data: { isExecutionPaused: !canResume, revision: { increment: 1 } },
        select: { id: true, revision: true },
      });

      // Resume executions only when the final active freeze reason has been released.
      const updateResult = canResume ? await tx.triggerExecution.updateMany({
        where: {
          contractId,
          status: TriggerExecutionStatus.PAUSED_DISPUTE,
        },
        data: {
          status: TriggerExecutionStatus.SCHEDULED,
          nextAttemptAt: new Date(),
          resultPayload: {
            disputeResume: {
              resumedBy,
              notes: notes || null,
              resumedAt: new Date().toISOString(),
            },
          },
        },
      }) : { count: 0 };

      // 3. Emit transactional outbox event
      if (canResume) await this.outboxService.publishLocal(tx, {
        aggregateType: EventAggregateTypes.CONTRACT,
        aggregateId: contract.id,
        aggregateRevision: contract.revision,
        orderingKey: contract.id,
        eventType: ContractEventPatterns.TRIGGERS_RESUMED,
        payload: {
          contractId: contract.id,
          resumedBy,
          notes: notes || null,
          resumedCount: updateResult.count,
          resumedAt: new Date().toISOString(),
        },
      });

      if (this.syncProducer && tx.contract?.findUnique) {
        const fullContract = await tx.contract.findUnique({
          where: { id: contract.id },
          include: { services: { select: { servicePriceId: true, quantity: true } } },
        });
        if (fullContract) {
          await this.syncProducer.enqueueContractSynced(tx, fullContract, fullContract.services);
        }
      }

      return {
        contractId: contract.id,
        isPaused: !canResume,
        resumedExecutionsCount: updateResult.count,
        resumedBy,
      };
    });
  }
}
