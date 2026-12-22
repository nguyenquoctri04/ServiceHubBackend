import { createHash } from 'crypto';
import type { RmqContext } from '@nestjs/microservices';
import type { OperationOwnerKey } from './amqp-headers.constants';

// ============================================================================
// Canonical Helpers (D-11, D-13, A3)
// ============================================================================

export const DEFAULT_TENANT_SCOPE = '__NONE__' as const;

export function normalizeTenantScope(tenantId?: string | null): string {
  return tenantId && tenantId.trim().length > 0 ? tenantId.trim() : DEFAULT_TENANT_SCOPE;
}

export function deriveOrderingKey(aggregateType: string, aggregateId: string): string {
  return `${aggregateType}:${aggregateId}`;
}

/**
 * RFC 8785 (JSON Canonicalization Scheme - JCS) deterministic serializer.
 * - Sorts object keys lexicographically by UTF-16 code units (standard Array.prototype.sort).
 * - Omits object properties with `undefined` value; converts `undefined` array elements to `null`.
 * - Normalizes `-0` to `0` and rejects non-finite numbers (`NaN`/`Infinity` -> `null` per JSON).
 * - Converts `Date` via `.toJSON()` and respects custom `.toJSON()`.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return 'null';
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'bigint') {
    return JSON.stringify(value.toString(10));
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toJSON());
  }
  if (typeof value === 'object') {
    const maybeToJson = (value as { toJSON?: () => unknown }).toJSON;
    if (typeof maybeToJson === 'function') {
      const converted = maybeToJson.call(value);
      if (converted !== value) {
        return canonicalJson(converted);
      }
    }
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
  }
  return 'null';
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * D-11: Strict parser for PostgreSQL BIGINT decimal string on wire JSON.
 * Blocks '0', negative numbers, decimals, whitespace, or non-digits.
 */
export function parseStreamSequence(value: string): bigint {
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new Error('INVALID_STREAM_SEQUENCE');
  }
  return BigInt(value);
}

export function formatStreamSequence(value: bigint | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const str = typeof value === 'bigint' ? value.toString(10) : String(value);
  if (!/^[1-9][0-9]*$/.test(str)) {
    throw new Error('INVALID_STREAM_SEQUENCE');
  }
  return str;
}

/**
 * D-13: Fixed 71-char command idempotency key (`cmd:v1:{sha256}`) <= VARCHAR(128).
 */
export function deriveCommandIdempotencyKey(params: {
  operationScope: string;
  commandType: string;
  actorId: string;
  tenantScope: string;
  rawKey: string;
}): string {
  return `cmd:v1:${sha256Hex(
    canonicalJson([
      params.operationScope,
      params.commandType,
      params.actorId,
      normalizeTenantScope(params.tenantScope),
      params.rawKey,
    ]),
  )}`;
}

/**
 * D-13: Fixed 72-char saga step command idempotency key (`saga:v1:{sha256}`) <= VARCHAR(128).
 */
export function deriveSagaCommandIdempotencyKey(params: {
  sagaId: string;
  targetService: string;
  commandType: string;
  stepInstanceKey: string;
}): string {
  return `saga:v1:${sha256Hex(
    canonicalJson([
      params.sagaId,
      params.targetService,
      params.commandType,
      params.stepInstanceKey,
    ]),
  )}`;
}

// ============================================================================
// Wire Envelopes (ADR-007)
// ============================================================================

export interface DurableEventEnvelope<T = unknown> {
  specversion: '1.0';
  id: string;
  source: string;
  type: string;
  subject?: string | null;
  time: string;
  datacontenttype: 'application/json';
  correlationid: string;
  causationid?: string | null;
  traceparent?: string | null;
  tracestate?: string | null;
  aggregateid: string;
  aggregatetype: string;
  aggregaterevision: number;
  streamname: string | null;
  streamsequence: string | null;
  orderingkey: string;
  providerid?: string | null;
  sagaid?: string | null;
  keyid: string;
  eventsignature: string;
  expiresat?: string | null;
  data: T;
}

export type CommandContractProfile = 'STANDARD' | 'SAGA_REPLY';

export interface DurableCommandEnvelope<T = unknown> {
  commandId: string;
  commandType: string;
  source: string;
  targetService: string;
  idempotencyKey: string;
  correlationId: string;
  aggregateType: string;
  aggregateId: string;
  orderingKey: string;
  streamName: string | null;
  streamSequence: string | null;
  issuedAt: string;
  causationId?: string | null;
  sagaId?: string | null;
  requestJobId?: string | null;
  replyCorrelationId?: string | null;
  expiresAt?: string | null;
  traceparent?: string | null;
  tracestate?: string | null;
  keyId: string;
  signature: string;
  payload: T;
}

export interface SyncRpcMetaV2 {
  sigVersion: 1 | 2;
  service: string;
  keyId?: string;
  timestamp: number;
  requestId: string;
  pattern: string;
  deadlineEpochMs?: number;
  idempotencyKey?: string;
  traceparent?: string;
  tracestate?: string;
  signature: string;
}

