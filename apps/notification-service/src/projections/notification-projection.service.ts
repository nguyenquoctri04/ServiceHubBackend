import { Injectable } from '@nestjs/common';
import {
  canonicalProjectionHash,
  compareShadowBuckets,
  DegradedMeta,
  extractCloudEventMetadata,
  InboxService,
  ProjectionCheckpointService,
  runCursorBackfill,
  runShadowRebuild,
  ShadowCompareBucket,
  ShadowCompareDiff,
  shouldApplyProjectionRevision,
  toBigIntRevision,
} from '@app/common';
import { PrismaService } from '../prisma/prisma.service';

export const NOTIFICATION_PROJECTION_NAME = 'notification_recipient_projection';
const NOTIFICATION_PROJECTION_CONSUMER = 'notification-projection-consumer';

@Injectable()
export class NotificationProjectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly checkpointService: ProjectionCheckpointService,
  ) {}

  async handleUserDisplaySynced(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      identityId?: string;
      id?: string;
      providerId?: string | null;
      fullName?: string;
      status?: string;
      piiErasedAt?: string | null;
      isDeleted?: boolean;
      updatedAt?: string;
    }>(envelope, { aggregateType: 'Identity' });

    const identityId = meta.data.identityId || meta.data.id || meta.aggregateId;
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: NOTIFICATION_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: identityId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        const existing = await tx.notificationRecipientProjection.findUnique({
          where: { identityId },
          select: { sourceRevision: true, piiErasedAt: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const erasedAt = existing?.piiErasedAt ?? (meta.data.piiErasedAt ? new Date(meta.data.piiErasedAt) : null);
        const isErased = Boolean(erasedAt);
        const sourceUpdatedAt = meta.data.updatedAt ? new Date(meta.data.updatedAt) : meta.occurredAt;

        // D-06 Option A: store ONLY identityId, providerId, fullName, status, piiErasedAt
        // (NEVER store contactEmail or roleCode in NotificationRecipientProjection)
        await tx.notificationRecipientProjection.upsert({
          where: { identityId },
          create: {
            identityId,
            providerId: meta.data.providerId ?? null,
            fullName: isErased ? 'Deleted User' : meta.data.fullName || 'Người dùng',
            status: isErased ? 'INACTIVE' : meta.data.status || 'ACTIVE',
            piiErasedAt: erasedAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted || isErased),
          },
          update: {
            ...(meta.data.providerId !== undefined ? { providerId: meta.data.providerId } : {}),
            fullName: isErased ? 'Deleted User' : meta.data.fullName || 'Người dùng',
            status: isErased ? 'INACTIVE' : meta.data.status || 'ACTIVE',
            piiErasedAt: erasedAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted || isErased),
          },
        });
        return true;
      },
    });
  }

  async handleProviderSynced(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      providerId?: string;
      id?: string;
      identityId?: string;
      providerName?: string;
      status?: string;
      isDeleted?: boolean;
      updatedAt?: string;
    }>(envelope, { aggregateType: 'Provider' });

    const providerId = meta.data.providerId || meta.data.id || meta.aggregateId;
    const identityId = meta.data.identityId;
    if (!identityId) {
      return { duplicate: false, applied: false };
    }

    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: NOTIFICATION_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: identityId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        const existing = await tx.notificationRecipientProjection.findUnique({
          where: { identityId },
          select: { sourceRevision: true, piiErasedAt: true, fullName: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const sourceUpdatedAt = meta.data.updatedAt ? new Date(meta.data.updatedAt) : meta.occurredAt;
        const isErased = Boolean(existing?.piiErasedAt);

        await tx.notificationRecipientProjection.upsert({
          where: { identityId },
          create: {
            identityId,
            providerId,
            fullName: isErased ? 'Deleted User' : meta.data.providerName || 'Nhà cung cấp',
            status: meta.data.status || 'ACTIVE',
            piiErasedAt: null,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted),
          },
          update: {
            providerId,
            ...(existing?.fullName ? {} : { fullName: meta.data.providerName || 'Nhà cung cấp' }),
            ...(meta.data.status !== undefined ? { status: meta.data.status } : {}),
            sourceUpdatedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
          },
        });
        return true;
      },
    });
  }

  async handlePiiErased(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      identityId?: string;
      erasedAt?: string;
    }>(envelope, { aggregateType: 'Identity' });

    const identityId = meta.data.identityId || meta.aggregateId;
    const erasedAt = meta.data.erasedAt ? new Date(meta.data.erasedAt) : meta.occurredAt;

    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: NOTIFICATION_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: identityId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        const existing = await tx.notificationRecipientProjection.findUnique({
          where: { identityId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        await tx.notificationRecipientProjection.upsert({
          where: { identityId },
          create: {
            identityId,
            providerId: null,
            fullName: 'Deleted User',
            status: 'INACTIVE',
            piiErasedAt: erasedAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: erasedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: true,
          },
          update: {
            fullName: 'Deleted User',
            status: 'INACTIVE',
            piiErasedAt: erasedAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: erasedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: true,
          },
        });
        return true;
      },
    });
  }

  async backfillRecipientSnapshots(
    fetchBatch: (cursor: string | null, limit: number) => Promise<Array<any>>,
    snapshotId?: string,
  ) {
    return runCursorBackfill({
      prisma: this.prisma,
      checkpointService: this.checkpointService,
      projectionName: NOTIFICATION_PROJECTION_NAME,
      sourceService: 'identity-service',
      snapshotId,
      fetchBatch,
      applyBatch: async (rows) => {
        let applied = 0;
        for (const row of rows) {
          const incomingRev = toBigIntRevision(row.revision);
          const existing = await this.prisma.notificationRecipientProjection.findUnique({
            where: { identityId: row.id },
            select: { sourceRevision: true, piiErasedAt: true },
          });
          if (!shouldApplyProjectionRevision(existing?.sourceRevision, incomingRev)) continue;
          const erasedAt = existing?.piiErasedAt ?? row.piiErasedAt ?? null;
          const erased = Boolean(erasedAt || row.isDeleted);

          await this.prisma.notificationRecipientProjection.upsert({
            where: { identityId: row.id },
            create: {
              identityId: row.id,
              providerId: row.providerId ?? null,
              fullName: erased ? 'Deleted User' : row.fullName || 'Người dùng',
              status: erased ? 'INACTIVE' : row.status || 'ACTIVE',
              piiErasedAt: erasedAt,
              sourceRevision: incomingRev,
              sourceUpdatedAt: row.updatedAt ?? new Date(),
              lastEventId: `backfill:${snapshotId || 'snapshot'}`,
              syncedAt: new Date(),
              isDeleted: erased,
            },
            update: {
              providerId: row.providerId ?? null,
              fullName: erased ? 'Deleted User' : row.fullName || 'Người dùng',
              status: erased ? 'INACTIVE' : row.status || 'ACTIVE',
              piiErasedAt: erasedAt,
              sourceRevision: incomingRev,
              sourceUpdatedAt: row.updatedAt ?? new Date(),
              lastEventId: `backfill:${snapshotId || 'snapshot'}`,
              syncedAt: new Date(),
              isDeleted: erased,
            },
          });
          applied++;
        }
        return applied;
      },
    });
  }

  async reconcileRecipientProjection(
    sourceBuckets: ReadonlyArray<ShadowCompareBucket>,
  ): Promise<ShadowCompareDiff> {
    const localRows = await this.prisma.notificationRecipientProjection.findMany({
      select: {
        identityId: true,
        providerId: true,
        fullName: true,
        status: true,
        sourceRevision: true,
        isDeleted: true,
      },
    });
    const localBuckets: ShadowCompareBucket[] = localRows.map((r) => ({
      id: r.identityId,
      sourceRevision: r.sourceRevision,
      canonicalDataHash: canonicalProjectionHash({
        providerId: r.providerId ?? null,
        fullName: r.fullName,
        status: r.status,
      }),
      isDeleted: r.isDeleted,
    }));
    const diff = compareShadowBuckets(sourceBuckets, localBuckets);
    await this.checkpointService.recordReconciliation(
      this.prisma,
      NOTIFICATION_PROJECTION_NAME,
      diff.driftCount,
    );
    return diff;
  }

  async rebuildRecipientProjection(
    fetchBatch: (cursor: string | null, limit: number) => Promise<Array<any>>,
  ) {
    const staged: any[] = [];
    return runShadowRebuild({
      prisma: this.prisma,
      checkpointService: this.checkpointService,
      projectionName: NOTIFICATION_PROJECTION_NAME,
      sourceService: 'identity-service',
      prepareShadow: async () => {
        staged.length = 0;
      },
      fetchBatch,
      applyToShadow: async (rows) => {
        for (const row of rows) {
          const erased = Boolean(row.piiErasedAt || row.isDeleted);
          staged.push({
            identityId: row.id,
            providerId: row.providerId ?? null,
            fullName: erased ? 'Deleted User' : row.fullName || 'Người dùng',
            status: erased ? 'INACTIVE' : row.status || 'ACTIVE',
            piiErasedAt: row.piiErasedAt ?? null,
            sourceRevision: toBigIntRevision(row.revision),
            sourceUpdatedAt: row.updatedAt ?? new Date(),
            lastEventId: 'shadow-rebuild',
            syncedAt: new Date(),
            isDeleted: erased,
          });
        }
        return rows.length;
      },
      swapShadow: async () => {
        await this.prisma.$transaction(async (tx) => {
          await tx.notificationRecipientProjection.deleteMany({});
          for (const item of staged) {
            await tx.notificationRecipientProjection.create({ data: item });
          }
        });
      },
    });
  }

  async isProjectionReady(): Promise<boolean> {
    const cp = await this.checkpointService.getCheckpoint(this.prisma, NOTIFICATION_PROJECTION_NAME);
    return cp?.status === 'COMPLETED';
  }

  async getRecipientDisplayNamesFromProjection(identityIds: string[]): Promise<{
    data: Array<{ identityId: string; fullName: string }>;
    _meta?: DegradedMeta;
  }> {
    if (identityIds.length === 0) return { data: [] };
    const [rows, _meta] = await Promise.all([
      this.prisma.notificationRecipientProjection.findMany({
        where: { identityId: { in: identityIds } },
        select: { identityId: true, fullName: true },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: NOTIFICATION_PROJECTION_NAME,
        dependencyName: 'notification-recipient-projection',
      }),
    ]);
    return { data: rows, ...(_meta ? { _meta } : {}) };
  }

  async getIdentityIdByProviderIdFromProjection(providerId: string): Promise<string | null> {
    if (!providerId) return null;
    const row = await this.prisma.notificationRecipientProjection.findFirst({
      where: { providerId, isDeleted: false },
      select: { identityId: true },
    });
    return row?.identityId ?? null;
  }

  async getActiveRecipientIdsFromProjection(identityIds: string[]): Promise<string[]> {
    if (!identityIds.length) return [];
    const rows = await this.prisma.notificationRecipientProjection.findMany({
      where: {
        identityId: { in: identityIds },
        status: 'ACTIVE',
        isDeleted: false,
      },
      select: { identityId: true },
    });
    return rows.map((r) => r.identityId);
  }
}
