import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { OperationOwnerKey } from '../contracts/amqp-headers.constants';
import {
  deriveCommandIdempotencyKey,
  EnqueueCommandInput,
  IRequestJobService,
  normalizeTenantScope,
  PrismaClientLike,
  PrismaTxLike,
  RequestJobStatus,
} from '../contracts/envelope.types';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';
import { OutboxService } from './outbox.service';

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

@Injectable()
export class RequestJobService implements IRequestJobService {
  constructor(private readonly outboxService: OutboxService) {}

  /**
   * ADR-002 Option A + D-01 + D-10 + D-13 + A4:
   * Called inside DomainIdempotencyService.executeShortAtomicTx():
   * 1. Enqueues OutboxMessage(message_kind='COMMAND') with RFC 8785 JCS SHA-256 idempotencyKey (`cmd:v1:{sha256}`).
   * 2. Inserts RequestJob(ACCEPTED) in the same local DB transaction.
   * 3. Never checks RabbitMQ before committing.
   */
  async createAcceptedJobWithCommand<T>(
    tx: PrismaTxLike,
    params: {
      owner: OperationOwnerKey;
      actorId: string;
      tenantId?: string | null;
      operation: string;
      idempotencyKey: string;
      payloadHash: string;
      expiresAt: Date;
      command: Omit<EnqueueCommandInput<T>, 'idempotencyKey' | 'requestJobId' | 'expiresAt'>;
    },
  ): Promise<{ jobId: string; location: string; outboxMessageId: string }> {
    const jobId = randomUUID();
    const tenantScope = normalizeTenantScope(params.tenantId);
    const location = `/api/operations/${params.owner}/${jobId}`;

    const commandIdempotencyKey = deriveCommandIdempotencyKey({
      operationScope: params.operation,
      commandType: params.command.commandType,
      actorId: params.actorId,
      tenantScope,
      rawKey: params.idempotencyKey,
    });

    const outboxRes = await this.outboxService.enqueueCommand(tx, {
      ...params.command,
      idempotencyKey: commandIdempotencyKey,
      requestJobId: jobId,
      expiresAt: params.expiresAt,
    });

    await tx.requestJob.create({
      data: {
        id: jobId,
        ownerDomain: params.owner,
        actorId: params.actorId,
        tenantScope,
        operation: params.operation,
        idempotencyKey: params.idempotencyKey,
        outboxMessageId: outboxRes.id,
        sagaId: params.command.sagaId ?? null,
        payloadHash: params.payloadHash,
        status: 'ACCEPTED',
        expiresAt: params.expiresAt,
      },
    });

    return {
      jobId,
      location,
      outboxMessageId: outboxRes.id,
    };
  }

  /**
   * Updates RequestJob status and sets D-14 retention timestamps (terminalAt + purgeAfter = +90 days),
   * synchronizing IdempotencyRecord.expires_at when terminal.
   */
  async updateJobStatus(
    tx: PrismaTxLike,
    params: {
      jobId: string;
      status: RequestJobStatus;
      sagaId?: string | null;
      resultReference?: string | null;
      lastErrorCode?: string | null;
      terminalAt?: Date | null;
    },
  ): Promise<void> {
    const isTerminal = params.status === 'COMPLETED' || params.status === 'FAILED_FINAL';
    const terminalAt = isTerminal ? (params.terminalAt ?? new Date()) : null;
    const purgeAfter = terminalAt ? new Date(terminalAt.getTime() + NINETY_DAYS_MS) : null;

    await tx.requestJob.update({
      where: { id: params.jobId },
      data: {
        status: params.status,
        ...(params.sagaId !== undefined ? { sagaId: params.sagaId } : {}),
        ...(params.resultReference !== undefined ? { resultReference: params.resultReference } : {}),
        ...(params.lastErrorCode !== undefined ? { lastErrorCode: params.lastErrorCode } : {}),
        ...(terminalAt ? { terminalAt, purgeAfter } : {}),
      },
    });

    if (purgeAfter && tx.idempotencyRecord?.updateMany) {
      await tx.idempotencyRecord.updateMany({
        where: { operationId: params.jobId },
        data: { expiresAt: purgeAfter },
      });
    }
  }

  /**
   * D-10 + T38: Enforces actorId + tenantScope + ownerDomain authorization.
   * Returns 404 NotFoundException on missing or cross-tenant access to prevent IDOR enumeration.
   */
  async getAuthorizedStatus(
    prisma: PrismaClientLike,
    params: {
      owner: OperationOwnerKey;
      jobId: string;
      actorId: string;
      tenantId?: string | null;
    },
  ): Promise<{
    jobId: string;
    owner: OperationOwnerKey;
    status: RequestJobStatus;
    resultReference?: string | null;
    lastErrorCode?: string | null;
    updatedAt: Date;
  }> {
    const tenantScope = normalizeTenantScope(params.tenantId);

    const job = await prisma.requestJob.findFirst({
      where: {
        id: params.jobId,
        ownerDomain: params.owner,
        actorId: params.actorId,
        tenantScope,
      },
    });

    if (!job) {
      throw new NotFoundException({
        statusCode: 404,
        errorCode: ServiceHubErrorCode.NOT_FOUND,
        message: 'Operation not found',
      });
    }

    return {
      jobId: job.id,
      owner: job.ownerDomain as OperationOwnerKey,
      status: job.status as RequestJobStatus,
      resultReference: job.resultReference ?? null,
      lastErrorCode: job.lastErrorCode ?? null,
      updatedAt: job.updatedAt,
    };
  }
}
