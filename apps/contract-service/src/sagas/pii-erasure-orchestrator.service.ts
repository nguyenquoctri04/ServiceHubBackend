import { ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client-contract';
import {
  canonicalJson,
  CommandPatterns,
  ComplianceEventPatterns,
  deriveSagaCommandIdempotencyKey,
  DomainIdempotencyService,
  OutboxService,
  RequestJobService,
} from '@app/common';
import { RpcException } from '@nestjs/microservices';
import { PrismaService } from '../prisma/prisma.service';
import { SagaOrchestratorService } from './saga-orchestrator.service';

export interface RequestPiiErasureInput {
  identityId: string;
  contractId: string;
  requestedBy: string;
  legalBasis?: string;
  targetServices?: string[];
  requestJobId?: string | null;
}

// Authoritative PII & contract/saga states live in identity-service & contract-service;
// catalog/billing/notification reconcile display tombstones via identity.pii_erased.v1 projection fan-out.
const DEFAULT_ERASURE_SERVICES = [
  'identity-service',
  'contract-service',
];

@Injectable()
export class PiiErasureOrchestratorService {
  private readonly logger = new Logger(PiiErasureOrchestratorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxService: OutboxService,
    private readonly sagaOrchestrator: SagaOrchestratorService,
    @Optional() private readonly requestJobService?: RequestJobService,
    @Optional() private readonly domainIdempotency?: DomainIdempotencyService,
  ) {}

  private runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return typeof (this.prisma as any).$transaction === 'function'
      ? (this.prisma as any).$transaction(fn)
      : fn(this.prisma);
  }

  /**
   * Legal Priority Invariant (§4.4 / Chaos #16):
   * Creating an ACTIVE LegalHold MUST immediately revoke any un-executed AUTHORIZED/REQUESTED
   * PiiPurgeRequest covering the same contractId or identityId.
   */
  async createLegalHoldAndRevokePurges(
    tx: any,
    input: {
      contractId: string;
      violationCaseId?: string | null;
      identityId?: string | null;
      reason: string;
      issuedBy: string;
    },
  ) {
    const now = new Date();
    const hold = await tx.legalHold.create({
      data: {
        contractId: input.contractId,
        violationCaseId: input.violationCaseId ?? null,
        identityId: input.identityId ?? null,
        reason: input.reason,
        issuedBy: input.issuedBy,
        status: 'ACTIVE',
        createdAt: now,
      },
    });

    const scopeClauses: any[] = [{ contractId: input.contractId }];
    if (input.identityId) {
      scopeClauses.push({ identityId: input.identityId });
    }

    let revokedCount = 0;
    if (tx.piiPurgeRequest?.updateMany) {
      const revoked = await tx.piiPurgeRequest.updateMany({
        where: {
          OR: scopeClauses,
          status: { in: ['REQUESTED', 'SAFETY_CHECK', 'AUTHORIZED'] },
        },
        data: {
          status: 'REVOKED',
          revokedAt: now,
          revokeReason: `Revoked by LegalHold ${hold.id}: ${input.reason}`,
          updatedAt: now,
        },
      });
      revokedCount = revoked.count;
    }

    return { hold, revokedPurgeCount: revokedCount };
  }

  /**
   * Single PII Erasure Workflow Owner (D-05 Option A — contract-service).
   * REQUESTED -> SAFETY_CHECK -> BLOCKED (active LegalHold/dispute) | AUTHORIZED -> ExecutePiiErasure.
   */
  async requestPiiErasure(input: RequestPiiErasureInput) {
    const targetServices = input.targetServices?.length
      ? [...new Set(input.targetServices)]
      : [...DEFAULT_ERASURE_SERVICES];

    return this.runInTx(async (tx) => {
      const now = new Date();
      if (tx.piiPurgeRequest?.findFirst) {
        const existing = await tx.piiPurgeRequest.findFirst({
          where: {
            contractId: input.contractId,
            identityId: input.identityId,
            status: { in: ['REQUESTED', 'SAFETY_CHECK', 'AUTHORIZED', 'ERASURE_IN_PROGRESS', 'COMPLETED'] },
          },
          orderBy: { createdAt: 'desc' },
        });
        if (existing) {
          return {
            request: existing,
            authorized: ['AUTHORIZED', 'ERASURE_IN_PROGRESS', 'COMPLETED'].includes(existing.status),
            sagaId: existing.sagaId ?? null,
            duplicate: true,
          };
        }
      }

      const contract = await tx.contract.findUnique({
        where: { id: input.contractId },
        select: { id: true, contractNumber: true, customerId: true, providerId: true, status: true },
      });

      const safety = await this.evaluateSafetyInTx(tx, {
        contractId: input.contractId,
        identityId: input.identityId,
      });

      const initialStatus = safety.safeToPurge ? 'AUTHORIZED' : 'BLOCKED';
      const expiresAt = safety.safeToPurge ? new Date(now.getTime() + 24 * 60 * 60 * 1000) : null;
      const serviceStatuses: Record<string, string> = {};
      for (const svc of targetServices) {
        serviceStatuses[svc] = safety.safeToPurge ? 'ERASURE_PENDING' : 'BLOCKED';
      }

      const purgeReq = await tx.piiPurgeRequest.create({
        data: {
          identityId: input.identityId,
          contractId: input.contractId,
          requestedBy: input.requestedBy,
          status: initialStatus,
          authorizationVersion: 1,
          expiresAt,
          scope: 'ND13_FULL_ERASURE',
          targetServices,
          serviceStatusesJson: serviceStatuses as Prisma.InputJsonValue,
          legalBasis: input.legalBasis || 'ND13/2023/ND-CP',
          requestJobId: input.requestJobId ?? null,
        },
      });

      if (!safety.safeToPurge) {
        if (tx.outboxMessage) {
          await this.outboxService.publishLocal(tx, {
            eventType: ComplianceEventPatterns.PII_PURGE_BLOCKED,
            aggregateType: 'Contract',
            aggregateId: input.contractId,
            aggregateRevision: 1,
            orderingKey: input.contractId,
            payload: {
              requestId: purgeReq.id,
              contractId: input.contractId,
              identityId: input.identityId,
              reason: safety.reason,
              blockedAt: now.toISOString(),
            },
          });
        }

        if (input.requestJobId && this.requestJobService) {
          await this.requestJobService.updateJobStatus(tx, {
            jobId: input.requestJobId,
            status: 'FAILED_FINAL',
            lastErrorCode: 'PII_PURGE_BLOCKED',
          });
        }
        return { request: purgeReq, authorized: false, reason: safety.reason };
      }

      const { saga } = await this.sagaOrchestrator.startOrResumeSaga(tx, {
        sagaType: 'PII_ERASURE',
        businessId: purgeReq.id,
        operationKey: `pii-purge:${purgeReq.id}`,
        idempotencyKey: deriveSagaCommandIdempotencyKey({
          sagaId: purgeReq.id,
          targetService: 'identity-service',
          commandType: CommandPatterns.EXECUTE_PII_ERASURE,
          stepInstanceKey: `v${purgeReq.authorizationVersion}`,
        }),
        currentStep: 'EXECUTE_IDENTITY_ERASURE',
        requestJobId: input.requestJobId ?? null,
        payload: {
          requestId: purgeReq.id,
          contractId: input.contractId,
          identityId: input.identityId,
          authorizationVersion: purgeReq.authorizationVersion,
          targetServices,
        },
      });

      await tx.piiPurgeRequest.update({
        where: { id: purgeReq.id },
        data: { sagaId: saga.id },
      });

      await this.sagaOrchestrator.dispatchStepCommand(tx, saga, {
        stepName: 'EXECUTE_IDENTITY_ERASURE',
        stepInstanceKey: `v${purgeReq.authorizationVersion}`,
        commandType: CommandPatterns.EXECUTE_PII_ERASURE,
        targetService: 'identity-service',
        aggregateType: 'Identity',
        aggregateId: input.identityId,
        providerId: contract?.providerId ?? null,
        expiresAt: expiresAt!,
        streamName: 'IDENTITY_PII_ERASURE',
        payload: {
          requestId: purgeReq.id,
          contractId: input.contractId,
          contractNumber: contract?.contractNumber ?? null,
          identityId: input.identityId,
          customerId: input.identityId,
          authorizationVersion: purgeReq.authorizationVersion,
          legalBasis: purgeReq.legalBasis,
        },
      });

      return { request: { ...purgeReq, sagaId: saga.id }, authorized: true, sagaId: saga.id };
    });
  }

  /**
   * Fail-closed RPC handler for `triggers.compliance.checkPiiSafety` (§4.4).
   */
  async checkPiiSafety(params: {
    contractId: string;
    customerId?: string;
    identityId?: string;
    authorizationVersion?: number;
  }): Promise<{ safeToPurge: boolean; reason?: string; customerId?: string }> {
    const targetIdentityId = params.identityId || params.customerId;
    const safety = await this.evaluateSafetyInTx(this.prisma, {
      contractId: params.contractId,
      identityId: targetIdentityId,
    });
    if (!safety.safeToPurge) {
      return safety;
    }

    if (params.authorizationVersion !== undefined && (this.prisma as any).piiPurgeRequest?.findFirst) {
      const authReq = await (this.prisma as any).piiPurgeRequest.findFirst({
        where: {
          contractId: params.contractId,
          ...(targetIdentityId ? { identityId: targetIdentityId } : {}),
          authorizationVersion: params.authorizationVersion,
        },
        orderBy: { createdAt: 'desc' },
      });

      if (!authReq) {
        return { safeToPurge: false, reason: 'PURGE_AUTHORIZATION_NOT_FOUND', customerId: safety.customerId };
      }
      if (authReq.status === 'REVOKED' || authReq.revokedAt) {
        return {
          safeToPurge: false,
          reason: authReq.revokeReason || 'PURGE_AUTHORIZATION_REVOKED',
          customerId: safety.customerId,
        };
      }
      if (!['AUTHORIZED', 'ERASURE_IN_PROGRESS'].includes(authReq.status)) {
        return {
          safeToPurge: false,
          reason: `INVALID_PURGE_STATUS:${authReq.status}`,
          customerId: safety.customerId,
        };
      }
      if (authReq.expiresAt && new Date(authReq.expiresAt).getTime() <= Date.now()) {
        return { safeToPurge: false, reason: 'PURGE_AUTHORIZATION_EXPIRED', customerId: safety.customerId };
      }
    }

    return safety;
  }

  /**
   * Tracks local erasure completion across participating services;
   * NEVER marks COMPLETED if any target service reported failure (stays PARTIAL_FAILED).
   */
  async recordErasureTargetOutcome(input: {
    requestId: string;
    serviceName: string;
    success: boolean;
    errorMessage?: string;
  }) {
    return this.runInTx(async (tx) => {
      const req = await tx.piiPurgeRequest.findUnique({ where: { id: input.requestId } });
      if (!req) return null;

      const currentStatuses: Record<string, string> =
        req.serviceStatusesJson && typeof req.serviceStatusesJson === 'object'
          ? { ...(req.serviceStatusesJson as Record<string, string>) }
          : {};
      currentStatuses[input.serviceName] = input.success
        ? 'ERASURE_COMPLETED'
        : 'ERASURE_FAILED_RETRYABLE';

      const targetList = req.targetServices?.length
        ? req.targetServices
        : Object.keys(currentStatuses);
      const values = targetList.map((svc: string) => currentStatuses[svc] || 'ERASURE_PENDING');
      const allCompleted = values.length > 0 && values.every((s: string) => s === 'ERASURE_COMPLETED');
      const anyFailed = values.some(
        (s: string) => s === 'ERASURE_FAILED_RETRYABLE' || s === 'ERASURE_FAILED_FINAL',
      );

      const nextStatus = allCompleted
        ? 'COMPLETED'
        : anyFailed
          ? 'PARTIAL_FAILED'
          : 'ERASURE_IN_PROGRESS';

      const updated = await tx.piiPurgeRequest.update({
        where: { id: req.id },
        data: {
          status: nextStatus,
          serviceStatusesJson: currentStatuses as Prisma.InputJsonValue,
        },
      });

      if (allCompleted && req.sagaId) {
        await tx.sagaInstance.updateMany({
          where: { id: req.sagaId },
          data: { status: 'COMPLETED', currentStep: 'COMPLETED', completedAt: new Date() },
        });
        if (req.requestJobId && this.requestJobService) {
          await this.requestJobService.updateJobStatus(tx, {
            jobId: req.requestJobId,
            status: 'COMPLETED',
            sagaId: req.sagaId,
            resultReference: req.identityId,
          });
        }
      }

      return updated;
    });
  }

  /**
   * Closes active PII_ERASURE Sagas when identity-service emits `identity.pii_erased.v1`
   * after atomic PII redaction and local projection tombstone updates succeed.
   */
  async confirmIdentityPiiErased(identityId: string): Promise<number> {
    if (!identityId || !(this.prisma as any)?.piiPurgeRequest?.findMany) {
      return 0;
    }
    const activeReqs = await (this.prisma as any).piiPurgeRequest.findMany({
      where: {
        identityId,
        status: { in: ['AUTHORIZED', 'ERASURE_IN_PROGRESS'] },
      },
      select: { id: true, sagaId: true },
    });
    let confirmed = 0;
    for (const req of activeReqs) {
      if (req.sagaId && (this.prisma as any)?.sagaStep?.updateMany) {
        await (this.prisma as any).sagaStep
          .updateMany({
            where: { sagaId: req.sagaId, stepName: 'EXECUTE_IDENTITY_ERASURE' },
            data: { status: 'SUCCEEDED', completedAt: new Date() },
          })
          .catch(() => undefined);
      }
      await this.recordErasureTargetOutcome({
        requestId: req.id,
        serviceName: 'identity-service',
        success: true,
      });
      await this.recordErasureTargetOutcome({
        requestId: req.id,
        serviceName: 'contract-service',
        success: true,
      });
      confirmed += 1;
    }
    return confirmed;
  }

  /**
   * ADR-002 Option A + D-01 + D-10 + D-13 + A4:
   * Admits an async PII Erasure operation in ONE local TX (`IdempotencyRecord(COMPLETED, 202)` +
   * `RequestJob(ACCEPTED)` + `OutboxMessage(COMMAND: EXECUTE_PII_ERASURE)` + `PiiPurgeRequest` + `SagaInstance`).
   * Never probes RabbitMQ before committing.
   */
  async admitPiiErasureJob(input: {
    contractId: string;
    requestedBy: string;
    legalBasis?: string;
    idempotencyKey: string;
  }): Promise<{
    jobId: string;
    location: string;
    status: 'ACCEPTED';
    sagaId: string;
    requestId: string;
  }> {
    if (!this.requestJobService || !this.domainIdempotency) {
      throw new RpcException(
        new ConflictException('Async RequestJob infrastructure is not available in this context.'),
      );
    }

    const requestHash = createHash('sha256')
      .update(
        canonicalJson({
          contractId: input.contractId,
          legalBasis: input.legalBasis || 'ND13/2023/ND-CP',
        }),
      )
      .digest('hex');

    const { body } = await this.domainIdempotency.executeShortAtomicTx({
      prisma: this.prisma as any,
      scope: 'contract.admin.pii-erasure.v1',
      actorId: input.requestedBy,
      key: input.idempotencyKey,
      requestHash,
      ttlSeconds: 90 * 24 * 60 * 60,
      handler: async (tx: any) => {
        const now = new Date();
        const contract = await tx.contract.findUnique({
          where: { id: input.contractId },
          select: { id: true, contractNumber: true, customerId: true, providerId: true },
        });
        if (!contract) {
          throw new RpcException(new NotFoundException('Contract not found for PII erasure.'));
        }

        const safety = await this.evaluateSafetyInTx(tx, {
          contractId: contract.id,
          identityId: contract.customerId,
        });
        if (!safety.safeToPurge || !safety.customerId) {
          throw new RpcException(
            new ConflictException({
              statusCode: 409,
              errorCode: 'PII_PURGE_BLOCKED',
              message: safety.reason || 'PII erasure blocked by active legal hold or open dispute.',
            }),
          );
        }

        const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        const targetServices = [...DEFAULT_ERASURE_SERVICES];
        const serviceStatuses: Record<string, string> = {};
        for (const svc of targetServices) {
          serviceStatuses[svc] = 'ERASURE_PENDING';
        }

        const purgeReq = await tx.piiPurgeRequest.create({
          data: {
            identityId: safety.customerId,
            contractId: contract.id,
            requestedBy: input.requestedBy,
            status: 'AUTHORIZED',
            authorizationVersion: 1,
            expiresAt,
            scope: 'ND13_FULL_ERASURE',
            targetServices,
            serviceStatusesJson: serviceStatuses as Prisma.InputJsonValue,
            legalBasis: input.legalBasis || 'ND13/2023/ND-CP',
          },
        });

        const { saga } = await this.sagaOrchestrator.startOrResumeSaga(tx, {
          sagaType: 'PII_ERASURE',
          businessId: purgeReq.id,
          operationKey: `pii-purge:${purgeReq.id}`,
          idempotencyKey: deriveSagaCommandIdempotencyKey({
            sagaId: purgeReq.id,
            targetService: 'identity-service',
            commandType: CommandPatterns.EXECUTE_PII_ERASURE,
            stepInstanceKey: `v${purgeReq.authorizationVersion}`,
          }),
          currentStep: 'EXECUTE_IDENTITY_ERASURE',
          payload: {
            requestId: purgeReq.id,
            contractId: contract.id,
            identityId: safety.customerId,
            authorizationVersion: purgeReq.authorizationVersion,
            targetServices,
          },
        });

        const job = await this.requestJobService!.createAcceptedJobWithCommand(tx, {
          owner: 'contracts',
          actorId: input.requestedBy,
          operation: 'CONTRACT_PII_ERASURE_V1',
          idempotencyKey: input.idempotencyKey,
          payloadHash: requestHash,
          expiresAt,
          command: {
            commandId: randomUUID(),
            commandType: CommandPatterns.EXECUTE_PII_ERASURE,
            targetService: 'identity-service',
            aggregateType: 'Identity',
            aggregateId: safety.customerId,
            correlationId: randomUUID(),
            sagaId: saga.id,
            streamName: 'IDENTITY_PII_ERASURE',
            payload: {
              requestId: purgeReq.id,
              contractId: contract.id,
              contractNumber: contract.contractNumber ?? null,
              identityId: safety.customerId,
              customerId: safety.customerId,
              authorizationVersion: purgeReq.authorizationVersion,
              legalBasis: purgeReq.legalBasis,
            },
          },
        });

        await tx.piiPurgeRequest.update({
          where: { id: purgeReq.id },
          data: { sagaId: saga.id, requestJobId: job.jobId },
        });
        await tx.sagaInstance.update({
          where: { id: saga.id },
          data: { requestJobId: job.jobId },
        });

        return {
          statusCode: 202,
          operationId: job.jobId,
          body: {
            jobId: job.jobId,
            location: job.location,
            status: 'ACCEPTED' as const,
            sagaId: saga.id,
            requestId: purgeReq.id,
          },
        };
      },
    });

    return body;
  }

  private async evaluateSafetyInTx(
    db: any,
    params: { contractId: string; identityId?: string },
  ): Promise<{ safeToPurge: boolean; reason?: string; customerId?: string }> {
    const contract = await db.contract.findUnique({
      where: { id: params.contractId },
      select: { id: true, customerId: true, status: true },
    });
    const resolvedIdentityId = params.identityId || contract?.customerId;

    const holdScopes: any[] = [{ contractId: params.contractId }];
    if (resolvedIdentityId) {
      holdScopes.push({ identityId: resolvedIdentityId });
    }

    const activeHold = db.legalHold?.findFirst
      ? await db.legalHold.findFirst({
          where: { status: 'ACTIVE', OR: holdScopes },
          select: { id: true, reason: true },
        })
      : null;
    if (activeHold) {
      return {
        safeToPurge: false,
        reason: `ACTIVE_LEGAL_HOLD:${activeHold.id}`,
        customerId: resolvedIdentityId,
      };
    }

    const openViolation = db.violationCase?.findFirst
      ? await db.violationCase.findFirst({
          where: {
            contractId: params.contractId,
            status: { in: ['REPORTED'] },
          },
          select: { id: true, status: true },
        })
      : null;
    if (openViolation) {
      return {
        safeToPurge: false,
        reason: `OPEN_VIOLATION_CASE:${openViolation.id}`,
        customerId: resolvedIdentityId,
      };
    }

    if (resolvedIdentityId && db.contract?.findFirst) {
      const otherActive = await db.contract.findFirst({
        where: {
          customerId: resolvedIdentityId,
          id: { not: params.contractId },
          status: { in: ['PENDING_SIGNATURE', 'PENDING_PAYMENT', 'WAIT', 'ACTIVE'] },
        },
        select: { id: true },
      });
      if (otherActive) {
        return {
          safeToPurge: false,
          reason: `OTHER_ACTIVE_CONTRACT:${otherActive.id}`,
          customerId: resolvedIdentityId,
        };
      }
    }

    if (!resolvedIdentityId) {
      return { safeToPurge: false, reason: 'MISSING_IDENTITY_ID' };
    }

    return { safeToPurge: true, customerId: resolvedIdentityId };
  }
}
