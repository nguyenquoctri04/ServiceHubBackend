import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import {
  canonicalJson,
  deriveOrderingKey,
  EnqueueCommandInput,
  EnqueueEventInput,
  IOutboxService,
  PrismaTxLike,
} from '../contracts/envelope.types';
import { resolveCommandContract } from '../contracts/registries/command.registry';
import { getActiveTraceContext } from '../observability/otel-context.util';
import { ServiceIdentity } from '../security/hmac.type';
import { SERVICE_IDENTITY } from '../security/secure-rpc.service';
import { isLegacyEventCompatibilityRemoved } from '../constants/event.patterns';
import { OutboxMessageRow, PublishOutboxOptions } from './reliability.types';

export function canonicalizeJson(obj: any): string {
  return canonicalJson(obj);
}

export function resolveEventHmacSecret(configService?: ConfigService): string {
  const secret =
    configService?.get<string>('OUTBOX_HMAC_SECRET') ||
    configService?.get<string>('HMAC_SECRET') ||
    configService?.get<string>('API_GATEWAY_SECRET') ||
    process.env.OUTBOX_HMAC_SECRET ||
    process.env.HMAC_SECRET ||
    process.env.API_GATEWAY_SECRET;

  if (!secret || secret.trim().length === 0) {
    throw new Error(
      'OUTBOX_HMAC_SECRET (or HMAC_SECRET) must be configured; hardcoded fallback secrets are prohibited.',
    );
  }
  return secret;
}

export function computeCloudEventSignature(
  envelope: {
    id?: string;
    eventType: string;
    source?: string;
    subject?: string;
    aggregateId?: string;
    aggregateRevision?: number;
    payload: any;
    occurredAt?: string;
    timestamp?: string;
  },
  secret: string,
): string {
  const payloadJson =
    typeof envelope.payload === 'string'
      ? envelope.payload
      : canonicalizeJson(envelope.payload ?? {});
  const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
  const ts = envelope.occurredAt || envelope.timestamp || '';
  const raw = [
    envelope.id || '',
    envelope.eventType,
    envelope.source || '',
    envelope.subject || '',
    envelope.aggregateId || '',
    envelope.aggregateRevision ?? '',
    payloadHash,
    ts,
  ].join(':');
  return createHmac('sha256', secret).update(raw).digest('hex');
}

export function verifyCloudEventSignature(envelope: any, secret: string): boolean {
  if (!envelope?.eventSignature || typeof envelope.eventSignature !== 'string') {
    return false;
  }
  const expected = computeCloudEventSignature(envelope, secret);
  try {
    return timingSafeEqual(Buffer.from(envelope.eventSignature), Buffer.from(expected));
  } catch {
    return false;
  }
}

export function formatCanonicalServiceSource(identityName?: string): string {
  const raw = (identityName || '').trim();
  if (!raw) {
    throw new Error('SERVICE_IDENTITY is required for OutboxService (cannot default to servicehub.internal).');
  }
  return raw.startsWith('urn:servicehub:') ? raw : `urn:servicehub:${raw}`;
}

@Injectable()
export class OutboxService implements IOutboxService {
  private readonly logger = new Logger(OutboxService.name);
  private readonly hmacSecret: string;

  constructor(
    private readonly configService: ConfigService,
    @Optional() @Inject(SERVICE_IDENTITY) private readonly identity?: ServiceIdentity,
  ) {
    if (!this.identity?.name?.trim() || !this.identity.secret?.trim()) {
      throw new Error('SERVICE_IDENTITY with a per-service signing secret is required for OutboxService.');
    }
    this.hmacSecret = this.identity.secret;
  }

  getHmacSecret(): string {
    return this.hmacSecret;
  }

  getServiceSource(): string {
    if (this.identity?.name) {
      return formatCanonicalServiceSource(this.identity.name);
    }
    throw new Error('SERVICE_IDENTITY must be injected into OutboxService.');
  }

  /**
   * Computes row integrity HMAC to guard against out-of-band DB tampering.
   */
  computeSignature(
    messageType: string,
    aggregateId: string,
    aggregateRevision: number | null | undefined,
    payloadHash: string,
    occurredAt: Date | string,
  ): string {
    return this.computeSignatureWithSecret(
      messageType,
      aggregateId,
      aggregateRevision,
      payloadHash,
      occurredAt,
      this.hmacSecret,
    );
  }

