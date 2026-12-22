export type OutboxMessageStatus =
  | 'PENDING'
  | 'PUBLISHING'
  | 'PUBLISHED'
  | 'RETRY_WAIT'
  | 'EXPIRED'
  | 'QUARANTINED'
  | 'SKIPPED_WITH_SNAPSHOT_REBUILD';

export interface OutboxMessageRow {
  id: string;
  messageKind: 'EVENT' | 'COMMAND';
  messageType: string;
  targetService?: string | null;
  source: string;
  subject?: string | null;
  orderingKey: string;
  aggregateType: string;
  aggregateId: string;
  aggregateRevision?: number | null;
  streamName?: string | null;
  streamSequence?: bigint | string | null;
  idempotencyKey?: string | null;
  payload: any;
  rowSignature?: string | null;
  correlationId: string;
  causationId?: string | null;
  traceparent?: string | null;
  sagaId?: string | null;
  providerId?: string | null;
  requestJobId?: string | null;
  replyCorrelationId?: string | null;
  expiresAt?: Date | string | null;
  status: OutboxMessageStatus | string;
  quarantineReason?: string | null;
  claimedBy?: string | null;
  claimGeneration?: bigint | number;
  leaseUntil?: Date | null;
  publishAttemptCount: number;
  nextAttemptAt: Date;
  lastAttemptAt?: Date | null;
  lastPublishAttemptId?: string | null;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  occurredAt: Date;
  publishedAt?: Date | null;
  // Legacy optional aliases for transitional callers/tests
  specVersion?: string;
  eventType?: string;
  attemptCount?: number;
  maxAttempts?: number;
}

export interface PublishOutboxOptions<T = any> {
  eventType: string;
  source?: string;
  subject?: string | null;
  orderingKey?: string;
  aggregateType: string;
  aggregateId: string;
  aggregateRevision?: number;
  streamName?: string | null;
  idempotencyKey?: string | null;
  payload: T;
  correlationId?: string;
  causationId?: string | null;
  providerId?: string | null;
  sagaId?: string | null;
}

export interface InboxClaimOptions {
  consumerName: string;
  eventId: string;
  eventType: string;
  producer?: string;
  orderingKey?: string;
  aggregateType?: string;
  aggregateId?: string;
  payloadHash?: string;
  messageKind?: 'EVENT' | 'COMMAND';
  streamName?: string | null;
  streamSequence?: bigint | null;
}

export interface EventEnvelope<T = any> {
  id: string;
  specVersion?: string;
  specversion?: '1.0';
  eventType?: string;
  type?: string;
  source: string;
  subject?: string | null;
  orderingKey?: string;
  orderingkey?: string;
  aggregateType?: string;
  aggregatetype?: string;
  aggregateId?: string;
  aggregateid?: string;
  aggregateRevision?: number;
  aggregaterevision?: number;
  streamName?: string | null;
  streamname?: string | null;
  streamSequence?: string | null;
  streamsequence?: string | null;
  payload?: T;
  data?: T;
  correlationId?: string;
  correlationid?: string;
  causationId?: string | null;
  causationid?: string | null;
  traceparent?: string | null;
  tracestate?: string | null;
  providerId?: string | null;
  providerid?: string | null;
  sagaId?: string | null;
  sagaid?: string | null;
  keyId?: string;
  keyid?: string;
  occurredAt?: string;
  time?: string;
  timestamp?: string;
  eventSignature?: string;
  eventsignature?: string;
}
