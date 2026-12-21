import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { randomUUID } from 'node:crypto';
import { ContractStatus, Prisma } from '@prisma/client-contract';
import {
  CommandPatterns,
  ContractEventPatterns,
  ContractSyncEventPatterns,
  deriveSagaCommandIdempotencyKey,
  hasActiveProjectionRoute,
  OutboxService,
  RequestJobService,
  ServiceHubErrorCode,
} from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import { ContractProjectionProducerService } from '../projections/contract-projection-producer.service';

export type Wave5SagaType =
  | 'SIGNING_ACTIVATION'
  | 'INVOICE_PROVISIONING'
  | 'CONTRACT_EXPIRY_VOID'
  | 'CONTRACT_RENEWAL_FINALIZATION'
  | 'PII_ERASURE';

export interface StartSagaInput {
  sagaType: Wave5SagaType;
  businessId: string;
  operationKey: string;
  idempotencyKey: string;
  currentStep: string;
  expectedState?: string | null;
  requestJobId?: string | null;
  initiatorCommandId?: string | null;
  correlationId?: string;
  deadlineAt?: Date;
  payload: Record<string, any>;
}

export interface EnqueueSagaStepInput {
  stepName: string;
  stepInstanceKey: string;
  commandType: string;
  targetService: string;
  aggregateType: string;
  aggregateId: string;
  providerId?: string | null;
  expiresAt?: Date | null;
  streamName?: string | null;
  payload: Record<string, any>;
}

const SAGA_LEASE_MS = 60_000;

@Injectable()
export class SagaOrchestratorService {
  private readonly logger = new Logger(SagaOrchestratorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxService: OutboxService,
    @Optional() private readonly requestJobService?: RequestJobService,
    @Optional() private readonly syncProducer?: ContractProjectionProducerService,
  ) {}

