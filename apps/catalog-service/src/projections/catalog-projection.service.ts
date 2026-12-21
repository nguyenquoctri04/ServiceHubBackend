import { Injectable, Logger } from '@nestjs/common';
import {
  canonicalProjectionHash,
  compareShadowBuckets,
  ContractEventPatterns,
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

export const CATALOG_PROJECTION_NAMES = {
  PROVIDER: 'catalog_provider_projection',
  USER_DISPLAY: 'catalog_user_display_projection',
  RESTRICTION: 'catalog_restriction_projection',
  POPULARITY: 'catalog_service_popularity_projection',
} as const;

const CATALOG_PROJECTION_CONSUMER = 'catalog-projection-consumer';

@Injectable()
export class CatalogProjectionService {
  private readonly logger = new Logger(CatalogProjectionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly checkpointService: ProjectionCheckpointService,
  ) {}

  async handleProviderSynced(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      providerId?: string;
      id?: string;
      identityId?: string;
      providerName?: string;
      status?: string;
      logoUrl?: string | null;
      isDeleted?: boolean;
      updatedAt?: string;
    }>(envelope, { aggregateType: 'Provider' });

    const providerId = meta.data.providerId || meta.data.id || meta.aggregateId;
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CATALOG_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: providerId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        const existing = await tx.catalogProviderProjection.findUnique({
          where: { id: providerId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const sourceUpdatedAt = meta.data.updatedAt ? new Date(meta.data.updatedAt) : meta.occurredAt;
        const isDeleted = Boolean(meta.data.isDeleted || meta.data.status === 'DELETED');
        await tx.catalogProviderProjection.upsert({
          where: { id: providerId },
          create: {
            id: providerId,
            identityId: meta.data.identityId || providerId,
            providerName: meta.data.providerName || '',
            status: meta.data.status || 'ACTIVE',
            logoUrl: meta.data.logoUrl ?? null,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted,
          },
          update: {
            ...(meta.data.identityId ? { identityId: meta.data.identityId } : {}),
            ...(meta.data.providerName !== undefined ? { providerName: meta.data.providerName } : {}),
            ...(meta.data.status !== undefined ? { status: meta.data.status } : {}),
            ...(meta.data.logoUrl !== undefined ? { logoUrl: meta.data.logoUrl } : {}),
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted,
          },
        });
        return true;
      },
    });
  }

  async handleUserDisplaySynced(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      identityId?: string;
      id?: string;
      fullName?: string;
      piiErasedAt?: string | null;
      isDeleted?: boolean;
      updatedAt?: string;
    }>(envelope, { aggregateType: 'Identity' });

    const identityId = meta.data.identityId || meta.data.id || meta.aggregateId;
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CATALOG_PROJECTION_CONSUMER,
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
        const existing = await tx.catalogUserDisplayProjection.findUnique({
          where: { id: identityId },
          select: { sourceRevision: true, piiErasedAt: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        // Tombstone guard: once PII is erased, never resurrect fullName from delayed snapshots.
        const erasedAt = existing?.piiErasedAt ?? (meta.data.piiErasedAt ? new Date(meta.data.piiErasedAt) : null);
        const fullName = erasedAt ? 'Deleted User' : meta.data.fullName || 'Người dùng';
        const sourceUpdatedAt = meta.data.updatedAt ? new Date(meta.data.updatedAt) : meta.occurredAt;

        await tx.catalogUserDisplayProjection.upsert({
          where: { id: identityId },
          create: {
            id: identityId,
            fullName,
            piiErasedAt: erasedAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted),
          },
          update: {
            fullName,
            piiErasedAt: erasedAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted),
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
      consumerName: CATALOG_PROJECTION_CONSUMER,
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
        const existing = await tx.catalogUserDisplayProjection.findUnique({
          where: { id: identityId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        await tx.catalogUserDisplayProjection.upsert({
          where: { id: identityId },
          create: {
            id: identityId,
            fullName: 'Deleted User',
            piiErasedAt: erasedAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: erasedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: true,
          },
          update: {
            fullName: 'Deleted User',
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

  async handleRestrictionChanged(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      restrictionId?: string;
      id?: string;
      scopeType?: string;
      providerId?: string | null;
      customerId?: string | null;
      serviceId?: string | null;
      startAt?: string;
      endAt?: string | null;
      isDeleted?: boolean;
      liftedAt?: string;
    }>(envelope, { aggregateType: 'Restriction' });

    const restrictionId = meta.data.restrictionId || meta.data.id || meta.aggregateId;
    const isLifted =
      meta.messageType === ContractEventPatterns.RESTRICTION_LIFTED || Boolean(meta.data.isDeleted);

    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CATALOG_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: restrictionId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        const existing = await tx.catalogRestrictionProjection.findUnique({
          where: { id: restrictionId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const startAt = meta.data.startAt ? new Date(meta.data.startAt) : meta.occurredAt;
        const endAt = isLifted
          ? new Date(meta.data.liftedAt || meta.occurredAt)
          : meta.data.endAt
            ? new Date(meta.data.endAt)
            : null;

        await tx.catalogRestrictionProjection.upsert({
          where: { id: restrictionId },
          create: {
            id: restrictionId,
            scopeType: meta.data.scopeType || 'PLATFORM',
            providerId: meta.data.providerId ?? null,
            customerId: meta.data.customerId ?? null,
            serviceId: meta.data.serviceId ?? null,
            startAt,
            endAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: isLifted,
          },
          update: {
            ...(meta.data.scopeType ? { scopeType: meta.data.scopeType } : {}),
            ...(meta.data.providerId !== undefined ? { providerId: meta.data.providerId } : {}),
            ...(meta.data.customerId !== undefined ? { customerId: meta.data.customerId } : {}),
            ...(meta.data.serviceId !== undefined ? { serviceId: meta.data.serviceId } : {}),
            ...(meta.data.startAt ? { startAt } : {}),
            endAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: isLifted,
          },
        });
        return true;
      },
    });
  }

  /**
   * 2-Table Popularity Projection (CQRS §6.1 / Chaos #11):
   * Tracks per-(contractId, serviceId) `sourceRevision` & `isActive` so multiple
   * contracts mutating the same service compute exact deltas (+1/-1/0) in 1 TX
   * without cross-contract revision overwrites.
   */
  async handleContractLifecycleForPopularity(
    envelope: any,
  ): Promise<{ duplicate: boolean; updatedServices?: number }> {
    const meta = extractCloudEventMetadata<{
      contractId?: string;
      status?: string;
      contractStatus?: string;
      serviceIds?: string[];
      servicePriceIds?: string[];
      services?: Array<{ serviceId?: string; servicePriceId?: string }>;
    }>(envelope, { aggregateType: 'Contract' });

    const contractId = meta.data.contractId || meta.aggregateId;
    const contractStatus = this.resolveContractStatus(meta.messageType, meta.data.contractStatus || meta.data.status);
    const nowActive = contractStatus === 'ACTIVE';

    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CATALOG_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: contractId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        let serviceIds = await this.resolveServiceIdsForContractEvent(tx, meta.data);
        if (serviceIds.length === 0) {
          // If terminal event omits serviceIds, update any previously recorded usage rows for this contract.
          const existingUsages = await tx.catalogServiceContractUsageProjection.findMany({
            where: { contractId },
            select: { serviceId: true },
          });
          serviceIds = existingUsages.map((u: any) => u.serviceId);
        }

        let updatedServices = 0;
        for (const serviceId of serviceIds) {
          const existing = await tx.catalogServiceContractUsageProjection.findUnique({
            where: { contractId_serviceId: { contractId, serviceId } },
            select: { id: true, isActive: true, sourceRevision: true },
          });

          if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
            continue;
          }

          const wasActive = Boolean(existing?.isActive);
          const activeDelta = (nowActive ? 1 : 0) - (wasActive ? 1 : 0);
          const totalDelta = !existing && nowActive ? 1 : 0;

          await tx.catalogServiceContractUsageProjection.upsert({
            where: { contractId_serviceId: { contractId, serviceId } },
            create: {
              contractId,
              serviceId,
              contractStatus,
              isActive: nowActive,
              sourceRevision: meta.aggregateRevision,
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
              isDeleted: false,
            },
            update: {
              contractStatus,
              isActive: nowActive,
              sourceRevision: meta.aggregateRevision,
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });

          if (activeDelta !== 0 || totalDelta !== 0 || !existing) {
            const currentPop = await tx.catalogServicePopularityProjection.findUnique({
              where: { serviceId },
              select: { activeContractCount: true, totalUsageCount: true },
            });
            const nextActive = Math.max(0, (currentPop?.activeContractCount ?? 0) + activeDelta);
            const nextTotal = Math.max(0, (currentPop?.totalUsageCount ?? 0) + totalDelta);

            await tx.catalogServicePopularityProjection.upsert({
              where: { serviceId },
              create: {
                serviceId,
                activeContractCount: nextActive,
                totalUsageCount: nextTotal,
              },
              update: {
                activeContractCount: nextActive,
                totalUsageCount: nextTotal,
              },
            });
          }

          updatedServices++;
        }

        return updatedServices;
      },
    });
  }

  private resolveContractStatus(eventType: string, explicitStatus?: string): string {
    if (explicitStatus) return explicitStatus;
    if (eventType === ContractEventPatterns.ACTIVATED) return 'ACTIVE';
    if (eventType === ContractEventPatterns.CANCELLED) return 'CANCELLED';
    if (eventType === ContractEventPatterns.TERMINATED) return 'TERMINATED';
    if (eventType === ContractEventPatterns.EXPIRED) return 'EXPIRED';
    return 'UNKNOWN';
  }

  private async resolveServiceIdsForContractEvent(
    tx: any,
    data: {
      serviceIds?: string[];
      servicePriceIds?: string[];
      services?: Array<{ serviceId?: string; servicePriceId?: string }>;
    },
  ): Promise<string[]> {
    const directIds = new Set<string>();
    for (const id of data.serviceIds || []) {
      if (id) directIds.add(id);
    }
    const priceIds = new Set<string>(data.servicePriceIds || []);
    for (const item of data.services || []) {
      if (item?.serviceId) directIds.add(item.serviceId);
      if (item?.servicePriceId) priceIds.add(item.servicePriceId);
    }

    if (priceIds.size > 0 && tx.servicePrice?.findMany) {
      const prices = await tx.servicePrice.findMany({
        where: { id: { in: Array.from(priceIds) } },
        select: { serviceId: true },
      });
      for (const p of prices) {
        if (p?.serviceId) directIds.add(p.serviceId);
      }
    }

    return Array.from(directIds);
  }

  // =========================================================================
  // Backfill, Reconciliation, Shadow Rebuild & Pilot Read Queries (§6.3)
  // =========================================================================

  async backfillProviderSnapshots(
    fetchBatch: (
      cursor: string | null,
      limit: number,
    ) => Promise<
      Array<{
        id: string;
        identityId: string;
        providerName: string;
        status: string;
        logoUrl?: string | null;
        revision: bigint | number;
        updatedAt: Date;
        isDeleted?: boolean;
      }>
    >,
    snapshotId?: string,
  ) {
    return runCursorBackfill({
      prisma: this.prisma,
      checkpointService: this.checkpointService,
      projectionName: CATALOG_PROJECTION_NAMES.PROVIDER,
      sourceService: 'identity-service',
      snapshotId,
      fetchBatch,
      applyBatch: async (rows) => {
        let applied = 0;
        for (const row of rows) {
          const incomingRev = toBigIntRevision(row.revision);
          const existing = await this.prisma.catalogProviderProjection.findUnique({
            where: { id: row.id },
            select: { sourceRevision: true },
          });
          if (!shouldApplyProjectionRevision(existing?.sourceRevision, incomingRev)) {
            continue;
          }
          await this.prisma.catalogProviderProjection.upsert({
            where: { id: row.id },
            create: {
              id: row.id,
              identityId: row.identityId,
              providerName: row.providerName,
              status: row.status,
              logoUrl: row.logoUrl ?? null,
              sourceRevision: incomingRev,
              sourceUpdatedAt: row.updatedAt,
              lastEventId: `backfill:${snapshotId || 'snapshot'}`,
              syncedAt: new Date(),
              isDeleted: Boolean(row.isDeleted),
            },
            update: {
              identityId: row.identityId,
              providerName: row.providerName,
              status: row.status,
              logoUrl: row.logoUrl ?? null,
              sourceRevision: incomingRev,
              sourceUpdatedAt: row.updatedAt,
              lastEventId: `backfill:${snapshotId || 'snapshot'}`,
              syncedAt: new Date(),
              isDeleted: Boolean(row.isDeleted),
            },
          });
          applied++;
        }
        return applied;
      },
    });
  }

  async reconcileProviderProjection(
    sourceBuckets: ReadonlyArray<ShadowCompareBucket>,
  ): Promise<ShadowCompareDiff> {
    const localRows = await this.prisma.catalogProviderProjection.findMany({
      select: {
        id: true,
        identityId: true,
        providerName: true,
        status: true,
        logoUrl: true,
        sourceRevision: true,
        isDeleted: true,
      },
    });

    const localBuckets: ShadowCompareBucket[] = localRows.map((r) => ({
      id: r.id,
      sourceRevision: r.sourceRevision,
      canonicalDataHash: canonicalProjectionHash({
        identityId: r.identityId,
        providerName: r.providerName,
        status: r.status,
        logoUrl: r.logoUrl ?? null,
      }),
      isDeleted: r.isDeleted,
    }));

    const diff = compareShadowBuckets(sourceBuckets, localBuckets);
    await this.checkpointService.recordReconciliation(
      this.prisma,
      CATALOG_PROJECTION_NAMES.PROVIDER,
      diff.driftCount,
    );
    return diff;
  }

  async rebuildPopularityFromUsageProjection() {
    const stagedTotals = new Map<string, { active: number; total: number }>();

    return runShadowRebuild({
      prisma: this.prisma,
      checkpointService: this.checkpointService,
      projectionName: CATALOG_PROJECTION_NAMES.POPULARITY,
      sourceService: 'contract-service',
      prepareShadow: async () => {
        stagedTotals.clear();
      },
      fetchBatch: async (cursor, limit) => {
        return this.prisma.catalogServiceContractUsageProjection.findMany({
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          take: limit,
          orderBy: { id: 'asc' },
          select: { id: true, serviceId: true, isActive: true, isDeleted: true },
        });
      },
      applyToShadow: async (rows) => {
        for (const row of rows) {
          if (row.isDeleted) continue;
          const prev = stagedTotals.get(row.serviceId) ?? { active: 0, total: 0 };
          stagedTotals.set(row.serviceId, {
            active: prev.active + (row.isActive ? 1 : 0),
            total: prev.total + 1,
          });
        }
        return rows.length;
      },
      swapShadow: async () => {
        await this.prisma.$transaction(async (tx) => {
          await tx.catalogServicePopularityProjection.deleteMany({});
          for (const [serviceId, counts] of stagedTotals.entries()) {
            await tx.catalogServicePopularityProjection.create({
              data: {
                serviceId,
                activeContractCount: counts.active,
                totalUsageCount: counts.total,
              },
            });
          }
        });
      },
    });
  }

  async isProjectionReady(projectionName: string): Promise<boolean> {
    const cp = await this.checkpointService.getCheckpoint(this.prisma, projectionName);
    return cp?.status === 'COMPLETED';
  }

  async getPopularServicesFromProjection(serviceIds: string[], limit = 20): Promise<{
    data: Array<{ serviceId: string; activeContractCount: number; totalUsageCount: number }>;
    _meta?: DegradedMeta;
  }> {
    const [rows, _meta] = await Promise.all([
      this.prisma.catalogServicePopularityProjection.findMany({
        where: serviceIds.length > 0 ? { serviceId: { in: serviceIds } } : undefined,
        orderBy: [{ activeContractCount: 'desc' }, { totalUsageCount: 'desc' }],
        take: limit,
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: CATALOG_PROJECTION_NAMES.POPULARITY,
        dependencyName: 'catalog-service-popularity-projection',
      }),
    ]);

    return {
      data: rows.map((r) => ({
        serviceId: r.serviceId,
        activeContractCount: r.activeContractCount,
        totalUsageCount: r.totalUsageCount,
      })),
      ...(_meta ? { _meta } : {}),
    };
  }

  async getProvidersFromProjection(providerIds: string[]): Promise<{
    data: Array<{ id: string; identityId: string; providerName: string; status: string; logoUrl: string | null }>;
    _meta?: DegradedMeta;
  }> {
    if (providerIds.length === 0) {
      return { data: [] };
    }
    const [rows, _meta] = await Promise.all([
      this.prisma.catalogProviderProjection.findMany({
        where: { id: { in: providerIds }, isDeleted: false, status: 'ACTIVE' },
        select: { id: true, identityId: true, providerName: true, status: true, logoUrl: true },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: CATALOG_PROJECTION_NAMES.PROVIDER,
        dependencyName: 'catalog-provider-projection',
      }),
    ]);

    return { data: rows, ...(_meta ? { _meta } : {}) };
  }

  async getUserDisplaysFromProjection(identityIds: string[]): Promise<{
    data: Array<{ id: string; fullName: string; piiErasedAt: Date | null; isDeleted: boolean }>;
    _meta?: DegradedMeta;
  }> {
    if (identityIds.length === 0) {
      return { data: [] };
    }
    const [rows, _meta] = await Promise.all([
      this.prisma.catalogUserDisplayProjection.findMany({
        where: { id: { in: identityIds } },
        select: { id: true, fullName: true, piiErasedAt: true, isDeleted: true },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: CATALOG_PROJECTION_NAMES.USER_DISPLAY,
        dependencyName: 'catalog-user-display-projection',
      }),
    ]);

    return { data: rows, ...(_meta ? { _meta } : {}) };
  }

  async getActiveRestrictionsFromProjection(filter: {
    customerId?: string;
    providerIds?: string[];
    serviceIds?: string[];
    now?: Date;
  }): Promise<{
    data: Array<{
      id: string;
      scopeType: string;
      providerId: string | null;
      customerId: string | null;
      serviceId: string | null;
      startAt: Date;
      endAt: Date | null;
    }>;
    _meta?: DegradedMeta;
  }> {
    const now = filter.now ?? new Date();
    const scopeFilters: any[] = [];
    if (filter.customerId) {
      scopeFilters.push({ scopeType: 'PLATFORM', customerId: filter.customerId });
    }
    if (filter.providerIds?.length) {
      scopeFilters.push({ providerId: { in: filter.providerIds } });
    }
    if (filter.serviceIds?.length) {
      scopeFilters.push({ serviceId: { in: filter.serviceIds } });
    }

    const [rows, _meta] = await Promise.all([
      this.prisma.catalogRestrictionProjection.findMany({
        where: {
          isDeleted: false,
          startAt: { lte: now },
          OR: [{ endAt: null }, { endAt: { gt: now } }],
          ...(scopeFilters.length > 0 ? { AND: [{ OR: scopeFilters }] } : {}),
        },
        select: {
          id: true,
          scopeType: true,
          providerId: true,
          customerId: true,
          serviceId: true,
          startAt: true,
          endAt: true,
        },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: CATALOG_PROJECTION_NAMES.RESTRICTION,
        dependencyName: 'catalog-restriction-projection',
      }),
    ]);

    return { data: rows, ...(_meta ? { _meta } : {}) };
  }
}
