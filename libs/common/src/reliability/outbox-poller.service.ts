import { Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { hostname } from 'os';
import { randomUUID } from 'crypto';
import { isObservable, lastValueFrom } from 'rxjs';
import {
  DurableCommandEnvelope,
  DurableEventEnvelope,
  formatStreamSequence,
  IReliablePublisher,
} from '../contracts/envelope.types';
import { COMMAND_EXCHANGE, resolveCommandContract } from '../contracts/registries/command.registry';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';
import { getActiveTraceContext } from '../observability/otel-context.util';
import { redactString } from '../observability/structured-logger.service';
import { TOPIC_EXCHANGE } from '../rabbitmq/rabbitmq-topology.service';
import { HmacService } from '../security/hmac.service';
import { computeCloudEventSignature, OutboxService } from './outbox.service';
import { OutboxMessageRow } from './reliability.types';

const PUBLISH_CONCURRENCY = 10;
const CLAIM_LEASE_SECONDS = 30;
const OUTBOX_TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 };
const MAX_BACKOFF_MS = 300_000; // 5 minutes cap so transient RMQ outages stay RETRY_WAIT
const DEFAULT_MAX_QUARANTINE_ATTEMPTS = 20;

export type OutboxPublisherLike = IReliablePublisher | ClientProxy;

