import { Controller, Inject, Optional } from '@nestjs/common';
import { ClientProxy, MessagePattern, Payload } from '@nestjs/microservices';
import { createHash } from 'node:crypto';
import { ContractStatus } from '@prisma/client-contract';
import {
  canonicalJson,
  CommandPatterns,
  ContractEventPatterns,
  EventAggregateTypes,
  InboxConsumerNames,
  InboxService,
  OutboxService,
  SecureRpcService,
  ServiceEventSources,
  TriggerRpcPatterns,
} from '@app/common';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { PrismaService } from '../prisma/prisma.service';
import { SagaOrchestratorService } from './saga-orchestrator.service';
import { PiiErasureOrchestratorService } from './pii-erasure-orchestrator.service';
import { ContractProjectionProducerService } from '../projections/contract-projection-producer.service';

@Controller()
export class ContractSagaCommandsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly sagaOrchestrator: SagaOrchestratorService,
    private readonly piiErasureOrchestrator: PiiErasureOrchestratorService,
    @Optional() private readonly outboxService?: OutboxService,
    @Optional() @Inject('BILLING_SERVICE') private readonly billingClient?: ClientProxy,
    @Optional() private readonly secureRpc?: SecureRpcService,
    @Optional() private readonly syncProducer?: ContractProjectionProducerService,
  ) {}

  @MessagePattern({ cmd: TriggerRpcPatterns.CHECK_PII_SAFETY })
  checkPiiSafety(
    @Payload()
    payload: {
      contractId: string;
      customerId?: string;
      identityId?: string;
      authorizationVersion?: number;
    },
  ) {
    return this.piiErasureOrchestrator.checkPiiSafety(payload);
  }

  // Note: BillingEventPatterns.INVOICE_CANCELLED is handled in ContractProjectionController.onInvoiceCancelled
  // so projection update and Expiry Void Saga reply share one ServerRMQ handler without overwriting each other.

  @MessagePattern(CommandPatterns.FINALIZE_CONTRACT_RENEWAL)
  async handleFinalizeContractRenewalCommand(@Payload() raw: any) {
    const commandId = raw?.commandId || raw?.id || '00000000-0000-4000-8000-000000000000';
    const source = raw?.source || ServiceEventSources.CONTRACT;
    const payload = raw?.payload || raw?.data || raw || {};
    const expiresAt = raw?.expiresAt ? new Date(raw.expiresAt) : null;
    if (expiresAt && expiresAt.getTime() <= Date.now()) {
      return { skipped: true, reason: 'COMMAND_EXPIRED' };
    }

    let renewalOutcome: { canActivate: boolean; cancelled: boolean; reason?: string } = {
      canActivate: true,
      cancelled: false,
    };

    if (this.billingClient && this.secureRpc && payload.contractId && payload.previousContractId) {
      renewalOutcome = await this.secureRpc.send<{
        canActivate: boolean;
        cancelled: boolean;
        reason?: string;
      }>(
        this.billingClient,
        { cmd: CustomerPatterns.FINALIZE_CONTRACT_RENEWAL },
        {
          renewalContractId: payload.contractId,
          previousContractId: payload.previousContractId,
        },
        30_000,
      );
    }

    const res = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: InboxConsumerNames.CONTRACT_FINALIZE_RENEWAL_CMD,
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.FINALIZE_CONTRACT_RENEWAL,
      payloadHash: createHash('sha256').update(canonicalJson(payload)).digest('hex'),
      aggregateType: EventAggregateTypes.CONTRACT,
      aggregateId: payload.contractId || commandId,
      handler: async (tx) => {
        const now = new Date();
        if (payload.contractId && tx.contract?.updateMany) {
          if (!renewalOutcome.canActivate) {
            const cancelled = await tx.contract.updateMany({
              where: {
                id: payload.contractId,
                status: { in: [ContractStatus.WAIT, ContractStatus.PENDING_PAYMENT] },
              },
              data: {
                status: ContractStatus.CANCELLED,
                updatedAt: now,
                revision: { increment: 1 },
                activeSagaId: null,
                workflowSyncState: 'NONE',
              },
            });
            if (cancelled.count > 0 && tx.contract?.findUnique) {
              const latest = await tx.contract.findUnique({
                where: { id: payload.contractId },
                include: { services: { select: { servicePriceId: true, quantity: true } } },
              });
              if (latest && this.outboxService && tx.outboxMessage) {
                await this.outboxService.publishLocal(tx, {
                  eventType: ContractEventPatterns.CANCELLED,
                  aggregateType: EventAggregateTypes.CONTRACT,
                  aggregateId: latest.id,
                  aggregateRevision: latest.revision,
                  orderingKey: latest.id,
                  sagaId: payload.sagaId ?? null,
                  payload: {
                    contractId: latest.id,
                    contractNumber: latest.contractNumber,
                    providerId: latest.providerId,
                    customerId: latest.customerId,
                    reason: 'Hợp đồng cũ còn hóa đơn chưa thanh toán khi kích hoạt gia hạn.',
                    cancelledAt: now.toISOString(),
                  },
                });
                await this.syncProducer?.enqueueContractSynced(tx, latest, latest.services);
              } else if (latest && this.syncProducer) {
                await this.syncProducer.enqueueContractSynced(tx, latest, latest.services);
              }
            }
          } else {
            const activated = await tx.contract.updateMany({
              where: { id: payload.contractId, status: ContractStatus.WAIT },
              data: {
                status: ContractStatus.ACTIVE,
                updatedAt: now,
                revision: { increment: 1 },
                activeSagaId: null,
                workflowSyncState: 'NONE',
              },
            });
            if (activated.count > 0 && tx.contract?.findUnique) {
              const latest = await tx.contract.findUnique({
                where: { id: payload.contractId },
                include: { services: { select: { servicePriceId: true, quantity: true } } },
              });
              if (latest && this.outboxService && tx.outboxMessage) {
                await this.outboxService.publishLocal(tx, {
                  eventType: ContractEventPatterns.ACTIVATED,
                  aggregateType: EventAggregateTypes.CONTRACT,
                  aggregateId: latest.id,
                  aggregateRevision: latest.revision,
                  orderingKey: latest.id,
                  sagaId: payload.sagaId ?? null,
                  payload: {
                    contractId: latest.id,
                    contractNumber: latest.contractNumber,
                    providerId: latest.providerId,
                    customerId: latest.customerId,
                    roomId: latest.roomId,
                    status: ContractStatus.ACTIVE,
                    activatedAt: now.toISOString(),
                  },
                });
                await this.syncProducer?.enqueueContractSynced(tx, latest, latest.services);
              }
            }
          }
        }

        if (payload.sagaId) {
          await tx.sagaStep.updateMany({
            where: { sagaId: payload.sagaId, stepName: 'FINALIZE_RENEWAL' },
            data: {
              status: renewalOutcome.canActivate ? 'SUCCEEDED' : 'FAILED',
              errorCode: renewalOutcome.canActivate ? null : 'UNPAID_PRIOR_INVOICES',
              completedAt: now,
            },
          });
          await tx.sagaInstance.updateMany({
            where: { id: payload.sagaId },
            data: {
              status: renewalOutcome.canActivate ? 'COMPLETED' : 'FAILED',
              currentStep: renewalOutcome.canActivate ? 'COMPLETED' : 'CANCELLED_UNPAID_PRIOR',
              completedAt: now,
            },
          });
        }
        return true;
      },
    });
    return { ok: true, duplicate: res.duplicate, ...renewalOutcome };
  }
}
