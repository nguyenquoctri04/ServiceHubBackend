import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ClientProxy } from '@nestjs/microservices';
import { ContractStatus } from '@prisma/client-contract';
import { PrismaService } from '../prisma/prisma.service';
import { ContractEventPatterns, EventAggregateTypes, OutboxService, SecureRpcService } from '@app/common';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { ContractRealtimeService } from './contract-realtime.service';
import { ContractProjectionProducerService } from '../projections/contract-projection-producer.service';
import { SagaOrchestratorService } from '../sagas/saga-orchestrator.service';

@Injectable()
export class ContractActivationWorker {
  private readonly logger = new Logger(ContractActivationWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject('BILLING_SERVICE') private readonly billingClient: ClientProxy,
    private readonly secureRpc: SecureRpcService,
    private readonly contractRealtime: ContractRealtimeService,
    private readonly outboxService: OutboxService,
    @Optional() private readonly syncProducer?: ContractProjectionProducerService,
    @Optional() private readonly sagaOrchestrator?: SagaOrchestratorService,
  ) {}

  @Cron('0 55 0 * * *', {
    name: 'activate-waiting-contracts',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async activateWaitingContracts(): Promise<void> {
    console.log("ACTIVE HOP DONG")
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    // Contract.startDate is a database DATE, so compare against midnight for the VN calendar day.
    const todayStart = new Date(`${today}T00:00:00.000Z`);

    try {
      const waiting = await this.prisma.contract.findMany({
        where: {
          status: ContractStatus.WAIT,
          startDate: { lte: todayStart },
        },
        select: {
          id: true,
          contractNumber: true,
          providerId: true,
          customerId: true,
          roomId: true,
          revision: true,
          renewedFromContractId: true,
        },
      });

      let activated = 0;
      let cancelled = 0;
      for (const contract of waiting) {
        if (contract.renewedFromContractId) {
          if (
            this.sagaOrchestrator &&
            (this.prisma as any)?.sagaInstance &&
            (this.prisma as any)?.outboxMessage
          ) {
            await this.sagaOrchestrator.startContractRenewalFinalizationSaga({
              contractId: contract.id,
              renewalRequestId: contract.renewedFromContractId,
              providerId: contract.providerId,
              previousContractId: contract.renewedFromContractId,
            });
            continue;
          }
          const result = await this.secureRpc.send<{
            canActivate: boolean;
            cancelled: boolean;
            reason?: string;
          }>(
            this.billingClient,
            { cmd: CustomerPatterns.FINALIZE_CONTRACT_RENEWAL },
            { renewalContractId: contract.id, previousContractId: contract.renewedFromContractId },
            30_000,
          );
          if (!result?.canActivate) {
            const cancelledCount = await this.prisma.$transaction(async (tx) => {
              const updated = await tx.contract.updateMany({
                where: { id: contract.id, status: ContractStatus.WAIT },
                data: { status: ContractStatus.CANCELLED, updatedAt: new Date(), revision: { increment: 1 } },
              });
              if (updated.count > 0 && this.syncProducer && tx.contract?.findUnique) {
                const latest = await tx.contract.findUnique({
                  where: { id: contract.id },
                  include: { services: { select: { servicePriceId: true, quantity: true } } },
                });
                if (latest) {
                  await this.syncProducer.enqueueContractSynced(tx, latest, latest.services);
                }
              }
              return updated.count;
            });
            if (cancelledCount) {
              cancelled += 1;
              this.contractRealtime.emitStatusChanged({
                contractId: contract.id,
                status: ContractStatus.CANCELLED,
                recipientUserIds: [contract.providerId, contract.customerId],
              });
            }
            continue;
          }
        }

        const activatedAt = new Date();
        const updatedCount = await this.prisma.$transaction(async (tx) => {
          const updated = await tx.contract.updateMany({
            where: { id: contract.id, status: ContractStatus.WAIT },
            data: { status: ContractStatus.ACTIVE, updatedAt: activatedAt, revision: { increment: 1 } },
          });
          if (updated.count > 0) {
            await this.outboxService.publishLocal(tx, {
              eventType: ContractEventPatterns.ACTIVATED,
              aggregateType: EventAggregateTypes.CONTRACT,
              aggregateId: contract.id,
              aggregateRevision: contract.revision + 1,
              orderingKey: contract.id,
              payload: {
                contractId: contract.id,
                contractNumber: contract.contractNumber,
                providerId: contract.providerId,
                customerId: contract.customerId,
                roomId: contract.roomId,
                status: ContractStatus.ACTIVE,
                activatedAt: activatedAt.toISOString(),
              },
            });
          }
          return updated.count;
        });
        if (updatedCount) {
          activated += 1;
          this.contractRealtime.emitStatusChanged({
            contractId: contract.id,
            status: ContractStatus.ACTIVE,
            recipientUserIds: [contract.providerId, contract.customerId],
          });
        }
      }

      if (activated || cancelled) {
        this.logger.log(`Activated ${activated} waiting contract(s); cancelled ${cancelled} renewal(s) with unpaid prior invoices.`);
      }
    } catch (error) {
      this.logger.error(
        'Failed to activate waiting contracts.',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  @Cron('0 0 0 * * *', {
    name: 'cancel-pending-contracts-past-start-date',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async cancelPendingContractsPastStartDate(): Promise<void> {
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    // startDate là kiểu DATE: chỉ hủy khi ngày bắt đầu nhỏ hơn ngày hiện tại.
    const todayStart = new Date(`${today}T00:00:00.000Z`);
    const now = new Date();

    try {
      const pendingToCancel = await this.prisma.contract.findMany({
        where: {
          status: {
            in: [
              ContractStatus.DRAFT,
              ContractStatus.PENDING_SIGNATURE,
              ContractStatus.PENDING_PAYMENT,
            ],
          },
          startDate: { lt: todayStart },
        },
        select: {
          id: true,
          contractNumber: true,
          providerId: true,
          customerId: true,
          roomId: true,
          revision: true,
        },
      });
      if (pendingToCancel.length === 0) {
        return;
      }

      const resultCount = await this.prisma.$transaction(async (tx) => {
        const result = await tx.contract.updateMany({
          where: {
            id: { in: pendingToCancel.map((c) => c.id) },
            status: {
              in: [
                ContractStatus.DRAFT,
                ContractStatus.PENDING_SIGNATURE,
                ContractStatus.PENDING_PAYMENT,
              ],
            },
            startDate: { lt: todayStart },
          },
          data: {
            status: ContractStatus.CANCELLED,
            updatedAt: now,
            revision: { increment: 1 },
          },
        });

        if (result.count > 0 && tx.contract?.findMany) {
          const updatedContracts = await tx.contract.findMany({
            where: {
              id: { in: pendingToCancel.map((c) => c.id) },
              status: ContractStatus.CANCELLED,
            },
            include: { services: { select: { servicePriceId: true, quantity: true } } },
          });
          for (const item of updatedContracts) {
            await this.outboxService.publishLocal(tx, {
              eventType: ContractEventPatterns.CANCELLED,
              aggregateType: EventAggregateTypes.CONTRACT,
              aggregateId: item.id,
              aggregateRevision: item.revision,
              orderingKey: item.id,
              payload: {
                contractId: item.id,
                contractNumber: item.contractNumber,
                providerId: item.providerId,
                customerId: item.customerId,
                roomId: item.roomId,
                reason: `Hợp đồng tự động hủy do quá ngày bắt đầu (${today}) mà chưa hoàn tất.`,
                cancelledAt: now.toISOString(),
              },
            });
            if (this.syncProducer) {
              await this.syncProducer.enqueueContractSynced(tx, item, item.services);
            }
          }
        }
        return result.count;
      });

      if (resultCount > 0) {
        this.logger.log(
          `Cancelled ${resultCount} pending contract(s) with startDate before ${today}.`,
        );
      }
    } catch (error) {
      this.logger.error(
        'Failed to cancel draft contracts past their start date.',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