@Injectable()
export class OutboxPollerService {
  private readonly logger = new Logger(OutboxPollerService.name);
  private readonly workerId = `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;

  constructor(
    private readonly outboxService: OutboxService,
    @Optional() private readonly hmacService?: HmacService,
  ) {}

  private isReliablePublisher(publisher: OutboxPublisherLike): publisher is IReliablePublisher {
    return typeof (publisher as IReliablePublisher)?.publishDurable === 'function';
  }

  /**
   * D-15: Atomic pre-claim sweep for expired COMMAND outbox rows (NEVER expires Domain Events).
   * Transitions outbox_message -> EXPIRED and linked request_job -> FAILED_FINAL (JOB_EXPIRED)
   * + syncs idempotency_record.expires_at in the same local transaction.
   */
  async expirePendingCommands(prisma: any): Promise<number> {
    if (typeof prisma.$transaction !== 'function' || typeof prisma.$executeRaw !== 'function') {
      return 0;
    }

    if (typeof prisma.outboxMessage?.findFirst === 'function') {
      const hasExpiredCommand = await prisma.outboxMessage.findFirst({
        where: {
          messageKind: 'COMMAND',
          status: { in: ['PENDING', 'RETRY_WAIT'] },
          expiresAt: { not: null, lte: new Date() },
        },
        select: { id: true },
      });
      if (!hasExpiredCommand) {
        return 0;
      }
    }

    return prisma.$transaction(async (tx: any) => {
      const expiredRows = await tx.$queryRaw<
        Array<{ id: string; request_job_id: string | null }>
      >`
        SELECT id, request_job_id
        FROM outbox_message
        WHERE message_kind = 'COMMAND'
          AND status IN ('PENDING', 'RETRY_WAIT')
          AND expires_at IS NOT NULL
          AND expires_at <= NOW()
        FOR UPDATE SKIP LOCKED
        LIMIT 100;
      `;

      if (!expiredRows?.length) {
        return 0;
      }

      const ids = expiredRows.map((r: any) => r.id);
      await tx.$executeRaw`
        UPDATE outbox_message
        SET status = 'EXPIRED',
            last_error_code = ${ServiceHubErrorCode.JOB_EXPIRED},
            last_error_message = 'Command expired before dispatch (D-15)'
        WHERE id = ANY(${ids}::uuid[])
          AND status IN ('PENDING', 'RETRY_WAIT');
      `;

      const jobIds = expiredRows
        .map((r: any) => r.request_job_id)
        .filter((v: string | null): v is string => Boolean(v));

      if (jobIds.length > 0) {
        await tx.$executeRaw`
          UPDATE request_job
          SET status = 'FAILED_FINAL',
              last_error_code = ${ServiceHubErrorCode.JOB_EXPIRED},
              terminal_at = NOW(),
              purge_after = NOW() + INTERVAL '90 days',
              updated_at = NOW()
          WHERE id = ANY(${jobIds}::uuid[])
            AND status IN ('ACCEPTED', 'PROCESSING');
        `;

        await tx.$executeRaw`
          UPDATE idempotency_record
          SET expires_at = NOW() + INTERVAL '90 days',
              updated_at = NOW()
          WHERE operation_id = ANY(${jobIds}::text[]);
        `.catch(() => undefined);
      }

      return expiredRows.length;
    }, OUTBOX_TX_OPTIONS);
  }

  /**
   * Two-phase Outbox Relay (C2 / ADR-006 / D-11 / D-15):
   * 1. Pre-claim sweep for expired Commands.
   * 2. Split-pool SQL Claim (`ready_pool` + `expired_pool`) with `NOT EXISTS` head-of-line check
   *    on canonical `(aggregate_type, aggregate_id, stream_name)` + `claim_generation = claim_generation + 1`.
   * 3. Verify `rowSignature` -> invalid rows transition to `QUARANTINED` (`quarantine_reason = 'TAMPERED'`).
   * 4. Group by canonical ordering identity so strict streams publish sequentially (`streamSequence` ASC),
   *    while independent aggregates publish concurrently.
   * 5. Publish via `ReliablePublisher.publishDurable` (`publishAttemptId` + Confirm + `basic.return`)
   *    and update status fenced by `WHERE id = $1 AND claim_generation = $2`.
   */
  async processPendingMessages(
    prisma: any,
    publisher: OutboxPublisherLike,
    batchSize = 50,
  ): Promise<number> {
    await this.expirePendingCommands(prisma);

    const claimPending = async (tx: any): Promise<OutboxMessageRow[]> => {
      if (typeof tx.$executeRaw === 'function') {
        await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`.catch(() => undefined);
      }

      const pendingRows: OutboxMessageRow[] = await tx.$queryRaw`
        WITH ready_pool AS (
          SELECT o.id
          FROM outbox_message o
          WHERE o.status IN ('PENDING', 'RETRY_WAIT')
            AND o.next_attempt_at <= NOW()
            AND (
              o.stream_sequence IS NULL
              OR NOT EXISTS (
                SELECT 1
                FROM outbox_message prev
                WHERE prev.aggregate_type = o.aggregate_type
                  AND prev.aggregate_id = o.aggregate_id
                  AND prev.stream_name = o.stream_name
                  AND prev.status IN ('PENDING', 'PUBLISHING', 'RETRY_WAIT', 'QUARANTINED')
                  AND prev.stream_sequence IS NOT NULL
                  AND prev.stream_sequence < o.stream_sequence
              )
            )
          ORDER BY o.next_attempt_at ASC, o.occurred_at ASC
          FOR UPDATE OF o SKIP LOCKED
          LIMIT ${batchSize}
        ),
        expired_pool AS (
          SELECT o.id
          FROM outbox_message o
          WHERE o.status = 'PUBLISHING'
            AND o.lease_until < NOW()
            AND (
              o.stream_sequence IS NULL
              OR NOT EXISTS (
                SELECT 1
                FROM outbox_message prev
                WHERE prev.aggregate_type = o.aggregate_type
                  AND prev.aggregate_id = o.aggregate_id
                  AND prev.stream_name = o.stream_name
                  AND prev.status IN ('PENDING', 'PUBLISHING', 'RETRY_WAIT', 'QUARANTINED')
                  AND prev.stream_sequence IS NOT NULL
                  AND prev.stream_sequence < o.stream_sequence
              )
            )
          ORDER BY o.lease_until ASC
          FOR UPDATE OF o SKIP LOCKED
          LIMIT ${batchSize}
        ),
        candidates AS (
          SELECT id FROM ready_pool
          UNION ALL
          SELECT id FROM expired_pool
          LIMIT ${batchSize}
        )
        UPDATE outbox_message o
        SET status = 'PUBLISHING',
            claimed_by = ${this.workerId},
            claim_generation = o.claim_generation + 1,
            lease_until = NOW() + (${CLAIM_LEASE_SECONDS} * INTERVAL '1 second'),
            last_attempt_at = NOW()
        FROM candidates c
        WHERE o.id = c.id
          AND (
            (o.status IN ('PENDING', 'RETRY_WAIT') AND o.next_attempt_at <= NOW())
            OR (o.status = 'PUBLISHING' AND o.lease_until < NOW())
          )
        RETURNING
          o.id,
          o.message_kind AS "messageKind",
          o.message_type AS "messageType",
          o.target_service AS "targetService",
          o.source,
          o.subject,
          o.ordering_key AS "orderingKey",
          o.aggregate_type AS "aggregateType",
          o.aggregate_id AS "aggregateId",
          o.aggregate_revision AS "aggregateRevision",
          o.stream_name AS "streamName",
          o.stream_sequence AS "streamSequence",
          o.idempotency_key AS "idempotencyKey",
          o.payload,
          o.row_signature AS "rowSignature",
          o.correlation_id AS "correlationId",
          o.causation_id AS "causationId",
          o.traceparent,
          o.saga_id AS "sagaId",
          o.provider_id AS "providerId",
          o.request_job_id AS "requestJobId",
          o.reply_correlation_id AS "replyCorrelationId",
          o.expires_at AS "expiresAt",
          o.status,
          o.quarantine_reason AS "quarantineReason",
          o.claimed_by AS "claimedBy",
          o.claim_generation AS "claimGeneration",
          o.lease_until AS "leaseUntil",
          o.publish_attempt_count AS "publishAttemptCount",
          o.next_attempt_at AS "nextAttemptAt",
          o.last_attempt_at AS "lastAttemptAt",
          o.last_publish_attempt_id AS "lastPublishAttemptId",
          o.last_error_code AS "lastErrorCode",
          o.last_error_message AS "lastErrorMessage",
          o.occurred_at AS "occurredAt",
          o.published_at AS "publishedAt";
      `;

      if (!pendingRows || pendingRows.length === 0) {
        return [];
      }

      const validRows: OutboxMessageRow[] = [];
      for (const row of pendingRows) {
        if (!this.outboxService.verifySignature(row)) {
          this.logger.error(
            `[SECURITY ALERT] Outbox ${row.id} failed rowSignature verification -> QUARANTINED (TAMPERED).`,
          );
          await this.fencedUpdate(tx, row, {
            status: 'QUARANTINED',
            quarantineReason: 'TAMPERED',
            lastErrorCode: 'INVALID_ROW_SIGNATURE',
            lastErrorMessage: 'Row integrity HMAC mismatch.',
          });
          continue;
        }
        validRows.push(row);
      }

      return validRows;
    };

    if (typeof prisma.outboxMessage?.findFirst === 'function') {
      const now = new Date();
      const hasCandidate = await prisma.outboxMessage.findFirst({
        where: {
          OR: [
            { status: { in: ['PENDING', 'RETRY_WAIT'] }, nextAttemptAt: { lte: now } },
            { status: 'PUBLISHING', leaseUntil: { lt: now } },
          ],
        },
        select: { id: true },
      });
      if (!hasCandidate) {
        return 0;
      }
    }

    const validRows =
      typeof prisma.$transaction === 'function'
        ? await prisma.$transaction(claimPending, OUTBOX_TX_OPTIONS)
        : await claimPending(prisma);

    if (validRows.length === 0) {
      return 0;
    }

    // Group strict streams by canonical (aggregateType, aggregateId, streamName)
    const buckets = new Map<string, OutboxMessageRow[]>();
    for (const row of validRows) {
      const bucketKey = row.streamName
        ? `${row.aggregateType}:${row.aggregateId}:${row.streamName}`
        : `unordered:${row.id}`;
      const list = buckets.get(bucketKey) || [];
      list.push(row);
      buckets.set(bucketKey, list);
    }

    const bucketLists = Array.from(buckets.values());
    let processedCount = 0;

    for (let i = 0; i < bucketLists.length; i += PUBLISH_CONCURRENCY) {
      const chunk = bucketLists.slice(i, i + PUBLISH_CONCURRENCY);
      const results = await Promise.allSettled(
        chunk.map(async (rowsInBucket) => {
          rowsInBucket.sort((a, b) => {
            const sa = a.streamSequence !== null && a.streamSequence !== undefined ? BigInt(a.streamSequence) : 0n;
            const sb = b.streamSequence !== null && b.streamSequence !== undefined ? BigInt(b.streamSequence) : 0n;
            return sa < sb ? -1 : sa > sb ? 1 : 0;
          });

          let count = 0;
          for (const row of rowsInBucket) {
            const ok = await this.publishSingleRow(prisma, publisher, row);
            if (ok) {
              count += 1;
            } else if (row.streamName) {
              // Stop publishing subsequent strict-stream messages when head fails
              break;
            }
          }
          return count;
        }),
      );

      for (const res of results) {
        if (res.status === 'fulfilled') {
          processedCount += res.value;
        }
      }
    }

    return processedCount;
  }

  private async publishSingleRow(
    prisma: any,
    publisher: OutboxPublisherLike,
    row: OutboxMessageRow,
  ): Promise<boolean> {
    const messageKind: 'EVENT' | 'COMMAND' = row.messageKind === 'COMMAND' ? 'COMMAND' : 'EVENT';
    const messageType = row.messageType || row.eventType || '';
    const hmacService = this.hmacService || new HmacService();
    const traceparent = row.traceparent || getActiveTraceContext().traceparent;

    let signingKey: { keyId: string; secret: string };
    try {
      signingKey = hmacService.getSigningKey(row.source);
    } catch {
      signingKey = { keyId: 'hmac-k1-default', secret: this.outboxService.getHmacSecret() };
    }

    try {
      const publishAttemptId = randomUUID();
      if (messageKind === 'COMMAND') {
        const contract = resolveCommandContract(messageType);
        const envelope: DurableCommandEnvelope = {
          commandId: row.id,
          commandType: messageType,
          source: row.source,
          targetService: row.targetService || contract.targetService,
          idempotencyKey: row.idempotencyKey || '',
          correlationId: row.correlationId,
          aggregateType: row.aggregateType,
          aggregateId: row.aggregateId,
          orderingKey: row.orderingKey,
          streamName: row.streamName ?? null,
          streamSequence: formatStreamSequence(row.streamSequence),
          issuedAt: new Date(row.occurredAt).toISOString(),
          causationId: row.causationId ?? null,
          sagaId: row.sagaId ?? null,
          requestJobId: row.requestJobId ?? null,
          replyCorrelationId: row.replyCorrelationId ?? null,
          expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
          traceparent,
          keyId: signingKey.keyId,
          signature: '',
          payload: row.payload,
        };
        envelope.signature = hmacService.computeDurableCommandSignature(envelope, signingKey.secret);

        if (this.isReliablePublisher(publisher)) {
          await publisher.publishDurable({
            exchange: COMMAND_EXCHANGE,
            routingKey: contract.routingKey,
            envelope,
            messageKind: 'COMMAND',
            publishAttemptId,
          });
        } else {
          const emitResult = publisher.emit(contract.routingKey, envelope) as unknown;
          if (isObservable(emitResult)) await lastValueFrom(emitResult);
          else if (emitResult && typeof (emitResult as Promise<unknown>).then === 'function') await emitResult;
        }
      } else {
        const envelope: DurableEventEnvelope = {
          specversion: '1.0',
          id: row.id,
          source: row.source,
          type: messageType,
          subject: row.subject ?? null,
          time: new Date(row.occurredAt).toISOString(),
          datacontenttype: 'application/json',
          correlationid: row.correlationId,
          causationid: row.causationId ?? null,
          traceparent,
          aggregateid: row.aggregateId,
          aggregatetype: row.aggregateType,
          aggregaterevision: row.aggregateRevision ?? 1,
          streamname: row.streamName ?? null,
          streamsequence: formatStreamSequence(row.streamSequence),
          orderingkey: row.orderingKey,
          providerid: row.providerId ?? null,
          sagaid: row.sagaId ?? null,
          keyid: signingKey.keyId,
          eventsignature: '',
          data: row.payload,
        };
        envelope.eventsignature = hmacService.computeDurableEventSignature(envelope, signingKey.secret);

        if (this.isReliablePublisher(publisher)) {
          await publisher.publishDurable({
            exchange: TOPIC_EXCHANGE,
            routingKey: messageType,
            envelope,
            messageKind: 'EVENT',
            publishAttemptId,
          });
        } else {
          const legacyCompat = {
            ...envelope,
            specVersion: '1.0',
            eventType: messageType,
            aggregateId: row.aggregateId,
            aggregateType: row.aggregateType,
            aggregateRevision: row.aggregateRevision ?? 1,
            orderingKey: row.orderingKey,
            correlationId: row.correlationId,
            occurredAt: envelope.time,
            payload: row.payload,
            eventSignature: computeCloudEventSignature(
              {
                id: row.id,
                eventType: messageType,
                source: row.source,
                subject: row.subject ?? undefined,
                aggregateId: row.aggregateId,
                aggregateRevision: row.aggregateRevision ?? 1,
                payload: row.payload,
                occurredAt: envelope.time,
              },
              this.outboxService.getHmacSecret(),
            ),
          };
          const emitResult = publisher.emit(messageType, legacyCompat) as unknown;
          if (isObservable(emitResult)) await lastValueFrom(emitResult);
          else if (emitResult && typeof (emitResult as Promise<unknown>).then === 'function') await emitResult;
        }
      }

      await this.fencedUpdate(prisma, row, {
        status: 'PUBLISHED',
        publishedAt: new Date(),
        lastPublishAttemptId: publishAttemptId,
      });
      return true;
    } catch (error: any) {
      const currentAttempt = row.publishAttemptCount ?? row.attemptCount ?? 0;
      const nextAttemptCount = currentAttempt + 1;
      const isUnroutable = error?.name === 'UnroutableMessageError';
      const isPermanentSchema =
        String(error?.message || '').includes('UNKNOWN_COMMAND_CONTRACT');

      const shouldQuarantine =
        isPermanentSchema ||
        (isUnroutable && nextAttemptCount >= DEFAULT_MAX_QUARANTINE_ATTEMPTS);

      const delayMs = Math.min(Math.pow(2, currentAttempt) * 1000, MAX_BACKOFF_MS);
      const nextAttemptAt = new Date(Date.now() + delayMs);

      this.logger.warn(
        `[OutboxPoller] Publish failed for ${messageKind} ${row.id} (${messageType}), attempt=${nextAttemptCount}: ${redactString(error?.message || String(error))}`,
      );

      await this.fencedUpdate(prisma, row, {
        publishAttemptCount: nextAttemptCount,
        nextAttemptAt,
        status: shouldQuarantine ? 'QUARANTINED' : 'RETRY_WAIT',
        ...(shouldQuarantine
          ? { quarantineReason: isUnroutable ? 'UNROUTABLE_EXCEEDED' : 'SCHEMA_INVALID' }
          : {}),
        lastErrorCode: error?.name || 'EMIT_ERROR',
        lastErrorMessage: redactString(error?.message || String(error)).slice(0, 500),
      });
      return false;
    }
  }

  private async fencedUpdate(
    prismaOrTx: any,
    row: OutboxMessageRow,
    data: Record<string, unknown>,
  ): Promise<boolean> {
    const claimGen = row.claimGeneration;
    if (typeof prismaOrTx.outboxMessage?.updateMany === 'function' && claimGen !== undefined) {
      const res = await prismaOrTx.outboxMessage.updateMany({
        where: {
          id: row.id,
          claimGeneration: BigInt(claimGen),
        },
        data,
      });
      if (res?.count === 0) {
        this.logger.warn(
          `[OutboxPoller] Stale worker fencing prevented update for ${row.id} (claimGeneration=${String(claimGen)}).`,
        );
        return false;
      }
      return true;
    }

    if (typeof prismaOrTx.outboxMessage?.update === 'function') {
      await prismaOrTx.outboxMessage.update({
        where: { id: row.id },
        data,
      });
      return true;
    }
    return false;
  }
}