  private runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return typeof (this.prisma as any).$transaction === 'function'
      ? (this.prisma as any).$transaction(fn)
      : fn(this.prisma);
  }

  /**
   * Idempotent Saga creation/resumption keyed strictly by (sagaType, operationKey) (§5.1).
   * Never uses correlationId for deduplication.
   */
  async startOrResumeSaga(txOrNull: any, input: StartSagaInput) {
    const exec = async (tx: any) => {
      const existing = await tx.sagaInstance.findUnique({
        where: {
          sagaType_operationKey: {
            sagaType: input.sagaType,
            operationKey: input.operationKey,
          },
        },
        include: { steps: true },
      });
      if (existing) {
        return { saga: existing, created: false };
      }

      const deadlineAt = input.deadlineAt ?? new Date(Date.now() + 15 * 60_000);
      const created = await tx.sagaInstance.create({
        data: {
          sagaType: input.sagaType,
          businessId: input.businessId,
          operationKey: input.operationKey,
          idempotencyKey: input.idempotencyKey,
          requestJobId: input.requestJobId ?? null,
          initiatorCommandId: input.initiatorCommandId ?? null,
          status: 'RUNNING',
          currentStep: input.currentStep,
          expectedState: input.expectedState ?? null,
          correlationId: input.correlationId ?? randomUUID(),
          payload: input.payload as Prisma.InputJsonValue,
          deadlineAt,
        },
        include: { steps: true },
      });

      if (tx.contract?.updateMany) {
        await tx.contract
          .updateMany({
            where: { id: input.businessId },
            data: { activeSagaId: created.id, workflowSyncState: input.sagaType },
          })
          .catch(() => undefined);
      }

      return { saga: created, created: true };
    };

    return txOrNull ? exec(txOrNull) : this.runInTx(exec);
  }

  /**
   * Fenced lease acquisition on SagaInstance (claimGeneration + 1 + optimistic version check).
   */
  async acquireLease(sagaId: string): Promise<{ saga: any; claimGeneration: bigint } | null> {
    const current = await (this.prisma as any).sagaInstance.findUnique({
      where: { id: sagaId },
    });
    if (!current || ['COMPLETED', 'FAILED', 'MANUAL_INTERVENTION_REQUIRED'].includes(current.status)) {
      return null;
    }

    const now = new Date();
    if (current.leaseUntil && new Date(current.leaseUntil).getTime() > now.getTime()) {
      return null;
    }

    const nextLease = new Date(now.getTime() + SAGA_LEASE_MS);
    const updated = await (this.prisma as any).sagaInstance.updateMany({
      where: {
        id: sagaId,
        version: current.version,
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
      },
      data: {
        claimGeneration: { increment: 1 },
        version: { increment: 1 },
        leaseUntil: nextLease,
      },
    });
    if (updated.count !== 1) {
      return null;
    }

    const refreshed = await (this.prisma as any).sagaInstance.findUnique({
      where: { id: sagaId },
    });
    return refreshed ? { saga: refreshed, claimGeneration: BigInt(refreshed.claimGeneration) } : null;
  }

  /**
   * Enqueues one durable Saga step command atomically with SagaStep (D-13 stable commandId + idempotencyKey).
   * Retries of the same (sagaId, stepInstanceKey) reuse the exact same commandId & idempotencyKey.
   */
  async dispatchStepCommand(tx: any, saga: any, stepInput: EnqueueSagaStepInput) {
    const existingStep = await tx.sagaStep.findUnique({
      where: {
        sagaId_stepInstanceKey: {
          sagaId: saga.id,
          stepInstanceKey: stepInput.stepInstanceKey,
        },
      },
    });

    const commandId = existingStep?.commandId ?? randomUUID();
    const idempotencyKey =
      existingStep?.idempotencyKey ??
      deriveSagaCommandIdempotencyKey({
        sagaId: saga.id,
        targetService: stepInput.targetService,
        commandType: stepInput.commandType,
        stepInstanceKey: stepInput.stepInstanceKey,
      });

    const step = existingStep
      ? await tx.sagaStep.update({
          where: { id: existingStep.id },
          data: {
            status: 'SENT',
            attemptCount: { increment: 1 },
          },
        })
      : await tx.sagaStep.create({
          data: {
            sagaId: saga.id,
            stepName: stepInput.stepName,
            stepInstanceKey: stepInput.stepInstanceKey,
            commandId,
            idempotencyKey,
            status: 'SENT',
            attemptCount: 1,
          },
        });

    if (typeof (this.outboxService as any)?.enqueueCommand === 'function' && tx?.outboxMessage) {
      await this.outboxService.enqueueCommand(tx, {
        commandId,
        commandType: stepInput.commandType,
        targetService: stepInput.targetService,
        idempotencyKey,
        correlationId: saga.correlationId,
        causationId: saga.initiatorCommandId ?? saga.id,
        aggregateType: stepInput.aggregateType,
        aggregateId: stepInput.aggregateId,
        sagaId: saga.id,
        requestJobId: saga.requestJobId ?? null,
        replyCorrelationId: saga.id,
        expiresAt: stepInput.expiresAt ?? saga.deadlineAt ?? new Date(Date.now() + 15 * 60_000),
        streamName: stepInput.streamName ?? null,
        payload: stepInput.payload,
      });
    }

    return step;
  }

  /**
   * 1. Signing Activation Saga (§5.2 & §5.3):
   * Activates a PENDING_SIGNATURE contract ONLY when:
   * - Active ContractFile exists with matching documentRevision & hashContract
   * - Both PROVIDER and CUSTOMER have VERIFIED signatures on that exact file/revision/hash
   * - Contract revision matches expectedRevision (when supplied)
   */
  async executeSigningActivationSaga(input: {
    contractId: string;
    contractFileId?: string;
    expectedRevision?: number;
    documentRevision?: number;
    hashContract?: string;
    requestJobId?: string | null;
    correlationId?: string;
  }): Promise<{
    activated: boolean;
    status: string;
    reason?: string;
    sagaId?: string;
  }> {
    return this.runInTx(async (tx) => {
      const contract = await tx.contract.findUnique({
        where: { id: input.contractId },
        include: {
          services: { select: { servicePriceId: true, quantity: true } },
          files: { orderBy: { id: 'desc' }, take: 1 },
        },
      });
      if (!contract) {
        return { activated: false, status: 'NOT_FOUND', reason: 'CONTRACT_NOT_FOUND' };
      }

      if (contract.status !== ContractStatus.PENDING_SIGNATURE) {
        return {
          activated: false,
          status: contract.status,
          reason: 'CONTRACT_NOT_PENDING_SIGNATURE',
        };
      }

      if (
        input.expectedRevision !== undefined &&
        Number(contract.revision) !== Number(input.expectedRevision)
      ) {
        return {
          activated: false,
          status: contract.status,
          reason: 'REVISION_CONFLICT',
        };
      }

      const activeFile = input.contractFileId
        ? await tx.contractFile.findFirst({ where: { id: input.contractFileId, contractId: contract.id } })
        : contract.files?.[0];

      if (!activeFile || !activeFile.hashContract) {
        return { activated: false, status: contract.status, reason: 'ACTIVE_FILE_MISSING' };
      }

      const activeFileRevision = Number(activeFile.revision ?? 1);
      if (
        input.documentRevision !== undefined &&
        Number(input.documentRevision) !== activeFileRevision
      ) {
        return {
          activated: false,
          status: contract.status,
          reason: 'STALE_DOCUMENT_REVISION',
        };
      }

      if (input.hashContract && input.hashContract !== activeFile.hashContract) {
        return {
          activated: false,
          status: contract.status,
          reason: 'DOCUMENT_HASH_MISMATCH',
        };
      }

      const verifiedSignatures = await tx.contractFileSignatureProjection.findMany({
        where: {
          contractFileId: activeFile.id,
          documentRevision: activeFileRevision,
          hashContract: activeFile.hashContract,
          verificationStatus: 'VERIFIED',
          isDeleted: false,
        },
        select: { signerRole: true, signerIdentityId: true, keyFingerprint: true },
      });

      const hasProviderSig = verifiedSignatures.some((s: any) => s.signerRole === 'PROVIDER');
      const hasCustomerSig = verifiedSignatures.some(
        (s: any) => s.signerRole === 'CUSTOMER' && s.signerIdentityId === contract.customerId,
      );

      if (!hasProviderSig || !hasCustomerSig) {
        return {
          activated: false,
          status: contract.status,
          reason: 'AWAITING_BOTH_VERIFIED_SIGNATURES',
        };
      }

      const operationKey = `contract:${contract.id}:file:${activeFile.id}:rev:${activeFileRevision}:signing`;
      const { saga } = await this.startOrResumeSaga(tx, {
        sagaType: 'SIGNING_ACTIVATION',
        businessId: contract.id,
        operationKey,
        idempotencyKey: deriveSagaCommandIdempotencyKey({
          sagaId: contract.id,
          targetService: 'contract-service',
          commandType: 'SigningActivation',
          stepInstanceKey: `file:${activeFile.id}:rev:${activeFileRevision}`,
        }),
        currentStep: 'ACTIVATE_CONTRACT',
        expectedState: ContractStatus.PENDING_SIGNATURE,
        requestJobId: input.requestJobId ?? null,
        correlationId: input.correlationId,
        payload: {
          contractId: contract.id,
          contractFileId: activeFile.id,
          documentRevision: activeFileRevision,
          hashContract: activeFile.hashContract,
        },
      });

      if (saga.status === 'COMPLETED') {
        return { activated: true, status: contract.status, sagaId: saga.id };
      }

      const now = new Date();
      const todayVn = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(now);
      // Contracts with attached paid/recurring services require prepayment/deposit first -> PENDING_PAYMENT;
      // only zero-service contracts activate directly to WAIT | ACTIVE upon verified dual signatures.
      const requiresPayment = Boolean((contract.services?.length ?? 0) > 0);
      const nextStatus = requiresPayment
        ? ContractStatus.PENDING_PAYMENT
        : contract.startDate.toISOString().slice(0, 10) > todayVn
          ? ContractStatus.WAIT
          : ContractStatus.ACTIVE;

      const updatedCount = await tx.contract.updateMany({
        where: {
          id: contract.id,
          status: ContractStatus.PENDING_SIGNATURE,
          revision: contract.revision,
        },
        data: {
          status: nextStatus,
          signedAt: contract.signedAt ?? now,
          updatedAt: now,
          revision: { increment: 1 },
          activeSagaId: null,
          workflowSyncState: 'NONE',
        },
      });

      if (updatedCount.count !== 1) {
        return { activated: false, status: contract.status, reason: 'OPTIMISTIC_LOCK_CONFLICT', sagaId: saga.id };
      }

      const nextRev = Number(contract.revision) + 1;

      if (tx.contractRevision?.upsert) {
        await tx.contractRevision.upsert({
          where: {
            contractId_revisionNumber: {
              contractId: contract.id,
              revisionNumber: nextRev,
            },
          },
          create: {
            contractId: contract.id,
            revisionNumber: nextRev,
            renderedPdfHash: activeFile.hashContract,
            signedPdfUrl: activeFile.pdfUrl,
            termsSnapshot: (contract.termsParameters ?? {}) as Prisma.InputJsonValue,
            triggersSnapshot: {},
            signedAt: now,
            createdAt: now,
          },
          update: {
            renderedPdfHash: activeFile.hashContract,
            signedAt: now,
          },
        });
      }

      // Emit activated contract.signed.v1 (Wave 5 consumer-first unlock)
      if (tx.outboxMessage) {
        await this.outboxService.enqueueEvent(tx, {
          eventType: ContractEventPatterns.SIGNED,
          aggregateType: 'Contract',
          aggregateId: contract.id,
          aggregateRevision: nextRev,
          correlationId: saga.correlationId,
          providerId: contract.providerId,
          sagaId: saga.id,
          payload: {
            contractId: contract.id,
            contractNumber: contract.contractNumber,
            contractFileId: activeFile.id,
            documentRevision: activeFileRevision,
            hashContract: activeFile.hashContract,
            providerId: contract.providerId,
            customerId: contract.customerId,
            status: nextStatus,
            signedAt: now.toISOString(),
          },
        });
      }

      if (nextStatus === ContractStatus.ACTIVE && tx.outboxMessage) {
        await this.outboxService.publishLocal(tx, {
          eventType: ContractEventPatterns.ACTIVATED,
          aggregateType: 'Contract',
          aggregateId: contract.id,
          aggregateRevision: nextRev,
          orderingKey: contract.id,
          sagaId: saga.id,
          payload: {
            contractId: contract.id,
            contractNumber: contract.contractNumber,
            providerId: contract.providerId,
            customerId: contract.customerId,
            roomId: contract.roomId,
            status: ContractStatus.ACTIVE,
            activatedAt: now.toISOString(),
          },
        });
      } else if (this.syncProducer && tx.contract?.findUnique) {
        const latest = await tx.contract.findUnique({
          where: { id: contract.id },
          include: { services: { select: { servicePriceId: true, quantity: true } } },
        });
        if (latest) {
          await this.syncProducer.enqueueContractSynced(tx, latest, latest.services);
        }
      }

      await tx.sagaInstance.update({
        where: { id: saga.id },
        data: {
          status: 'COMPLETED',
          currentStep: 'COMPLETED',
          completedAt: now,
          version: { increment: 1 },
        },
      });

      if (saga.requestJobId && this.requestJobService) {
        await this.requestJobService.updateJobStatus(tx, {
          jobId: saga.requestJobId,
          status: 'COMPLETED',
          sagaId: saga.id,
          resultReference: contract.id,
        });
      }

      return { activated: true, status: nextStatus, sagaId: saga.id };
    });
  }

  /**
   * 2. Invoice Provisioning Saga (§5.3):
   * Dispatches IssueDepositInvoice / IssuePrepaymentInvoice durably via Outbox Command.
   */
  async startInvoiceProvisioningSaga(input: {
    contractId: string;
    providerId: string;
    customerId: string;
    commandType:
      | typeof CommandPatterns.ISSUE_DEPOSIT_INVOICE
      | typeof CommandPatterns.ISSUE_PREPAYMENT_INVOICE;
    amount: number;
    requiredPaymentCount?: number;
    billingPeriodId?: string | null;
    items?: Array<{ servicePriceId?: string; quantity: number; unit: string; unitPrice: number }>;
    requestJobId?: string | null;
    idempotencyKey: string;
  }) {
    return this.runInTx(async (tx) => {
      const { saga } = await this.startOrResumeSaga(tx, {
        sagaType: 'INVOICE_PROVISIONING',
        businessId: input.contractId,
        operationKey: `contract:${input.contractId}:invoice:${input.commandType}`,
        idempotencyKey: input.idempotencyKey,
        currentStep: 'ISSUE_INVOICE',
        requestJobId: input.requestJobId ?? null,
        payload: {
          contractId: input.contractId,
          commandType: input.commandType,
          amount: input.amount,
        },
      });

      if (saga.status === 'COMPLETED') {
        return { saga, dispatched: false };
      }

      const step = await this.dispatchStepCommand(tx, saga, {
        stepName: 'ISSUE_INVOICE',
        stepInstanceKey: `${input.commandType}:${input.contractId}`,
        commandType: input.commandType,
        targetService: 'billing-service',
        aggregateType: 'Invoice',
        aggregateId: input.contractId,
        providerId: input.providerId,
        streamName: 'BILLING_INVOICE_COMMANDS',
        payload: {
          contractId: input.contractId,
          providerId: input.providerId,
          customerId: input.customerId,
          amount: input.amount,
          requiredPaymentCount: input.requiredPaymentCount ?? 1,
          billingPeriodId: input.billingPeriodId ?? null,
          items: input.items ?? [],
        },
      });

      return { saga, step, dispatched: true };
    });
  }

  /**
   * Closes the asynchronous loop for Invoice Provisioning Saga once Billing confirms INVOICE_ISSUED.
   */
  async resolveInvoiceProvisioningReply(input: {
    sagaId: string;
    invoiceId?: string | null;
  }): Promise<{ sagaStatus: string }> {
    return this.runInTx(async (tx) => {
      const saga = await tx.sagaInstance?.findUnique?.({ where: { id: input.sagaId } });
      if (!saga) {
        return { sagaStatus: 'NOT_FOUND' };
      }
      if (saga.status === 'COMPLETED') {
        return { sagaStatus: 'COMPLETED' };
      }
      const now = new Date();
      await tx.sagaStep.updateMany({
        where: { sagaId: saga.id, stepName: 'ISSUE_INVOICE' },
        data: {
          status: 'SUCCEEDED',
          resultReference: input.invoiceId ?? null,
          completedAt: now,
        },
      });
      await tx.sagaInstance.update({
        where: { id: saga.id },
        data: {
          status: 'COMPLETED',
          currentStep: 'COMPLETED',
          completedAt: now,
          version: { increment: 1 },
        },
      });
      if (tx.contract?.updateMany) {
        await tx.contract
          .updateMany({
            where: { id: saga.businessId, activeSagaId: saga.id },
            data: { activeSagaId: null, workflowSyncState: 'NONE' },
          })
          .catch(() => undefined);
      }
      if (saga.requestJobId && this.requestJobService) {
        await this.requestJobService.updateJobStatus(tx, {
          jobId: saga.requestJobId,
          status: 'COMPLETED',
          sagaId: saga.id,
          resultReference: input.invoiceId ?? saga.businessId,
        });
      }
      return { sagaStatus: 'COMPLETED' };
    });
  }

  /**
   * 3. Contract Expiry Void Saga (§4.1 & §5.3):
   * Requests Billing Service to soft-void unpaid prepayment invoices (never hard-delete),
   * and transitions contract to CANCELLED only after confirmed voided.
   */
  async startContractExpiryVoidSaga(input: {
    contractId: string;
    providerId: string;
    deadlineAt: string;
    reason?: string;
    requestJobId?: string | null;
  }) {
    return this.runInTx(async (tx) => {
      const contract = await tx.contract.findUnique({
        where: { id: input.contractId },
        select: { id: true, status: true, revision: true, providerId: true },
      });
      if (!contract) {
        return { started: false, reason: 'CONTRACT_NOT_FOUND' };
      }

      const { saga } = await this.startOrResumeSaga(tx, {
        sagaType: 'CONTRACT_EXPIRY_VOID',
        businessId: contract.id,
        operationKey: `contract:${contract.id}:expiry-void`,
        idempotencyKey: deriveSagaCommandIdempotencyKey({
          sagaId: contract.id,
          targetService: 'billing-service',
          commandType: CommandPatterns.VOID_UNPAID_PREPAYMENT_INVOICES,
          stepInstanceKey: 'void-prepayment',
        }),
        currentStep: 'VOID_PREPAYMENT_INVOICES',
        expectedState: ContractStatus.PENDING_PAYMENT,
        requestJobId: input.requestJobId ?? null,
        payload: {
          contractId: contract.id,
          deadlineAt: input.deadlineAt,
          expectedContractRevision: contract.revision,
          reason: input.reason ?? 'Hết hạn thanh toán trả trước.',
        },
      });

      if (['COMPLETED', 'MANUAL_INTERVENTION_REQUIRED'].includes(saga.status)) {
        return { started: false, saga };
      }

      const step = await this.dispatchStepCommand(tx, saga, {
        stepName: 'VOID_PREPAYMENT_INVOICES',
        stepInstanceKey: 'void-prepayment',
        commandType: CommandPatterns.VOID_UNPAID_PREPAYMENT_INVOICES,
        targetService: 'billing-service',
        aggregateType: 'Contract',
        aggregateId: contract.id,
        providerId: contract.providerId,
        streamName: 'BILLING_INVOICE_COMMANDS',
        payload: {
          contractId: contract.id,
          deadlineAt: input.deadlineAt,
          reason: input.reason ?? 'Hết hạn thanh toán trả trước.',
        },
      });

      return { started: true, saga, step };
    });
  }

  async resolveContractExpiryVoidReply(input: {
    sagaId: string;
    outcome: 'PREPAYMENT_VOIDED' | 'PREPAYMENT_ALREADY_PAID' | 'UNKNOWN_PSP_STATE';
    reason?: string;
  }): Promise<{ sagaStatus: string; contractStatus?: string }> {
    return this.runInTx(async (tx) => {
      const saga = await tx.sagaInstance.findUnique({ where: { id: input.sagaId } });
      if (!saga) {
        return { sagaStatus: 'NOT_FOUND' };
      }
      if (saga.status === 'COMPLETED') {
        return { sagaStatus: 'COMPLETED' };
      }

      const now = new Date();
      if (input.outcome === 'PREPAYMENT_VOIDED') {
        const updated = await tx.contract.updateMany({
          where: { id: saga.businessId, status: ContractStatus.PENDING_PAYMENT },
          data: {
            status: ContractStatus.CANCELLED,
            updatedAt: now,
            revision: { increment: 1 },
            activeSagaId: null,
            workflowSyncState: 'NONE',
          },
        });

        await tx.sagaStep.updateMany({
          where: { sagaId: saga.id, stepName: 'VOID_PREPAYMENT_INVOICES' },
          data: { status: 'SUCCEEDED', completedAt: now },
        });
        await tx.sagaInstance.update({
          where: { id: saga.id },
          data: { status: 'COMPLETED', currentStep: 'COMPLETED', completedAt: now, version: { increment: 1 } },
        });

        if (updated.count > 0 && tx.contract?.findUnique) {
          const cancelledContract = await tx.contract.findUnique({
            where: { id: saga.businessId },
            include: { services: { select: { servicePriceId: true, quantity: true } } },
          });
          if (cancelledContract && tx.outboxMessage) {
            await this.outboxService.publishLocal(tx, {
              eventType: ContractEventPatterns.CANCELLED,
              aggregateType: 'Contract',
              aggregateId: cancelledContract.id,
              aggregateRevision: cancelledContract.revision,
              orderingKey: cancelledContract.id,
              sagaId: saga.id,
              payload: {
                contractId: cancelledContract.id,
                contractNumber: cancelledContract.contractNumber,
                providerId: cancelledContract.providerId,
                customerId: cancelledContract.customerId,
                reason: input.reason ?? 'Hết hạn thanh toán trả trước.',
                cancelledAt: now.toISOString(),
              },
            });
            await this.syncProducer?.enqueueContractSynced(tx, cancelledContract, cancelledContract.services);
          }
        }

        if (saga.requestJobId && this.requestJobService) {
          await this.requestJobService.updateJobStatus(tx, {
            jobId: saga.requestJobId,
            status: 'COMPLETED',
            sagaId: saga.id,
            resultReference: saga.businessId,
          });
        }
        return { sagaStatus: 'COMPLETED', contractStatus: ContractStatus.CANCELLED };
      }

      const terminalStatus =
        input.outcome === 'UNKNOWN_PSP_STATE' ? 'MANUAL_INTERVENTION_REQUIRED' : 'FAILED';
      await tx.sagaStep.updateMany({
        where: { sagaId: saga.id, stepName: 'VOID_PREPAYMENT_INVOICES' },
        data: {
          status: input.outcome === 'UNKNOWN_PSP_STATE' ? 'UNKNOWN' : 'FAILED',
          errorCode: input.outcome,
          completedAt: now,
        },
      });
      await tx.sagaInstance.update({
        where: { id: saga.id },
        data: {
          status: terminalStatus,
          failureCode: input.outcome,
          failureReason: input.reason ?? input.outcome,
          completedAt: terminalStatus === 'FAILED' ? now : null,
          version: { increment: 1 },
        },
      });
      await tx.contract.updateMany({
        where: { id: saga.businessId },
        data: { workflowSyncState: terminalStatus },
      });

      if (saga.requestJobId && this.requestJobService) {
        await this.requestJobService.updateJobStatus(tx, {
          jobId: saga.requestJobId,
          status: terminalStatus === 'FAILED' ? 'FAILED_FINAL' : 'UNKNOWN',
          sagaId: saga.id,
          lastErrorCode: ServiceHubErrorCode.CONFLICT,
        });
      }

      return { sagaStatus: terminalStatus };
    });
  }

  /**
   * 4. Contract Renewal Finalization Saga (§5.3):
   */
  async startContractRenewalFinalizationSaga(input: {
    contractId: string;
    renewalRequestId: string;
    providerId: string;
    previousContractId?: string;
    requestJobId?: string | null;
  }) {
    return this.runInTx(async (tx) => {
      const { saga } = await this.startOrResumeSaga(tx, {
        sagaType: 'CONTRACT_RENEWAL_FINALIZATION',
        businessId: input.contractId,
        operationKey: `contract:${input.contractId}:renewal:${input.renewalRequestId}`,
        idempotencyKey: deriveSagaCommandIdempotencyKey({
          sagaId: input.contractId,
          targetService: 'contract-service',
          commandType: CommandPatterns.FINALIZE_CONTRACT_RENEWAL,
          stepInstanceKey: `renewal:${input.renewalRequestId}`,
        }),
        currentStep: 'FINALIZE_RENEWAL',
        requestJobId: input.requestJobId ?? null,
        payload: {
          contractId: input.contractId,
          renewalRequestId: input.renewalRequestId,
          providerId: input.providerId,
          previousContractId: input.previousContractId ?? null,
        },
      });

      if (saga.status === 'COMPLETED') {
        return { saga, dispatched: false };
      }

      const step = await this.dispatchStepCommand(tx, saga, {
        stepName: 'FINALIZE_RENEWAL',
        stepInstanceKey: `renewal:${input.renewalRequestId}`,
        commandType: CommandPatterns.FINALIZE_CONTRACT_RENEWAL,
        targetService: 'contract-service',
        aggregateType: 'Contract',
        aggregateId: input.contractId,
        providerId: input.providerId,
        streamName: 'CONTRACT_RENEWAL_COMMANDS',
        payload: {
          sagaId: saga.id,
          contractId: input.contractId,
          renewalRequestId: input.renewalRequestId,
          providerId: input.providerId,
          previousContractId: input.previousContractId ?? null,
        },
      });

      return { saga, step, dispatched: true };
    });
  }

  /**
   * Periodic Saga Watchdog: detects overdue STARTED/RUNNING sagas past deadlineAt (§5.1).
   */
  @Cron('0 */5 * * * *', { name: 'wave5-saga-watchdog' })
  async runSagaWatchdog(): Promise<number> {
    if (!(this.prisma as any).sagaInstance?.findMany) {
      return 0;
    }
    const now = new Date();
    const expiredSagas = await (this.prisma as any).sagaInstance.findMany({
      where: {
        status: { in: ['STARTED', 'RUNNING', 'COMPENSATING'] },
        deadlineAt: { lte: now },
      },
      take: 50,
      select: { id: true, status: true, version: true, requestJobId: true },
    });
    if (!expiredSagas?.length) return 0;

    let escalated = 0;
    for (const s of expiredSagas) {
      const res = await (this.prisma as any).sagaInstance.updateMany({
        where: { id: s.id, version: s.version, status: s.status },
        data: {
          status: 'MANUAL_INTERVENTION_REQUIRED',
          failureCode: 'SAGA_DEADLINE_EXCEEDED',
          failureReason: 'Saga exceeded execution deadline and requires reconciliation.',
          version: { increment: 1 },
        },
      });
      if (res.count === 1) {
        escalated++;
        if (s.requestJobId && this.requestJobService) {
          await this.requestJobService
            .updateJobStatus(this.prisma, {
              jobId: s.requestJobId,
              status: 'UNKNOWN',
              sagaId: s.id,
              lastErrorCode: ServiceHubErrorCode.DEADLINE_EXCEEDED,
            })
            .catch(() => undefined);
        }
      }
    }
    if (escalated > 0) {
      this.logger.warn(`[SagaWatchdog] Escalated ${escalated} overdue saga(s) to MANUAL_INTERVENTION_REQUIRED.`);
    }
    return escalated;
  }
}