// ============================================================================
// Core Platform Service Interfaces
// ============================================================================

export type PrismaTxLike = Record<string, any>;
export type PrismaClientLike = Record<string, any>;

export interface IReliablePublisher {
  publishDurable(params: {
    exchange: 'servicehub.events' | 'servicehub.commands';
    routingKey: string;
    envelope: DurableEventEnvelope | DurableCommandEnvelope;
    messageKind: 'EVENT' | 'COMMAND';
    publishAttemptId?: string;
    timeoutMs?: number;
  }): Promise<{ publishAttemptId: string; confirmedAt: Date }>;
}

export interface IRmqMessageSettlementService {
  registerQueueAckMode(queueName: string, noAck: boolean): void;
  ackOnce(ctx: RmqContext): boolean;
  nackToDlqOnce(ctx: RmqContext, reason: string): boolean;
  handoffToRetryAndAckOnce(
    ctx: RmqContext,
    retryMeta: {
      attempt: number;
      delayMs: number;
      reason: string;
    },
  ): Promise<boolean>;
}

export interface EnqueueEventInput<T = unknown> {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  aggregateRevision: number;
  streamName?: string | null;
  subject?: string | null;
  correlationId: string;
  causationId?: string | null;
  providerId?: string | null;
  sagaId?: string | null;
  idempotencyKey?: string | null;
  payload: T;
}

export interface EnqueueCommandInput<T = unknown> {
  commandId: string;
  commandType: string;
  targetService: string;
  idempotencyKey: string;
  aggregateType: string;
  aggregateId: string;
  aggregateRevision?: number | null;
  subject?: string | null;
  streamName?: string | null;
  correlationId: string;
  causationId?: string | null;
  sagaId?: string | null;
  requestJobId?: string | null;
  replyCorrelationId?: string | null;
  expiresAt?: Date | null;
  payload: T;
}

export interface IOutboxService {
  enqueueEvent<T>(tx: PrismaTxLike, params: EnqueueEventInput<T>): Promise<{ id: string; streamSequence: bigint | null }>;
  enqueueCommand<T>(tx: PrismaTxLike, params: EnqueueCommandInput<T>): Promise<{ id: string; streamSequence: bigint | null }>;
}

export interface LeasedWorkKey {
  consumerName: string;
  source: string;
  messageId: string;
  claimGeneration: bigint;
}

export interface IInboxService {
  executeAtomic<T>(params: {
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
  }): Promise<{ duplicate: boolean; result?: T }>;

  acceptLeased(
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
  ): Promise<{ duplicate: boolean }>;

  claimLeasedBatch(
    prisma: PrismaClientLike,
    params: {
      consumerName: string;
      workerId: string;
      batchSize: number;
      leaseSeconds: number;
    },
  ): Promise<Array<LeasedWorkKey & { payload?: unknown; durableRef?: string }>>;

  completeLeased(prisma: PrismaClientLike, key: LeasedWorkKey): Promise<boolean>;
  scheduleRetryLeased(
    prisma: PrismaClientLike,
    key: LeasedWorkKey,
    params: { nextRetryAt: Date; lastError: string },
  ): Promise<boolean>;
  failLeased(prisma: PrismaClientLike, key: LeasedWorkKey, lastError: string): Promise<boolean>;
  quarantineLeased(prisma: PrismaClientLike, key: LeasedWorkKey, reason: string): Promise<boolean>;
  markExternalStatus(
    prisma: PrismaClientLike,
    key: LeasedWorkKey,
    status: 'SENDING' | 'SENT' | 'FAILED' | 'UNKNOWN',
    externalRef?: string,
  ): Promise<boolean>;
}

export type IdempotencyStatus = 'IN_PROGRESS' | 'COMPLETED' | 'FAILED_FINAL' | 'UNKNOWN';

export interface IDomainIdempotencyService {
  executeShortAtomicTx<T>(params: {
    prisma: PrismaClientLike;
    scope: string;
    actorId: string;
    tenantId?: string | null;
    key: string;
    requestHash: string;
    ttlSeconds: number;
    lockTimeoutMs?: number;
    handler: (tx: PrismaTxLike) => Promise<{ statusCode: number; body: T; operationId?: string }>;
  }): Promise<{ statusCode: number; body: T; replayed: boolean }>;

  claimExternalOperation(params: {
    prisma: PrismaClientLike;
    scope: string;
    actorId: string;
    tenantId?: string | null;
    key: string;
    requestHash: string;
    ownerToken: string;
    leaseSeconds: number;
    ttlSeconds: number;
  }): Promise<
    | { state: 'CLAIMED'; claimGeneration: bigint }
    | { state: 'COMPLETED'; statusCode: number; body: unknown }
    | { state: 'FAILED_FINAL'; statusCode: number; errorCode: string; body?: unknown }
    | { state: 'IN_PROGRESS'; retryAfterMs: number }
    | { state: 'UNKNOWN'; operationId?: string | null }
  >;

