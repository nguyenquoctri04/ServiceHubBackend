import { createHash } from 'crypto';
import { canonicalJson, parseStreamSequence } from '../contracts/envelope.types';
import {
  ExtractedCloudEventMetadata,
  ShadowCompareBucket,
  ShadowCompareDiff,
} from './projection.types';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function toBigIntRevision(
  value: bigint | number | string | null | undefined,
  fallback = 1n,
): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  return fallback;
}

export function canonicalProjectionHash(value: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(value ?? {}))
    .digest('hex');
}

/**
 * Monotonic Revision Guard: returns true only when incoming revision is strictly
 * greater than the stored sourceRevision (never regressing live updates during backfill).
 */
export function shouldApplyProjectionRevision(
  existingRevision: bigint | number | string | null | undefined,
  incomingRevision: bigint | number | string,
): boolean {
  if (existingRevision === null || existingRevision === undefined) {
    return true;
  }
  return toBigIntRevision(incomingRevision, 0n) > toBigIntRevision(existingRevision, 0n);
}

/**
 * Dual-reads CloudEvents 1.0 lowercase (C2+) and legacy camelCase EventEnvelope
 * into a single canonical structure for Atomic Inbox + Projection handlers.
 */
export function extractCloudEventMetadata<T = any>(
  envelope: any,
  defaults?: {
    aggregateType?: string;
    aggregateId?: string;
  },
): ExtractedCloudEventMetadata<T> {
  const data = (envelope?.data !== undefined ? envelope.data : envelope?.payload ?? {}) as T;
  const messageType = String(envelope?.type || envelope?.eventType || '');
  const source = String(envelope?.source || 'urn:servicehub:unknown-service');
  const messageId = String(envelope?.id || '');
  const aggregateType = String(
    envelope?.aggregatetype || envelope?.aggregateType || defaults?.aggregateType || 'Aggregate',
  );
  const rawAggregateId = String(
    envelope?.aggregateid ||
      envelope?.aggregateId ||
      defaults?.aggregateId ||
      (data as any)?.contractId ||
      (data as any)?.id ||
      messageId,
  );
  if (!UUID_REGEX.test(rawAggregateId)) {
    throw new Error(
      `INVALID_PROJECTION_AGGREGATE_ID: Expected UUID aggregateId for ${messageType} (got "${rawAggregateId}").`,
    );
  }

  const aggregateRevision = toBigIntRevision(
    envelope?.aggregaterevision ?? envelope?.aggregateRevision ?? 1,
    1n,
  );
  const streamName = envelope?.streamname ?? envelope?.streamName ?? null;
  const rawSeq = envelope?.streamsequence ?? envelope?.streamSequence ?? null;
  let streamSequence: bigint | null = null;
  if (streamName && rawSeq !== null && rawSeq !== undefined) {
    streamSequence =
      typeof rawSeq === 'bigint' ? rawSeq : parseStreamSequence(String(rawSeq));
  }

  const rawTime = envelope?.time || envelope?.occurredAt || envelope?.timestamp;
  const parsedTime = rawTime ? new Date(rawTime) : new Date();
  const occurredAt = Number.isNaN(parsedTime.getTime()) ? new Date() : parsedTime;

  return {
    messageId,
    source,
    messageType,
    messageKind: 'EVENT',
    aggregateType,
    aggregateId: rawAggregateId,
    aggregateRevision,
    streamName,
    streamSequence,
    occurredAt,
    data,
    payloadHash: canonicalProjectionHash(data),
  };
}

/**
 * Compares source snapshot buckets vs local projection buckets on
 * (id, sourceRevision, canonicalDataHash, isDeleted) for drift detection.
 */
export function compareShadowBuckets(
  sourceBuckets: ReadonlyArray<ShadowCompareBucket>,
  projectionBuckets: ReadonlyArray<ShadowCompareBucket>,
): ShadowCompareDiff {
  const projMap = new Map(projectionBuckets.map((row) => [row.id, row] as const));
  const sourceIds = new Set<string>();

  const missingIds: string[] = [];
  const staleIds: string[] = [];
  const driftedIds: string[] = [];
  let matchedCount = 0;

  for (const src of sourceBuckets) {
    sourceIds.add(src.id);
    const proj = projMap.get(src.id);
    if (!proj) {
      missingIds.push(src.id);
      continue;
    }

    if (proj.sourceRevision < src.sourceRevision) {
      staleIds.push(src.id);
      continue;
    }

    if (
      proj.sourceRevision === src.sourceRevision &&
      (proj.canonicalDataHash !== src.canonicalDataHash ||
        Boolean(proj.isDeleted) !== Boolean(src.isDeleted))
    ) {
      driftedIds.push(src.id);
      continue;
    }

    matchedCount++;
  }

  const extraIds: string[] = [];
  for (const proj of projectionBuckets) {
    if (!sourceIds.has(proj.id) && !proj.isDeleted) {
      extraIds.push(proj.id);
    }
  }

  const driftCount = missingIds.length + staleIds.length + driftedIds.length + extraIds.length;
  return {
    matchedCount,
    missingIds,
    staleIds,
    driftedIds,
    extraIds,
    driftCount,
  };
}

export type CqrsReadMode = 'LEGACY' | 'SHADOW_COMPARE' | 'PROJECTION_PRIMARY';

export interface CqrsCutoverConfig {
  readMode: CqrsReadMode;
  degradedFallbackEnabled: boolean;
}

/**
 * Wave 6 Cutover / Rollback Feature Flag reader.
 * Defaults safely to SHADOW_COMPARE when projection tables exist or LEGACY when overridden.
 */
export function getCqrsCutoverConfig(env: Record<string, string | undefined> = process.env): CqrsCutoverConfig {
  const raw = String(env.CQRS_READ_MODE || 'PROJECTION_PRIMARY').trim().toUpperCase();
  const readMode: CqrsReadMode =
    raw === 'LEGACY' || raw === 'SHADOW_COMPARE' || raw === 'PROJECTION_PRIMARY'
      ? raw
      : 'PROJECTION_PRIMARY';
  const degradedFallbackEnabled = env.CQRS_DEGRADED_FALLBACK !== 'false';
  return {
    readMode,
    degradedFallbackEnabled,
  };
}