  private computeSignatureWithSecret(
    messageType: string,
    aggregateId: string,
    aggregateRevision: number | null | undefined,
    payloadHash: string,
    occurredAt: Date | string,
    secret: string,
  ): string {
    const occurredAtIso =
      typeof occurredAt === 'string'
        ? new Date(occurredAt).toISOString()
        : occurredAt.toISOString();
    const raw = `${messageType}:${aggregateId}:${aggregateRevision ?? 0}:${payloadHash}:${occurredAtIso}`;
    return createHmac('sha256', secret).update(raw).digest('hex');
  }

  verifySignature(row: OutboxMessageRow): boolean {
    if (!row.rowSignature) return false;
    const messageType = row.messageType || row.eventType || '';
    const payloadJson =
      typeof row.payload === 'string' ? row.payload : canonicalizeJson(row.payload);
    const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
    const sourceToken = String(row.source || this.getServiceSource())
      .replace(/^urn:servicehub:/i, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .toUpperCase();
    const keyId = this.configService.get<string>(`HMAC_SIGNING_KEY_ID_${sourceToken}`) || this.configService.get<string>('OUTBOX_HMAC_KEY_ID') || 'DEFAULT';
    const sourceOwnedSecrets = [
      this.identity.secret,
      this.configService.get<string>(`HMAC_KEY_${sourceToken}_${keyId.replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase()}`),
      this.configService.get<string>(`HMAC_PREVIOUS_KEY_${sourceToken}`),
      this.configService.get<string>(`HMAC_SECRET_${sourceToken}`),
      this.configService.get<string>(`${sourceToken}_SECRET`),
    ];
    const legacySharedSecrets = isLegacyEventCompatibilityRemoved()
      ? []
      : [
      this.configService.get<string>('OUTBOX_HMAC_SECRET'),
      this.configService.get<string>('OUTBOX_HMAC_PREVIOUS_SECRET'),
      this.configService.get<string>('HMAC_SECRET'),
      this.configService.get<string>('API_GATEWAY_SECRET'),
      ];
    const candidateSecrets = [...sourceOwnedSecrets, ...legacySharedSecrets]
      .filter((value): value is string => Boolean(value?.trim()));
    const uniqueSecrets = [...new Set(candidateSecrets)];
    return uniqueSecrets.some((secret) => {
      const expected = this.computeSignatureWithSecret(
        messageType,
        row.aggregateId,
        row.aggregateRevision ?? 0,
        payloadHash,
        new Date(row.occurredAt),
        secret,
      );
      try {
        return timingSafeEqual(Buffer.from(row.rowSignature!), Buffer.from(expected));
      } catch {
        return false;
      }
    });
  }

  private async allocateStreamSequence(
    tx: PrismaTxLike,
    aggregateType: string,
    aggregateId: string,
    streamName?: string | null,
  ): Promise<bigint | null> {
    if (!streamName) {
      return null;
    }
    if (typeof tx.$queryRaw === 'function') {
      const rows = await tx.$queryRaw<Array<{ last_sequence: bigint | string | number }>>`
        INSERT INTO aggregate_stream_sequence (aggregate_type, aggregate_id, stream_name, last_sequence, updated_at)
        VALUES (${aggregateType}, ${aggregateId}::uuid, ${streamName}, 1, NOW())
        ON CONFLICT (aggregate_type, aggregate_id, stream_name)
        DO UPDATE SET
          last_sequence = aggregate_stream_sequence.last_sequence + 1,
          updated_at = NOW()
        RETURNING last_sequence;
      `;
      const seqVal = rows?.[0]?.last_sequence;
      if (seqVal !== undefined && seqVal !== null) {
        return BigInt(seqVal);
      }
    }
    if (tx.aggregateStreamSequence?.upsert) {
      const upserted = await tx.aggregateStreamSequence.upsert({
        where: {
          aggregateType_aggregateId_streamName: {
            aggregateType,
            aggregateId,
            streamName,
          },
        },
        create: {
          aggregateType,
          aggregateId,
          streamName,
          lastSequence: 1n,
        },
        update: {
          lastSequence: { increment: 1n },
        },
      });
      return BigInt(upserted.lastSequence);
    }
    throw new Error('Cannot allocate streamSequence: transaction does not support $queryRaw or aggregateStreamSequence.');
  }

  /**
   * Canonical C2 API: Enqueue a Durable Domain Event inside local TX.
   */
  async enqueueEvent<T>(
    tx: PrismaTxLike,
    params: EnqueueEventInput<T>,
  ): Promise<{ id: string; streamSequence: bigint | null }> {
    const now = new Date();
    const id = randomUUID();
    const source = this.getServiceSource();
    const orderingKey = deriveOrderingKey(params.aggregateType, params.aggregateId);
    const streamName = params.streamName || null;
    const streamSequence = await this.allocateStreamSequence(
      tx,
      params.aggregateType,
      params.aggregateId,
      streamName,
    );
    const traceCtx = getActiveTraceContext();
    const payloadJson = canonicalizeJson(params.payload ?? {});
    const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
    const rowSignature = this.computeSignature(
      params.eventType,
      params.aggregateId,
      params.aggregateRevision,
      payloadHash,
      now,
    );

    const created = await tx.outboxMessage.create({
      data: {
        id,
        messageKind: 'EVENT',
        messageType: params.eventType,
        targetService: null,
        source,
        subject: params.subject ?? null,
        orderingKey,
        aggregateType: params.aggregateType,
        aggregateId: params.aggregateId,
        aggregateRevision: params.aggregateRevision,
        streamName,
        streamSequence,
        idempotencyKey: params.idempotencyKey ?? null,
        payload: params.payload as any,
        rowSignature,
        correlationId: params.correlationId,
        causationId: params.causationId ?? null,
        traceparent: traceCtx.traceparent,
        sagaId: params.sagaId ?? null,
        providerId: params.providerId ?? null,
        status: 'PENDING',
        claimGeneration: 0n,
        publishAttemptCount: 0,
        nextAttemptAt: now,
        occurredAt: now,
      },
    });

    return {
      id: created.id || id,
      streamSequence,
    };
  }

  /**
   * Canonical C2 API: Enqueue a Durable Integration Command inside local TX.
   * Validates contract profile (STANDARD vs SAGA_REPLY), strictOrder, and D-13 idempotencyKey length.
   */
  async enqueueCommand<T>(
    tx: PrismaTxLike,
    params: EnqueueCommandInput<T>,
  ): Promise<{ id: string; streamSequence: bigint | null }> {
    const contract = resolveCommandContract(params.commandType);
    if (contract.targetService !== params.targetService) {
      throw new Error(
        `COMMAND_TARGET_MISMATCH: "${params.commandType}" belongs to "${contract.targetService}", got "${params.targetService}".`,
      );
    }
    if (!params.idempotencyKey || params.idempotencyKey.length > 128) {
      throw new Error(
        `INVALID_COMMAND_IDEMPOTENCY_KEY: non-null key <= 128 chars required for "${params.commandType}".`,
      );
    }
    if (contract.strictOrder && !params.streamName) {
      throw new Error(
        `STRICT_ORDER_STREAM_REQUIRED: command "${params.commandType}" requires non-null streamName.`,
      );
    }
    if (contract.requiresExpiresAt && !params.expiresAt) {
      throw new Error(
        `COMMAND_EXPIRES_AT_REQUIRED: command "${params.commandType}" requires expiresAt.`,
      );
    }
    if (contract.profile === 'SAGA_REPLY') {
      if (!params.sagaId || !params.causationId || !params.replyCorrelationId || !params.expiresAt) {
        throw new Error(
          `SAGA_REPLY_FIELDS_MISSING: "${params.commandType}" requires sagaId, causationId, replyCorrelationId, and expiresAt.`,
        );
      }
    }

    const payloadObj = (params.payload || {}) as Record<string, unknown>;
    for (const requiredField of contract.requiredFields) {
      if (payloadObj[requiredField] === undefined || payloadObj[requiredField] === null) {
        throw new Error(
          `COMMAND_PAYLOAD_FIELD_MISSING: "${params.commandType}" requires payload.${requiredField}.`,
        );
      }
    }

    const now = new Date();
    const source = this.getServiceSource();
    const orderingKey = deriveOrderingKey(params.aggregateType, params.aggregateId);
    const streamName = params.streamName || null;
    const streamSequence = await this.allocateStreamSequence(
      tx,
      params.aggregateType,
      params.aggregateId,
      streamName,
    );
    const traceCtx = getActiveTraceContext();
    const payloadJson = canonicalizeJson(params.payload ?? {});
    const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
    const rowSignature = this.computeSignature(
      params.commandType,
      params.aggregateId,
      params.aggregateRevision ?? null,
      payloadHash,
      now,
    );

    const created = await tx.outboxMessage.create({
      data: {
        id: params.commandId,
        messageKind: 'COMMAND',
        messageType: params.commandType,
        targetService: params.targetService,
        source,
        subject: params.subject ?? null,
        orderingKey,
        aggregateType: params.aggregateType,
        aggregateId: params.aggregateId,
        aggregateRevision: params.aggregateRevision ?? null,
        streamName,
        streamSequence,
        idempotencyKey: params.idempotencyKey,
        payload: params.payload as any,
        rowSignature,
        correlationId: params.correlationId,
        causationId: params.causationId ?? null,
        traceparent: traceCtx.traceparent,
        sagaId: params.sagaId ?? null,
        requestJobId: params.requestJobId ?? null,
        replyCorrelationId: params.replyCorrelationId ?? null,
        expiresAt: params.expiresAt ?? null,
        status: 'PENDING',
        claimGeneration: 0n,
        publishAttemptCount: 0,
        nextAttemptAt: now,
        occurredAt: now,
      },
    });

    return {
      id: created.id || params.commandId,
      streamSequence,
    };
  }

  /**
   * Transitional helper for existing callers during C2 -> Wave 3 rollout.
   * Uses canonical C2 columns (`messageKind`, `messageType`, etc.) and SERVICE_IDENTITY when injected.
   */
  async publishLocal(
    tx: any,
    options: PublishOutboxOptions,
  ): Promise<OutboxMessageRow> {
    const now = new Date();
    const revision = options.aggregateRevision ?? 1;
    const subject =
      options.subject ||
      (typeof options.payload?.executionId === 'string' && options.payload.executionId) ||
      options.aggregateId;

    const existing = await tx.outboxMessage.findFirst({
      where: {
        messageKind: 'EVENT',
        messageType: options.eventType,
        aggregateId: options.aggregateId,
        aggregateRevision: revision,
        ...(options.subject || options.payload?.executionId ? { subject } : {}),
      },
    });
    if (existing) {
      return existing;
    }

    const resolvedSource = this.getServiceSource();
    if (options.source && options.source !== resolvedSource) {
      throw new Error(`OUTBOX_SOURCE_OVERRIDE_REJECTED: producer source is owned by SERVICE_IDENTITY (${resolvedSource}).`);
    }

    const streamName = options.streamName || null;
    const streamSequence = await this.allocateStreamSequence(
      tx,
      options.aggregateType,
      options.aggregateId,
      streamName,
    );
    const traceCtx = getActiveTraceContext();
    const payloadJson =
      typeof options.payload === 'string'
        ? options.payload
        : canonicalizeJson(options.payload);
    const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
    const rowSignature = this.computeSignature(
      options.eventType,
      options.aggregateId,
      revision,
      payloadHash,
      now,
    );

    const data = {
      id: randomUUID(),
      messageKind: 'EVENT',
      messageType: options.eventType,
      source: resolvedSource,
      subject,
      orderingKey: options.orderingKey ? String(options.orderingKey) : options.aggregateId,
      aggregateType: options.aggregateType,
      aggregateId: options.aggregateId,
      aggregateRevision: revision,
      streamName,
      streamSequence,
      idempotencyKey: options.idempotencyKey ?? null,
      payload: options.payload,
      rowSignature,
      status: 'PENDING',
      publishAttemptCount: 0,
      nextAttemptAt: now,
      correlationId: options.correlationId || randomUUID(),
      causationId: options.causationId ?? null,
      traceparent: traceCtx.traceparent,
      sagaId: options.sagaId ?? null,
      providerId: options.providerId ?? null,
      occurredAt: now,
    };

    return tx.outboxMessage.create({ data });
  }
}