  completeExternalOperation(
    tx: PrismaTxLike,
    params: {
      scope: string;
      actorId: string;
      tenantId?: string | null;
      key: string;
      claimGeneration: bigint;
      statusCode: number;
      body: unknown;
      operationId?: string;
      providerRequestRef?: string;
    },
  ): Promise<boolean>;

  failFinalExternalOperation(
    tx: PrismaTxLike,
    params: {
      scope: string;
      actorId: string;
      tenantId?: string | null;
      key: string;
      claimGeneration: bigint;
      statusCode: number;
      errorCode: string;
      body?: unknown;
    },
  ): Promise<boolean>;

  markUnknownExternalOperation(
    prisma: PrismaClientLike,
    params: {
      scope: string;
      actorId: string;
      tenantId?: string | null;
      key: string;
      claimGeneration: bigint;
      providerRequestRef?: string;
    },
  ): Promise<boolean>;
}

export type RequestJobStatus = 'ACCEPTED' | 'PROCESSING' | 'COMPLETED' | 'FAILED_FINAL' | 'UNKNOWN';

export interface IRequestJobService {
  createAcceptedJobWithCommand<T>(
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
  ): Promise<{ jobId: string; location: string; outboxMessageId: string }>;

  updateJobStatus(
    tx: PrismaTxLike,
    params: {
      jobId: string;
      status: RequestJobStatus;
      sagaId?: string | null;
      resultReference?: string | null;
      lastErrorCode?: string | null;
      terminalAt?: Date | null;
    },
  ): Promise<void>;

  getAuthorizedStatus(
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
  }>;
}

export interface IHmacDurableKeyResolver {
  getSigningKey(source: string): { keyId: string; secret: string };
  getVerificationKey(source: string, keyId: string): string | null;
}

export type RpcReplayPolicyMode = 'FAIL_CLOSED' | 'FAIL_OPEN';

export interface NormalizedEventEnvelope<T = any> {
  id: string;
  eventType: string;
  source: string;
  subject?: string | null;
  orderingKey?: string;
  aggregateType?: string;
  aggregateId?: string;
  aggregateRevision?: number;
  streamName?: string | null;
  streamSequence?: string | null;
  occurredAt?: string;
  correlationId?: string;
  providerId?: string | null;
  sagaId?: string | null;
  payload: T;
}

/**
 * Dual-reads CloudEvents 1.0 lowercase wire envelopes (`type`, `data`, `orderingkey`,
 * `aggregateid`, `aggregatetype`, `aggregaterevision`, `streamname`, `streamsequence`,
 * `time`, `correlationid`, `providerid`, `sagaid`)
 * and legacy camelCase `EventEnvelope` (`eventType`, `payload`, `orderingKey`, ...).
 * Preserves non-UUID `aggregateId` values used in unit tests without throwing.
 */
export function normalizeEventEnvelope<T = any>(raw: any): NormalizedEventEnvelope<T> {
  const payload = (raw?.data !== undefined ? raw.data : raw?.payload ?? {}) as T;
  const eventType = String(raw?.type || raw?.eventType || '');
  const source = String(raw?.source || '');
  const id = String(raw?.id || '');
  const subject = raw?.subject;
  const orderingKey = raw?.orderingkey ?? raw?.orderingKey;
  const aggregateType = raw?.aggregatetype ?? raw?.aggregateType;
  const aggregateId = raw?.aggregateid ?? raw?.aggregateId;
  const rawRev = raw?.aggregaterevision ?? raw?.aggregateRevision;
  const aggregateRevision =
    typeof rawRev === 'number' && Number.isFinite(rawRev) ? rawRev : undefined;
  const streamName = raw?.streamname ?? raw?.streamName;
  const rawStreamSeq = raw?.streamsequence ?? raw?.streamSequence;
  const streamSequence =
    rawStreamSeq === undefined || rawStreamSeq === null ? rawStreamSeq : String(rawStreamSeq);
  const occurredAt = raw?.time ?? raw?.occurredAt ?? raw?.timestamp;
  const correlationId = raw?.correlationid ?? raw?.correlationId;
  const providerId = raw?.providerid ?? raw?.providerId;
  const sagaId = raw?.sagaid ?? raw?.sagaId ?? (payload as any)?.sagaId ?? null;

  return {
    id,
    eventType,
    source,
    ...(subject !== undefined ? { subject } : {}),
    ...(orderingKey !== undefined ? { orderingKey: String(orderingKey) } : {}),
    ...(aggregateType !== undefined ? { aggregateType: String(aggregateType) } : {}),
    ...(aggregateId !== undefined ? { aggregateId: String(aggregateId) } : {}),
    ...(aggregateRevision !== undefined ? { aggregateRevision } : {}),
    ...(streamName !== undefined ? { streamName } : {}),
    ...(streamSequence !== undefined ? { streamSequence } : {}),
    ...(occurredAt !== undefined ? { occurredAt: String(occurredAt) } : {}),
    ...(correlationId !== undefined ? { correlationId: String(correlationId) } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    sagaId,
    payload,
  };
}
