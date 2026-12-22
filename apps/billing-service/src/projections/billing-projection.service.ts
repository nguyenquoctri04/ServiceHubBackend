import { Injectable } from '@nestjs/common';
import {
  canonicalProjectionHash,
  CatalogSyncEventPatterns,
  compareShadowBuckets,
  ContractEventPatterns,
  DegradedMeta,
  extractCloudEventMetadata,
  IdentitySyncEventPatterns,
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

export const BILLING_PROJECTION_NAMES = {
  CONTRACT: 'billing_contract_projection',
  PERIOD: 'billing_period_projection',
  ROOM: 'billing_room_projection',
  CATALOG_PRICE: 'billing_catalog_price_projection',
  PROVIDER_DISPLAY: 'billing_provider_display_projection',
  CUSTOMER_DISPLAY: 'billing_customer_display_projection',
} as const;

const BILLING_PROJECTION_CONSUMER = 'billing-projection-consumer';

@Injectable()
export class BillingProjectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly checkpointService: ProjectionCheckpointService,
  ) {}

  async handleContractEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<Record<string, any>>(envelope, {
      aggregateType: 'Contract',
    });

    const contractId = meta.data.contractId || meta.data.id || meta.aggregateId;
    const derivedStatus = this.resolveContractStatus(meta.messageType, meta.data.status);

    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: BILLING_PROJECTION_CONSUMER,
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
        const existing = await tx.billingContractProjection.findUnique({
          where: { id: contractId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const isDeleted = Boolean(meta.data.isDeleted);
        const startDate = meta.data.startDate ? new Date(meta.data.startDate) : meta.occurredAt;
        const endDate = meta.data.endDate ? new Date(meta.data.endDate) : null;

        await tx.billingContractProjection.upsert({
          where: { id: contractId },
          create: {
            id: contractId,
            contractNumber: meta.data.contractNumber || contractId.slice(0, 8),
            providerId: meta.data.providerId || envelope?.providerid || contractId,
            customerId: meta.data.customerId || contractId,
            roomId: meta.data.roomId ?? null,
            status: derivedStatus,
            isExecutionPaused: Boolean(meta.data.isExecutionPaused),
            settlementStatus: meta.data.settlementStatus || 'NONE',
            startDate,
            endDate,
            depositAmount: meta.data.depositAmount ?? null,
            termsParameters: meta.data.termsParameters ?? null,
            servicesJson: meta.data.servicesJson ?? null,
            renewedFromContractId: meta.data.renewedFromContractId ?? null,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted,
          },
          update: {
            ...(meta.data.contractNumber ? { contractNumber: meta.data.contractNumber } : {}),
            ...(meta.data.roomId !== undefined ? { roomId: meta.data.roomId } : {}),
            status: derivedStatus,
            ...(meta.data.isExecutionPaused !== undefined
              ? { isExecutionPaused: Boolean(meta.data.isExecutionPaused) }
              : {}),
            ...(meta.data.settlementStatus !== undefined
              ? { settlementStatus: meta.data.settlementStatus }
              : {}),
            ...(meta.data.startDate ? { startDate } : {}),
            ...(meta.data.endDate !== undefined ? { endDate } : {}),
            ...(meta.data.depositAmount !== undefined ? { depositAmount: meta.data.depositAmount } : {}),
            ...(meta.data.termsParameters !== undefined ? { termsParameters: meta.data.termsParameters } : {}),
            ...(meta.data.servicesJson !== undefined ? { servicesJson: meta.data.servicesJson } : {}),
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted,
          },
        });
        return true;
      },
    });
  }

  private resolveContractStatus(messageType: string, explicitStatus?: string): string {
    if (explicitStatus) return explicitStatus;
    if (messageType === ContractEventPatterns.ACTIVATED) return 'ACTIVE';
    if (messageType === ContractEventPatterns.CANCELLED) return 'CANCELLED';
    if (messageType === ContractEventPatterns.TERMINATED) return 'TERMINATED';
    if (messageType === ContractEventPatterns.EXPIRED) return 'EXPIRED';
    return 'DRAFT';
  }

  async handleBillingPeriodEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      billingPeriodId?: string;
      id?: string;
      contractId: string;
      providerId: string;
      customerId: string;
      periodStart: string;
      periodEnd: string;
      isDeleted?: boolean;
    }>(envelope, { aggregateType: 'BillingPeriod' });

    const periodId = meta.data.billingPeriodId || meta.data.id || meta.aggregateId;
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: BILLING_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: periodId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        const existing = await tx.billingPeriodProjection.findUnique({
          where: { id: periodId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const periodStart = new Date(meta.data.periodStart || meta.occurredAt);
        const periodEnd = new Date(meta.data.periodEnd || meta.occurredAt);
        await tx.billingPeriodProjection.upsert({
          where: { id: periodId },
          create: {
            id: periodId,
            contractId: meta.data.contractId,
            providerId: meta.data.providerId,
            customerId: meta.data.customerId,
            periodStart,
            periodEnd,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted),
          },
          update: {
            periodStart,
            periodEnd,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted),
          },
        });
        return true;
      },
    });
  }

  async handleRoomHierarchyEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<Record<string, any>>(envelope, {
      aggregateType: 'Room',
    });

    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: BILLING_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: meta.aggregateId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        if (meta.messageType === CatalogSyncEventPatterns.ROOM_SYNCED) {
          const roomId = meta.data.roomId || meta.aggregateId;
          const existing = await tx.billingRoomProjection.findUnique({
            where: { id: roomId },
            select: { sourceRevision: true },
          });
          if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
            return false;
          }
          const isDeleted = Boolean(meta.data.isDeleted);
          await tx.billingRoomProjection.upsert({
            where: { id: roomId },
            create: {
              id: roomId,
              providerId: meta.data.providerId || envelope?.providerid || roomId,
              roomNumber: meta.data.roomNumber || '',
              status: isDeleted ? 'INACTIVE' : meta.data.status || 'ACTIVE',
              roomTypeId: meta.data.roomTypeId || roomId,
              roomTypeName: meta.data.roomTypeName ?? null,
              floorId: meta.data.floorId ?? null,
              floorName: meta.data.floorName ?? null,
              floorStatus: meta.data.floorStatus ?? null,
              blockId: meta.data.blockId ?? null,
              blockName: meta.data.blockName ?? null,
              blockStatus: meta.data.blockStatus ?? null,
              propertyId: meta.data.propertyId ?? null,
              propertyName: meta.data.propertyName ?? null,
              propertyStatus: meta.data.propertyStatus ?? null,
              sourceRevision: meta.aggregateRevision,
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
              isDeleted,
            },
            update: {
              ...(meta.data.roomNumber !== undefined ? { roomNumber: meta.data.roomNumber } : {}),
              ...(meta.data.status !== undefined || isDeleted
                ? { status: isDeleted ? 'INACTIVE' : meta.data.status }
                : {}),
              ...(meta.data.roomTypeId ? { roomTypeId: meta.data.roomTypeId } : {}),
              ...(meta.data.roomTypeName !== undefined ? { roomTypeName: meta.data.roomTypeName } : {}),
              ...(meta.data.floorId !== undefined ? { floorId: meta.data.floorId } : {}),
              ...(meta.data.floorName !== undefined ? { floorName: meta.data.floorName } : {}),
              ...(meta.data.floorStatus !== undefined ? { floorStatus: meta.data.floorStatus } : {}),
              ...(meta.data.blockId !== undefined ? { blockId: meta.data.blockId } : {}),
              ...(meta.data.blockName !== undefined ? { blockName: meta.data.blockName } : {}),
              ...(meta.data.blockStatus !== undefined ? { blockStatus: meta.data.blockStatus } : {}),
              ...(meta.data.propertyId !== undefined ? { propertyId: meta.data.propertyId } : {}),
              ...(meta.data.propertyName !== undefined ? { propertyName: meta.data.propertyName } : {}),
              ...(meta.data.propertyStatus !== undefined ? { propertyStatus: meta.data.propertyStatus } : {}),
              sourceRevision: meta.aggregateRevision,
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
              isDeleted,
            },
          });
          return true;
        }

        if (meta.messageType === CatalogSyncEventPatterns.PROPERTY_SYNCED) {
          await tx.billingRoomProjection.updateMany({
            where: { propertyId: meta.data.propertyId || meta.aggregateId },
            data: {
              ...(meta.data.propertyName !== undefined ? { propertyName: meta.data.propertyName } : {}),
              ...(meta.data.status !== undefined ? { propertyStatus: meta.data.status } : {}),
              ...(meta.data.isDeleted ? { isDeleted: true, propertyStatus: 'INACTIVE' } : {}),
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });
          return true;
        }

        if (meta.messageType === CatalogSyncEventPatterns.BLOCK_SYNCED) {
          await tx.billingRoomProjection.updateMany({
            where: { blockId: meta.data.blockId || meta.aggregateId },
            data: {
              ...(meta.data.blockName !== undefined ? { blockName: meta.data.blockName } : {}),
              ...(meta.data.status !== undefined ? { blockStatus: meta.data.status } : {}),
              ...(meta.data.isDeleted ? { isDeleted: true, blockStatus: 'INACTIVE' } : {}),
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });
          return true;
        }

        if (meta.messageType === CatalogSyncEventPatterns.FLOOR_SYNCED) {
          await tx.billingRoomProjection.updateMany({
            where: { floorId: meta.data.floorId || meta.aggregateId },
            data: {
              ...(meta.data.floorName !== undefined ? { floorName: meta.data.floorName } : {}),
              ...(meta.data.status !== undefined ? { floorStatus: meta.data.status } : {}),
              ...(meta.data.isDeleted ? { isDeleted: true, floorStatus: 'INACTIVE' } : {}),
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });
          return true;
        }

        if (meta.messageType === CatalogSyncEventPatterns.ROOM_TYPE_SYNCED) {
          await tx.billingRoomProjection.updateMany({
            where: { roomTypeId: meta.data.roomTypeId || meta.aggregateId },
            data: {
              ...(meta.data.typeName !== undefined ? { roomTypeName: meta.data.typeName } : {}),
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });
          return true;
        }

        return false;
      },
    });
  }

  async handleCatalogPriceEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<Record<string, any>>(envelope, {
      aggregateType: 'ServicePrice',
    });

    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: BILLING_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: meta.aggregateId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        if (meta.messageType === CatalogSyncEventPatterns.SERVICE_PRICE_SYNCED) {
          const priceId = meta.data.servicePriceId || meta.data.id || meta.aggregateId;
          const existing = await tx.billingCatalogPriceProjection.findUnique({
            where: { id: priceId },
            select: { sourceRevision: true },
          });
          if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
            return false;
          }
          await tx.billingCatalogPriceProjection.upsert({
            where: { id: priceId },
            create: {
              id: priceId,
              serviceId: meta.data.serviceId || priceId,
              providerId: meta.data.providerId || envelope?.providerid || priceId,
              serviceName: meta.data.serviceName || '',
              serviceType: meta.data.serviceType || 'NORMAL',
              price: meta.data.price ?? 0,
              unit: meta.data.unit || '',
              tiersJson: meta.data.tiersJson ?? meta.data.tiers ?? null,
              billingRuleJson: meta.data.billingRuleJson ?? meta.data.billingRule ?? null,
              requirementsJson: meta.data.requirementsJson ?? meta.data.requirements ?? null,
              sourceRevision: meta.aggregateRevision,
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
              isDeleted: Boolean(meta.data.isDeleted),
            },
            update: {
              ...(meta.data.price !== undefined ? { price: meta.data.price } : {}),
              ...(meta.data.unit !== undefined ? { unit: meta.data.unit } : {}),
              ...(meta.data.tiersJson !== undefined || meta.data.tiers !== undefined
                ? { tiersJson: meta.data.tiersJson ?? meta.data.tiers }
                : {}),
              ...(meta.data.billingRuleJson !== undefined || meta.data.billingRule !== undefined
                ? { billingRuleJson: meta.data.billingRuleJson ?? meta.data.billingRule }
                : {}),
              sourceRevision: meta.aggregateRevision,
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
              isDeleted: Boolean(meta.data.isDeleted),
            },
          });
          return true;
        }

        if (meta.messageType === CatalogSyncEventPatterns.SERVICE_SYNCED) {
          await tx.billingCatalogPriceProjection.updateMany({
            where: { serviceId: meta.data.serviceId || meta.aggregateId },
            data: {
              ...(meta.data.name !== undefined || meta.data.serviceName !== undefined
                ? { serviceName: meta.data.name ?? meta.data.serviceName }
                : {}),
              ...(meta.data.serviceType !== undefined ? { serviceType: meta.data.serviceType } : {}),
              ...(meta.data.isDeleted !== undefined ? { isDeleted: Boolean(meta.data.isDeleted) } : {}),
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });
          return true;
        }

        if (meta.messageType === CatalogSyncEventPatterns.BILLING_RULE_SYNCED && meta.data.serviceId) {
          await tx.billingCatalogPriceProjection.updateMany({
            where: { serviceId: meta.data.serviceId },
            data: {
              billingRuleJson: meta.data.billingRule ?? meta.data,
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });
          return true;
        }

        return false;
      },
    });
  }

  async handleProviderDisplayEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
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
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: BILLING_PROJECTION_CONSUMER,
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
        const existing = await tx.billingProviderDisplayProjection.findUnique({
          where: { id: providerId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const sourceUpdatedAt = meta.data.updatedAt ? new Date(meta.data.updatedAt) : meta.occurredAt;
        // Strict §6.2 & §7.2: NEVER copy BIN / raw bank account number into Billing Read Model
        await tx.billingProviderDisplayProjection.upsert({
          where: { id: providerId },
          create: {
            id: providerId,
            identityId: meta.data.identityId ?? null,
            providerName: meta.data.providerName || '',
            status: meta.data.status || 'ACTIVE',
            piiErasedAt: null,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted),
          },
          update: {
            ...(meta.data.identityId !== undefined ? { identityId: meta.data.identityId } : {}),
            ...(meta.data.providerName !== undefined ? { providerName: meta.data.providerName } : {}),
            ...(meta.data.status !== undefined ? { status: meta.data.status } : {}),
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

  async handleCustomerDisplayEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      identityId?: string;
      id?: string;
      fullName?: string;
      status?: string;
      piiErasedAt?: string | null;
      erasedAt?: string;
      isDeleted?: boolean;
      updatedAt?: string;
    }>(envelope, { aggregateType: 'Identity' });

    const customerId = meta.data.identityId || meta.data.id || meta.aggregateId;
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: BILLING_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: customerId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        const existing = await tx.billingCustomerDisplayProjection.findUnique({
          where: { id: customerId },
          select: { sourceRevision: true, piiErasedAt: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const erasedRaw = meta.data.erasedAt || meta.data.piiErasedAt;
        const erasedAt =
          existing?.piiErasedAt ??
          (meta.messageType === IdentitySyncEventPatterns.PII_ERASED
            ? new Date(erasedRaw || meta.occurredAt)
            : erasedRaw
              ? new Date(erasedRaw)
              : null);
        const isErased = Boolean(erasedAt);
        const sourceUpdatedAt = meta.data.updatedAt ? new Date(meta.data.updatedAt) : meta.occurredAt;

        await tx.billingCustomerDisplayProjection.upsert({
          where: { id: customerId },
          create: {
            id: customerId,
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

  // =========================================================================
  // Backfill, Reconciliation, Shadow Rebuild & Read Queries (§6.3, §7.2)
  // =========================================================================

  async backfillContractSnapshots(
    fetchBatch: (cursor: string | null, limit: number) => Promise<Array<any>>,
    snapshotId?: string,
  ) {
    return runCursorBackfill({
      prisma: this.prisma,
      checkpointService: this.checkpointService,
      projectionName: BILLING_PROJECTION_NAMES.CONTRACT,
      sourceService: 'contract-service',
      snapshotId,
      fetchBatch,
      applyBatch: async (rows) => {
        let applied = 0;
        for (const row of rows) {
          const incomingRev = toBigIntRevision(row.revision);
          const existing = await this.prisma.billingContractProjection.findUnique({
            where: { id: row.id },
            select: { sourceRevision: true },
          });
          if (!shouldApplyProjectionRevision(existing?.sourceRevision, incomingRev)) continue;
          await this.prisma.billingContractProjection.upsert({
            where: { id: row.id },
            create: {
              id: row.id,
              contractNumber: row.contractNumber,
              providerId: row.providerId,
              customerId: row.customerId,
              roomId: row.roomId ?? null,
              status: row.status,
              isExecutionPaused: Boolean(row.isExecutionPaused),
              settlementStatus: row.settlementStatus || 'NONE',
              startDate: row.startDate,
              endDate: row.endDate ?? null,
              depositAmount: row.depositAmount ?? null,
              termsParameters: row.termsParameters ?? null,
              servicesJson: row.servicesJson ?? null,
              renewedFromContractId: row.renewedFromContractId ?? null,
              sourceRevision: incomingRev,
              sourceUpdatedAt: row.updatedAt ?? new Date(),
              lastEventId: `backfill:${snapshotId || 'snapshot'}`,
              syncedAt: new Date(),
              isDeleted: Boolean(row.isDeleted),
            },
            update: {
              status: row.status,
              isExecutionPaused: Boolean(row.isExecutionPaused),
              settlementStatus: row.settlementStatus || 'NONE',
              endDate: row.endDate ?? null,
              servicesJson: row.servicesJson ?? null,
              sourceRevision: incomingRev,
              sourceUpdatedAt: row.updatedAt ?? new Date(),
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

  async reconcileContractProjection(
    sourceBuckets: ReadonlyArray<ShadowCompareBucket>,
  ): Promise<ShadowCompareDiff> {
    const localRows = await this.prisma.billingContractProjection.findMany({
      select: {
        id: true,
        status: true,
        isExecutionPaused: true,
        settlementStatus: true,
        sourceRevision: true,
        isDeleted: true,
      },
    });
    const localBuckets: ShadowCompareBucket[] = localRows.map((r) => ({
      id: r.id,
      sourceRevision: r.sourceRevision,
      canonicalDataHash: canonicalProjectionHash({
        status: r.status,
        isExecutionPaused: r.isExecutionPaused,
        settlementStatus: r.settlementStatus,
      }),
      isDeleted: r.isDeleted,
    }));
    const diff = compareShadowBuckets(sourceBuckets, localBuckets);
    await this.checkpointService.recordReconciliation(
      this.prisma,
      BILLING_PROJECTION_NAMES.CONTRACT,
      diff.driftCount,
    );
    return diff;
  }

  async rebuildContractProjection(
    fetchBatch: (cursor: string | null, limit: number) => Promise<Array<any>>,
  ) {
    const staged: any[] = [];
    return runShadowRebuild({
      prisma: this.prisma,
      checkpointService: this.checkpointService,
      projectionName: BILLING_PROJECTION_NAMES.CONTRACT,
      sourceService: 'contract-service',
      prepareShadow: async () => {
        staged.length = 0;
      },
      fetchBatch,
      applyToShadow: async (rows) => {
        for (const r of rows) {
          staged.push({
            id: r.id,
            contractNumber: r.contractNumber,
            providerId: r.providerId,
            customerId: r.customerId,
            roomId: r.roomId ?? null,
            status: r.status,
            isExecutionPaused: Boolean(r.isExecutionPaused),
            settlementStatus: r.settlementStatus || 'NONE',
            startDate: r.startDate,
            endDate: r.endDate ?? null,
            depositAmount: r.depositAmount ?? null,
            termsParameters: r.termsParameters ?? null,
            servicesJson: r.servicesJson ?? null,
            renewedFromContractId: r.renewedFromContractId ?? null,
            sourceRevision: toBigIntRevision(r.revision),
            sourceUpdatedAt: r.updatedAt ?? new Date(),
            lastEventId: 'shadow-rebuild',
            syncedAt: new Date(),
            isDeleted: Boolean(r.isDeleted),
          });
        }
        return rows.length;
      },
      swapShadow: async () => {
        await this.prisma.$transaction(async (tx) => {
          await tx.billingContractProjection.deleteMany({});
          for (const item of staged) {
            await tx.billingContractProjection.create({ data: item });
          }
        });
      },
    });
  }

  async isProjectionReady(projectionName: string): Promise<boolean> {
    const cp = await this.checkpointService.getCheckpoint(this.prisma, projectionName);
    return cp?.status === 'COMPLETED';
  }

  async getRoomsByIdsFromProjection(providerId: string, roomIds: string[]): Promise<{
    data: Array<any>;
    _meta?: DegradedMeta;
  }> {
    if (roomIds.length === 0) return { data: [] };
    const [rows, _meta] = await Promise.all([
      this.prisma.billingRoomProjection.findMany({
        where: { id: { in: roomIds }, providerId, isDeleted: false },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: BILLING_PROJECTION_NAMES.ROOM,
        dependencyName: 'billing-room-projection',
      }),
    ]);
    return { data: rows, ...(_meta ? { _meta } : {}) };
  }

  async getContractsByIdsFromProjection(providerId: string, contractIds: string[]): Promise<{
    data: Record<string, any>;
    _meta?: DegradedMeta;
  }> {
    if (contractIds.length === 0) return { data: {} };
    const [rows, _meta] = await Promise.all([
      this.prisma.billingContractProjection.findMany({
        where: { id: { in: contractIds }, providerId, isDeleted: false },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: BILLING_PROJECTION_NAMES.CONTRACT,
        dependencyName: 'billing-contract-projection',
      }),
    ]);
    const map = Object.fromEntries(rows.map((r) => [r.id, r]));
    return { data: map, ...(_meta ? { _meta } : {}) };
  }
}
