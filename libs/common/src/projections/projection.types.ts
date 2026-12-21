import type { DegradedMeta } from '../contracts/error-taxonomy.types';

export type ProjectionSyncStatus = 'IDLE' | 'RUNNING' | 'COMPLETED' | 'FAILED';

export interface ProjectionSyncCheckpointRecord {
  projectionName: string;
  sourceService: string;
  snapshotId: string | null;
  snapshotStartedAt: Date | null;
  snapshotCompletedAt: Date | null;
  snapshotCursor: string | null;
  status: ProjectionSyncStatus | string;
  lastReconciledAt: Date | null;
  lastDriftCount: number;
  projectionSchemaVersion: number;
  updatedAt: Date;
}

export interface ShadowCompareBucket {
  id: string;
  sourceRevision: bigint;
  canonicalDataHash: string;
  isDeleted?: boolean;
}

export interface ShadowCompareDiff {
  matchedCount: number;
  missingIds: string[];
  staleIds: string[];
  driftedIds: string[];
  extraIds: string[];
  driftCount: number;
}

export interface ExtractedCloudEventMetadata<T = any> {
  messageId: string;
  source: string;
  messageType: string;
  messageKind: 'EVENT' | 'COMMAND';
  aggregateType: string;
  aggregateId: string;
  aggregateRevision: bigint;
  streamName: string | null;
  streamSequence: bigint | null;
  occurredAt: Date;
  data: T;
  payloadHash: string;
}

export interface ProjectionReadEnvelope<T> {
  data: T;
  _meta?: DegradedMeta;
}
