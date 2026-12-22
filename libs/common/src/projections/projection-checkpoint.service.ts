import { Injectable } from '@nestjs/common';
import { PrismaClientLike } from '../contracts/envelope.types';
import { DegradedMeta } from '../contracts/error-taxonomy.types';
import { ProjectionSyncCheckpointRecord } from './projection.types';

@Injectable()
export class ProjectionCheckpointService {
  async getCheckpoint(
    prisma: PrismaClientLike,
    projectionName: string,
  ): Promise<ProjectionSyncCheckpointRecord | null> {
    if (!prisma?.projectionSyncCheckpoint?.findUnique) {
      return null;
    }
    return prisma.projectionSyncCheckpoint.findUnique({
      where: { projectionName },
    });
  }

  async startBackfill(
    prisma: PrismaClientLike,
    params: {
      projectionName: string;
      sourceService: string;
      snapshotId: string;
      projectionSchemaVersion?: number;
    },
  ): Promise<ProjectionSyncCheckpointRecord> {
    const now = new Date();
    return prisma.projectionSyncCheckpoint.upsert({
      where: { projectionName: params.projectionName },
      create: {
        projectionName: params.projectionName,
        sourceService: params.sourceService,
        snapshotId: params.snapshotId,
        snapshotStartedAt: now,
        snapshotCompletedAt: null,
        snapshotCursor: null,
        status: 'RUNNING',
        lastDriftCount: 0,
        projectionSchemaVersion: params.projectionSchemaVersion ?? 1,
      },
      update: {
        sourceService: params.sourceService,
        snapshotId: params.snapshotId,
        snapshotStartedAt: now,
        snapshotCompletedAt: null,
        snapshotCursor: null,
        status: 'RUNNING',
        ...(params.projectionSchemaVersion !== undefined
          ? { projectionSchemaVersion: params.projectionSchemaVersion }
          : {}),
      },
    });
  }

  async advanceCursor(
    prisma: PrismaClientLike,
    projectionName: string,
    snapshotCursor: string,
  ): Promise<void> {
    await prisma.projectionSyncCheckpoint.update({
      where: { projectionName },
      data: { snapshotCursor },
    });
  }

  async completeBackfill(
    prisma: PrismaClientLike,
    projectionName: string,
    snapshotCursor?: string | null,
  ): Promise<ProjectionSyncCheckpointRecord> {
    return prisma.projectionSyncCheckpoint.update({
      where: { projectionName },
      data: {
        status: 'COMPLETED',
        snapshotCompletedAt: new Date(),
        ...(snapshotCursor !== undefined ? { snapshotCursor } : {}),
      },
    });
  }

  async failBackfill(
    prisma: PrismaClientLike,
    projectionName: string,
  ): Promise<void> {
    await prisma.projectionSyncCheckpoint.updateMany({
      where: { projectionName },
      data: { status: 'FAILED' },
    });
  }

  async recordReconciliation(
    prisma: PrismaClientLike,
    projectionName: string,
    driftCount: number,
  ): Promise<void> {
    await prisma.projectionSyncCheckpoint.updateMany({
      where: { projectionName },
      data: {
        lastReconciledAt: new Date(),
        lastDriftCount: driftCount,
      },
    });
  }

  async bumpSchemaVersion(
    prisma: PrismaClientLike,
    projectionName: string,
    sourceService = 'unknown-service',
  ): Promise<ProjectionSyncCheckpointRecord> {
    const existing = await this.getCheckpoint(prisma, projectionName);
    if (!existing && typeof prisma.projectionSyncCheckpoint.upsert === 'function') {
      return prisma.projectionSyncCheckpoint.upsert({
        where: { projectionName },
        create: {
          projectionName,
          sourceService,
          status: 'IDLE',
          snapshotCursor: null,
          projectionSchemaVersion: 1,
          lastDriftCount: 0,
        },
        update: {
          projectionSchemaVersion: { increment: 1 },
          status: 'IDLE',
          snapshotCursor: null,
        },
      });
    }
    return prisma.projectionSyncCheckpoint.update({
      where: { projectionName },
      data: {
        projectionSchemaVersion: { increment: 1 },
        status: 'IDLE',
        snapshotCursor: null,
      },
    });
  }

  /**
   * Computes standardized DegradedMeta for CQRS read paths.
   * Returns undefined when the projection is healthy and within staleness SLO.
   */
  async evaluateDegradedMeta(
    prisma: PrismaClientLike,
    params: {
      projectionName: string;
      dependencyName: string;
      maxStaleMs?: number;
    },
  ): Promise<DegradedMeta | undefined> {
    const checkpoint = await this.getCheckpoint(prisma, params.projectionName);
    if (!checkpoint || checkpoint.status === 'IDLE' || checkpoint.status === 'FAILED') {
      return {
        degraded: true,
        stale: true,
        lastSyncedAt: checkpoint?.snapshotCompletedAt?.toISOString() ?? null,
        unavailableDependencies: [params.dependencyName],
        reason: checkpoint ? `PROJECTION_${checkpoint.status}` : 'PROJECTION_UNINITIALIZED',
      };
    }

    if (checkpoint.lastDriftCount > 0) {
      return {
        degraded: true,
        stale: true,
        lastSyncedAt: (checkpoint.lastReconciledAt ?? checkpoint.snapshotCompletedAt)?.toISOString() ?? null,
        unavailableDependencies: [params.dependencyName],
        reason: 'PROJECTION_DRIFT_DETECTED',
      };
    }

    if (params.maxStaleMs && params.maxStaleMs > 0) {
      const refTime = checkpoint.lastReconciledAt ?? checkpoint.snapshotCompletedAt ?? checkpoint.updatedAt;
      if (refTime && Date.now() - refTime.getTime() > params.maxStaleMs) {
        return {
          degraded: true,
          stale: true,
          lastSyncedAt: refTime.toISOString(),
          unavailableDependencies: [params.dependencyName],
          reason: 'PROJECTION_STALE',
        };
      }
    }

    return undefined;
  }
}
