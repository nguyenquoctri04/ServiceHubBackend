import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { hostname } from 'os';
import { randomUUID } from 'crypto';
import {
  canonicalJson,
  IInboxService,
  LeasedWorkKey,
  PrismaClientLike,
  PrismaTxLike,
} from '../contracts/envelope.types';
import { redactString } from '../observability/structured-logger.service';
import { InboxPayloadMismatchError } from './failure-classifier.service';
import { InboxClaimOptions } from './reliability.types';

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class InboxService implements IInboxService {
  private readonly logger = new Logger(InboxService.name);
  private readonly instanceId = `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;

  /**
   * Model A — Atomic SQL Inbox Processing (all 7 DBs, D-12 aggregate NOT NULL):
   * - Never catches P2002 inside an open PostgreSQL transaction (uses ON CONFLICT DO NOTHING).
   * - Verifies payloadHash on duplicate (throws InboxPayloadMismatchError -> SECURITY -> DLQ on mismatch).
   */
  async executeAtomic<T>(params: {
    prisma: PrismaClientLike;
    consumerName: string;
    source: string;
    messageId: string;
    messageKind: 'EVENT' | 'COMMAND';
    messageType: string;
    payloadHash: string;
    aggregateType: string;
    aggregateId: string;
    streamName?: string | null;
    streamSequence?: bigint | null;
    handler: (tx: PrismaTxLike) => Promise<T>;
  }): Promise<{ duplicate: boolean; result?: T }> {
    if (!params.aggregateType || !UUID_REGEX.test(params.aggregateId)) {
      throw new Error(
        `INVALID_INBOX_AGGREGATE: Durable inbox requires non-null aggregateType and valid UUID aggregateId (got ${params.aggregateType}/${params.aggregateId}).`,
      );
    }

    return params.prisma.$transaction(async (tx: PrismaTxLike) => {
      const inserted = await tx.$queryRaw<Array<{ message_id: string }>>`
        INSERT INTO inbox_message (
          consumer_name, source, message_id, message_kind, message_type,
          aggregate_type, aggregate_id, stream_name, stream_sequence,
          payload_hash, status, received_at, processed_at
        )
        VALUES (
          ${params.consumerName},
          ${params.source},
          ${params.messageId},
          ${params.messageKind},
          ${params.messageType},
          ${params.aggregateType},
          ${params.aggregateId}::uuid,
          ${params.streamName ?? null},
          ${params.streamSequence ?? null},
          ${params.payloadHash},
          'PROCESSED',
          NOW(),
          NOW()
        )
        ON CONFLICT (consumer_name, source, message_id) DO NOTHING
        RETURNING message_id;
      `;

      if (!inserted || inserted.length === 0) {
        const existingRows = await tx.$queryRaw<Array<{ payload_hash: string }>>`
          SELECT payload_hash
          FROM inbox_message
          WHERE consumer_name = ${params.consumerName}
            AND source = ${params.source}
            AND message_id = ${params.messageId}
          LIMIT 1;
        `;
        const existingHash = existingRows?.[0]?.payload_hash;
        if (existingHash && existingHash !== params.payloadHash) {
          this.logger.error(
            `[SECURITY ALERT: INBOX_PAYLOAD_MISMATCH] consumer=${params.consumerName} source=${params.source} messageId=${params.messageId}`,
          );
          throw new InboxPayloadMismatchError(
            `Payload hash mismatch for (${params.consumerName}, ${params.source}, ${params.messageId})`,
          );
        }
        return { duplicate: true };
      }

      const result = await params.handler(tx);
      return { duplicate: false, result };
    });
  }

  /**
   * Model B (Step 1) — Short TX handoff into `inbox_message` (HANDED_OFF) + `leased_work_item` (RECEIVED).
   * Used by `notification`, `billing`, `contract` before RabbitMQ ACK.
   */
  async acceptLeased(
    tx: PrismaTxLike,
    params: {
      consumerName: string;
      source: string;
      messageId: string;
      messageKind: 'EVENT' | 'COMMAND';
      messageType: string;
      payloadHash: string;
      aggregateType: string;
      aggregateId: string;
      streamName?: string | null;
      streamSequence?: bigint | null;
      payload?: unknown;
      durableRef?: string;
    },
  ): Promise<{ duplicate: boolean }> {
    if (!params.aggregateType || !UUID_REGEX.test(params.aggregateId)) {
      throw new Error(
        `INVALID_INBOX_AGGREGATE: Durable inbox requires non-null aggregateType and valid UUID aggregateId.`,
      );
    }

    const inserted = await tx.$queryRaw<Array<{ message_id: string }>>`
      INSERT INTO inbox_message (
        consumer_name, source, message_id, message_kind, message_type,
        aggregate_type, aggregate_id, stream_name, stream_sequence,
        payload_hash, status, received_at, processed_at
      )
      VALUES (
        ${params.consumerName},
        ${params.source},
        ${params.messageId},
        ${params.messageKind},
        ${params.messageType},
        ${params.aggregateType},
        ${params.aggregateId}::uuid,
        ${params.streamName ?? null},
        ${params.streamSequence ?? null},
        ${params.payloadHash},
        'HANDED_OFF',
        NOW(),
        NULL
      )
      ON CONFLICT (consumer_name, source, message_id) DO NOTHING
      RETURNING message_id;
    `;

    if (!inserted || inserted.length === 0) {
      const existingRows = await tx.$queryRaw<Array<{ payload_hash: string }>>`
        SELECT payload_hash
        FROM inbox_message
        WHERE consumer_name = ${params.consumerName}
          AND source = ${params.source}
          AND message_id = ${params.messageId}
        LIMIT 1;
      `;
      const existingHash = existingRows?.[0]?.payload_hash;
      if (existingHash && existingHash !== params.payloadHash) {
        throw new InboxPayloadMismatchError(
          `Payload hash mismatch for (${params.consumerName}, ${params.source}, ${params.messageId})`,
        );
      }
      return { duplicate: true };
    }

    const workId = randomUUID();
    const payloadJson = params.payload !== undefined ? JSON.stringify(params.payload) : null;
    await tx.$executeRaw`
      INSERT INTO leased_work_item (
        id, consumer_name, source, message_id, status, payload, durable_ref,
        claim_generation, processing_attempt_count, next_retry_at, created_at, updated_at
      )
      VALUES (
        ${workId}::uuid,
        ${params.consumerName},
        ${params.source},
        ${params.messageId},
        'RECEIVED',
        ${payloadJson}::jsonb,
        ${params.durableRef ?? null},
        0,
        0,
        NOW(),
        NOW(),
        NOW()
      )
      ON CONFLICT (consumer_name, source, message_id) DO NOTHING;
    `;

    return { duplicate: false };
  }

  async claimLeasedBatch(
    prisma: PrismaClientLike,
    params: {
      consumerName: string;
      workerId: string;
      batchSize: number;
      leaseSeconds: number;
    },
  ): Promise<Array<LeasedWorkKey & { payload?: unknown; durableRef?: string; attemptCount?: number }>> {
    const worker = params.workerId || this.instanceId;
    const rows = await prisma.$queryRaw<
      Array<{
        consumer_name: string;
        source: string;
        message_id: string;
        claim_generation: bigint | number | string;
        processing_attempt_count: number;
        payload: unknown;
        durable_ref: string | null;
      }>
    >`
      WITH ready_items AS (
        SELECT id
        FROM leased_work_item
        WHERE consumer_name = ${params.consumerName}
          AND status IN ('RECEIVED', 'RETRY')
          AND next_retry_at <= NOW()
        ORDER BY next_retry_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${params.batchSize}
      ),
      stale_items AS (
        SELECT id
        FROM leased_work_item
        WHERE consumer_name = ${params.consumerName}
          AND status = 'PROCESSING'
          AND lease_until < NOW()
        ORDER BY lease_until ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${params.batchSize}
      ),
      candidates AS (
        SELECT id FROM ready_items
        UNION ALL
        SELECT id FROM stale_items
        LIMIT ${params.batchSize}
      )
      UPDATE leased_work_item l
      SET status = 'PROCESSING',
          claimed_by = ${worker},
          claim_generation = l.claim_generation + 1,
          lease_until = NOW() + (${params.leaseSeconds} * INTERVAL '1 second'),
          updated_at = NOW()
      FROM candidates c
      WHERE l.id = c.id
      RETURNING
        l.consumer_name,
        l.source,
        l.message_id,
        l.claim_generation,
        l.processing_attempt_count,
        l.payload,
        l.durable_ref;
    `;

    return (rows || []).map((r) => ({
      consumerName: r.consumer_name,
      source: r.source,
      messageId: r.message_id,
      claimGeneration: BigInt(r.claim_generation),
      attemptCount: Number(r.processing_attempt_count ?? 0),
      payload: r.payload,
      durableRef: r.durable_ref ?? undefined,
    }));
  }

  async completeLeased(prisma: PrismaClientLike, key: LeasedWorkKey): Promise<boolean> {
    const updated = await prisma.$executeRaw`
      UPDATE leased_work_item
      SET status = 'PROCESSED',
          updated_at = NOW()
      WHERE consumer_name = ${key.consumerName}
        AND source = ${key.source}
        AND message_id = ${key.messageId}
        AND claim_generation = ${key.claimGeneration};
    `;
    if (Number(updated || 0) > 0) {
      await prisma.$executeRaw`
        UPDATE inbox_message
        SET status = 'PROCESSED',
            processed_at = NOW()
        WHERE consumer_name = ${key.consumerName}
          AND source = ${key.source}
          AND message_id = ${key.messageId};
      `;
      return true;
    }
    return false;
  }

  async scheduleRetryLeased(
    prisma: PrismaClientLike,
    key: LeasedWorkKey,
    params: { nextRetryAt: Date; lastError: string; maxAttempts?: number },
  ): Promise<boolean> {
    const maxAttempts = params.maxAttempts ?? 5;
    const rows = await prisma.$queryRaw<Array<{ status: string }>>`
      UPDATE leased_work_item
      SET status = CASE WHEN processing_attempt_count + 1 >= ${maxAttempts} THEN 'QUARANTINED' ELSE 'RETRY' END,
          processing_attempt_count = processing_attempt_count + 1,
          next_retry_at = ${params.nextRetryAt},
          last_error = ${redactString(params.lastError).slice(0, 500)},
          updated_at = NOW()
      WHERE consumer_name = ${key.consumerName}
        AND source = ${key.source}
        AND message_id = ${key.messageId}
        AND claim_generation = ${key.claimGeneration}
      RETURNING status;
    `;
    const nextStatus = rows?.[0]?.status;
    if (nextStatus === 'QUARANTINED') {
      await prisma.$executeRaw`
        UPDATE inbox_message
        SET status = 'QUARANTINED'
        WHERE consumer_name = ${key.consumerName}
          AND source = ${key.source}
          AND message_id = ${key.messageId};
      `;
    }
    return Boolean(nextStatus);
  }

  async failLeased(
    prisma: PrismaClientLike,
    key: LeasedWorkKey,
    lastError: string,
  ): Promise<boolean> {
    const updated = await prisma.$executeRaw`
      UPDATE leased_work_item
      SET status = 'FAILED',
          last_error = ${redactString(lastError).slice(0, 500)},
          updated_at = NOW()
      WHERE consumer_name = ${key.consumerName}
        AND source = ${key.source}
        AND message_id = ${key.messageId}
        AND claim_generation = ${key.claimGeneration};
    `;
    return Number(updated || 0) > 0;
  }

  async quarantineLeased(
    prisma: PrismaClientLike,
    key: LeasedWorkKey,
    reason: string,
  ): Promise<boolean> {
    const updated = await prisma.$executeRaw`
      UPDATE leased_work_item
      SET status = 'QUARANTINED',
          last_error = ${redactString(reason).slice(0, 500)},
          updated_at = NOW()
      WHERE consumer_name = ${key.consumerName}
        AND source = ${key.source}
        AND message_id = ${key.messageId}
        AND claim_generation = ${key.claimGeneration};
    `;
    if (Number(updated || 0) > 0) {
      await prisma.$executeRaw`
        UPDATE inbox_message
        SET status = 'QUARANTINED'
        WHERE consumer_name = ${key.consumerName}
          AND source = ${key.source}
          AND message_id = ${key.messageId};
      `;
      return true;
    }
    return false;
  }

  async markExternalStatus(
    prisma: PrismaClientLike,
    key: LeasedWorkKey,
    status: 'SENDING' | 'SENT' | 'FAILED' | 'UNKNOWN',
    externalRef?: string,
  ): Promise<boolean> {
    const updated = await prisma.$executeRaw`
      UPDATE leased_work_item
      SET external_status = ${status},
          external_ref = COALESCE(${externalRef ?? null}, external_ref),
          updated_at = NOW()
      WHERE consumer_name = ${key.consumerName}
        AND source = ${key.source}
        AND message_id = ${key.messageId}
        AND claim_generation = ${key.claimGeneration};
    `;
    return Number(updated || 0) > 0;
  }

  // =========================================================================
  // Backward-compatible transitional methods (used by existing apps/* consumers)
  // =========================================================================

  async claim(txOrPrisma: any, options: InboxClaimOptions): Promise<boolean> {
    const source = options.producer || 'servicehub.broker';
    const payloadHash =
      options.payloadHash ||
      createHash('sha256').update(canonicalJson({ eventId: options.eventId, eventType: options.eventType })).digest('hex');
    const aggregateType = options.aggregateType || 'LegacyEvent';
    const aggregateId =
      options.aggregateId && UUID_REGEX.test(options.aggregateId)
        ? options.aggregateId
        : options.orderingKey && UUID_REGEX.test(options.orderingKey)
          ? options.orderingKey
          : ZERO_UUID;

    if (typeof txOrPrisma.$queryRaw === 'function') {
      const inserted = await txOrPrisma.$queryRaw<Array<{ message_id: string }>>`
        INSERT INTO inbox_message (
          consumer_name, source, message_id, message_kind, message_type,
          aggregate_type, aggregate_id, stream_name, stream_sequence,
          payload_hash, status, received_at, processed_at
        )
        VALUES (
          ${options.consumerName},
          ${source},
          ${options.eventId},
          ${options.messageKind || 'EVENT'},
          ${options.eventType},
          ${aggregateType},
          ${aggregateId}::uuid,
          ${options.streamName ?? null},
          ${options.streamSequence ?? null},
          ${payloadHash},
          'PROCESSING',
          NOW(),
          NULL
        )
        ON CONFLICT (consumer_name, source, message_id) DO NOTHING
        RETURNING message_id;
      `;
      if (inserted && inserted.length > 0) {
        return true;
      }
      if (typeof txOrPrisma.$executeRaw === 'function') {
        const reclaimed = await txOrPrisma.$executeRaw`
          UPDATE inbox_message
          SET status = 'PROCESSING', received_at = NOW()
          WHERE consumer_name = ${options.consumerName}
            AND source = ${source}
            AND message_id = ${options.eventId}
            AND (
              status IN ('FAILED', 'QUARANTINED')
              OR (status = 'PROCESSING' AND received_at < NOW() - INTERVAL '5 minutes')
            );
        `;
        return Number(reclaimed || 0) === 1;
      }
      return false;
    }

    // Fallback for unit-test mock delegates that mock prisma.inboxMessage.create/updateMany
    try {
      await txOrPrisma.inboxMessage.create({
        data: {
          consumerName: options.consumerName,
          source,
          messageId: options.eventId,
          messageKind: options.messageKind || 'EVENT',
          messageType: options.eventType,
          aggregateType,
          aggregateId,
          payloadHash,
          status: 'PROCESSING',
          receivedAt: new Date(),
        },
      });
      return true;
    } catch (error: any) {
      if (error?.code === 'P2002') {
        if (typeof txOrPrisma.inboxMessage?.updateMany === 'function') {
          const reclaimed = await txOrPrisma.inboxMessage.updateMany({
            where: {
              consumerName: options.consumerName,
              eventId: options.eventId,
              status: 'FAILED',
            },
            data: {
              status: 'PROCESSING',
              receivedAt: new Date(),
            },
          });
          if (reclaimed?.count === 1) {
            return true;
          }
        }
        return false;
      }
      throw error;
    }
  }

  async markProcessed(txOrPrisma: any, consumerName: string, eventId: string): Promise<void> {
    if (typeof txOrPrisma.$executeRaw === 'function') {
      await txOrPrisma.$executeRaw`
        UPDATE inbox_message
        SET status = 'PROCESSED', processed_at = NOW()
        WHERE consumer_name = ${consumerName} AND message_id = ${eventId};
      `;
      return;
    }
    if (typeof txOrPrisma.inboxMessage?.updateMany === 'function') {
      await txOrPrisma.inboxMessage.updateMany({
        where: { consumerName, messageId: eventId },
        data: { status: 'PROCESSED', processedAt: new Date() },
      });
      return;
    }
    await txOrPrisma.inboxMessage.update({
      where: { consumerName_eventId: { consumerName, eventId } },
      data: { status: 'PROCESSED', processedAt: new Date() },
    });
  }

  async markFailed(txOrPrisma: any, consumerName: string, eventId: string): Promise<void> {
    if (typeof txOrPrisma.$executeRaw === 'function') {
      await txOrPrisma.$executeRaw`
        UPDATE inbox_message
        SET status = 'QUARANTINED'
        WHERE consumer_name = ${consumerName} AND message_id = ${eventId};
      `;
      return;
    }
    if (typeof txOrPrisma.inboxMessage?.updateMany === 'function') {
      await txOrPrisma.inboxMessage.updateMany({
        where: { consumerName, messageId: eventId },
        data: { status: 'FAILED' },
      });
      return;
    }
    await txOrPrisma.inboxMessage.update({
      where: { consumerName_eventId: { consumerName, eventId } },
      data: { status: 'FAILED' },
    });
  }
}
