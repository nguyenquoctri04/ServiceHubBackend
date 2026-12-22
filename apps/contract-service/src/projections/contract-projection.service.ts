import { Injectable } from '@nestjs/common';
import {
  BillingEventPatterns,
  canonicalProjectionHash,
  CatalogSyncEventPatterns,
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

export const CONTRACT_PROJECTION_NAMES = {
  PROVIDER: 'contract_provider_projection',
  USER_DISPLAY: 'contract_user_display_projection',
  ROOM: 'contract_room_projection',
  CATALOG_PRICE: 'contract_catalog_price_projection',
  INVOICE_SUMMARY: 'contract_invoice_summary_projection',
  IDENTITY_KEY: 'contract_identity_key_projection',
  FILE_SIGNATURE: 'contract_file_signature_projection',
} as const;

const CONTRACT_PROJECTION_CONSUMER = 'contract-projection-consumer';

@Injectable()
export class ContractProjectionService {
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
      businessType?: string | null;
      providerType?: string | null;
      companyName?: string | null;
      taxCode?: string | null;
      address?: string | null;
      phone?: string | null;
      representativeName?: string | null;
      logoUrl?: string | null;
      isDeleted?: boolean;
      updatedAt?: string;
    }>(envelope, { aggregateType: 'Provider' });

    const providerId = meta.data.providerId || meta.data.id || meta.aggregateId;
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CONTRACT_PROJECTION_CONSUMER,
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
        const existing = await tx.contractProviderProjection.findUnique({
          where: { id: providerId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const sourceUpdatedAt = meta.data.updatedAt ? new Date(meta.data.updatedAt) : meta.occurredAt;
        const isDeleted = Boolean(meta.data.isDeleted || meta.data.status === 'DELETED');
        await tx.contractProviderProjection.upsert({
          where: { id: providerId },
          create: {
            id: providerId,
            identityId: meta.data.identityId || providerId,
            providerName: meta.data.providerName || '',
            status: meta.data.status || 'ACTIVE',
            businessType: meta.data.businessType ?? null,
            providerType: meta.data.providerType ?? null,
            companyName: meta.data.companyName ?? null,
            taxCode: meta.data.taxCode ?? null,
            address: meta.data.address ?? null,
            phone: meta.data.phone ?? null,
            representativeName: meta.data.representativeName ?? null,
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
            ...(meta.data.businessType !== undefined ? { businessType: meta.data.businessType } : {}),
            ...(meta.data.providerType !== undefined ? { providerType: meta.data.providerType } : {}),
            ...(meta.data.companyName !== undefined ? { companyName: meta.data.companyName } : {}),
            ...(meta.data.taxCode !== undefined ? { taxCode: meta.data.taxCode } : {}),
            ...(meta.data.address !== undefined ? { address: meta.data.address } : {}),
            ...(meta.data.phone !== undefined ? { phone: meta.data.phone } : {}),
            ...(meta.data.representativeName !== undefined ? { representativeName: meta.data.representativeName } : {}),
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
      status?: string;
      isEkycVerified?: boolean;
      hasRefundBankProfile?: boolean;
      piiErasedAt?: string | null;
      isDeleted?: boolean;
      updatedAt?: string;
    }>(envelope, { aggregateType: 'Identity' });

    const identityId = meta.data.identityId || meta.data.id || meta.aggregateId;
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CONTRACT_PROJECTION_CONSUMER,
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
        const existing = await tx.contractUserDisplayProjection.findUnique({
          where: { id: identityId },
          select: { sourceRevision: true, piiErasedAt: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const erasedAt = existing?.piiErasedAt ?? (meta.data.piiErasedAt ? new Date(meta.data.piiErasedAt) : null);
        const isErased = Boolean(erasedAt);
        const sourceUpdatedAt = meta.data.updatedAt ? new Date(meta.data.updatedAt) : meta.occurredAt;

        await tx.contractUserDisplayProjection.upsert({
          where: { id: identityId },
          create: {
            id: identityId,
            fullName: isErased ? 'Deleted User' : meta.data.fullName || 'Người dùng',
            status: meta.data.status || 'ACTIVE',
            isEkycVerified: isErased ? false : Boolean(meta.data.isEkycVerified),
            hasRefundBankProfile: isErased ? false : Boolean(meta.data.hasRefundBankProfile),
            piiErasedAt: erasedAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted || isErased),
          },
          update: {
            fullName: isErased ? 'Deleted User' : meta.data.fullName || 'Người dùng',
            ...(meta.data.status !== undefined ? { status: meta.data.status } : {}),
            isEkycVerified: isErased ? false : Boolean(meta.data.isEkycVerified),
            hasRefundBankProfile: isErased ? false : Boolean(meta.data.hasRefundBankProfile),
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

  async handlePiiErased(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      identityId?: string;
      erasedAt?: string;
    }>(envelope, { aggregateType: 'Identity' });

    const identityId = meta.data.identityId || meta.aggregateId;
    const erasedAt = meta.data.erasedAt ? new Date(meta.data.erasedAt) : meta.occurredAt;

    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CONTRACT_PROJECTION_CONSUMER,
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
        const existing = await tx.contractUserDisplayProjection.findUnique({
          where: { id: identityId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        await tx.contractUserDisplayProjection.upsert({
          where: { id: identityId },
          create: {
            id: identityId,
            fullName: 'Deleted User',
            status: 'INACTIVE',
            isEkycVerified: false,
            hasRefundBankProfile: false,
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
            isEkycVerified: false,
            hasRefundBankProfile: false,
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

  async handleRoomHierarchyEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<Record<string, any>>(envelope, {
      aggregateType: 'Room',
    });

    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CONTRACT_PROJECTION_CONSUMER,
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
          const existing = await tx.contractRoomProjection.findUnique({
            where: { id: roomId },
            select: { sourceRevision: true },
          });
          if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
            return false;
          }
          const isDeleted = Boolean(meta.data.isDeleted);
          await tx.contractRoomProjection.upsert({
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
          const propertyId = meta.data.propertyId || meta.aggregateId;
          await tx.contractRoomProjection.updateMany({
            where: { propertyId },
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
          const blockId = meta.data.blockId || meta.aggregateId;
          await tx.contractRoomProjection.updateMany({
            where: { blockId },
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
          const floorId = meta.data.floorId || meta.aggregateId;
          await tx.contractRoomProjection.updateMany({
            where: { floorId },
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
          const roomTypeId = meta.data.roomTypeId || meta.aggregateId;
          await tx.contractRoomProjection.updateMany({
            where: { roomTypeId },
            data: {
              ...(meta.data.typeName !== undefined ? { roomTypeName: meta.data.typeName } : {}),
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });
          await tx.contractCatalogPriceProjection.updateMany({
            where: { roomTypeId },
            data: {
              ...(meta.data.typeName !== undefined ? { roomTypeName: meta.data.typeName } : {}),
              ...(meta.data.propertyId !== undefined ? { propertyId: meta.data.propertyId } : {}),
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
      consumerName: CONTRACT_PROJECTION_CONSUMER,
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
          const existing = await tx.contractCatalogPriceProjection.findUnique({
            where: { id: priceId },
            select: { sourceRevision: true },
          });
          if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
            return false;
          }
          const isDeleted = Boolean(meta.data.isDeleted);
          await tx.contractCatalogPriceProjection.upsert({
            where: { id: priceId },
            create: {
              id: priceId,
              serviceId: meta.data.serviceId || priceId,
              providerId: meta.data.providerId || envelope?.providerid || priceId,
              serviceName: meta.data.serviceName || '',
              serviceType: meta.data.serviceType || 'NORMAL',
              serviceStatus: meta.data.serviceStatus || 'ACTIVE',
              price: meta.data.price ?? 0,
              unit: meta.data.unit || '',
              effectiveFrom: meta.data.effectiveFrom ? new Date(meta.data.effectiveFrom) : meta.occurredAt,
              effectiveTo: meta.data.effectiveTo ? new Date(meta.data.effectiveTo) : null,
              tiersJson: meta.data.tiersJson ?? meta.data.tiers ?? null,
              billingRuleJson: meta.data.billingRuleJson ?? meta.data.billingRule ?? null,
              requirementsJson: meta.data.requirementsJson ?? meta.data.requirements ?? null,
              roomTypeId: meta.data.roomTypeId ?? null,
              roomTypeName: meta.data.roomTypeName ?? null,
              propertyId: meta.data.propertyId ?? null,
              contractTemplateId: meta.data.contractTemplateId ?? null,
              requiresPrepayment: meta.data.requiresPrepayment ?? true,
              requiresContract: meta.data.requiresContract ?? true,
              categoryName: meta.data.categoryName ?? null,
              thumbnailUrl: meta.data.thumbnailUrl ?? null,
              sourceRevision: meta.aggregateRevision,
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
              isDeleted,
            },
            update: {
              ...(meta.data.serviceId ? { serviceId: meta.data.serviceId } : {}),
              ...(meta.data.providerId ? { providerId: meta.data.providerId } : {}),
              ...(meta.data.serviceName !== undefined ? { serviceName: meta.data.serviceName } : {}),
              ...(meta.data.serviceType !== undefined ? { serviceType: meta.data.serviceType } : {}),
              ...(meta.data.serviceStatus !== undefined ? { serviceStatus: meta.data.serviceStatus } : {}),
              ...(meta.data.price !== undefined ? { price: meta.data.price } : {}),
              ...(meta.data.unit !== undefined ? { unit: meta.data.unit } : {}),
              ...(meta.data.tiersJson !== undefined || meta.data.tiers !== undefined
                ? { tiersJson: meta.data.tiersJson ?? meta.data.tiers }
                : {}),
              ...(meta.data.billingRuleJson !== undefined || meta.data.billingRule !== undefined
                ? { billingRuleJson: meta.data.billingRuleJson ?? meta.data.billingRule }
                : {}),
              ...(meta.data.requirementsJson !== undefined || meta.data.requirements !== undefined
                ? { requirementsJson: meta.data.requirementsJson ?? meta.data.requirements }
                : {}),
              ...(meta.data.effectiveFrom !== undefined ? { effectiveFrom: new Date(meta.data.effectiveFrom) } : {}),
              ...(meta.data.effectiveTo !== undefined
                ? { effectiveTo: meta.data.effectiveTo ? new Date(meta.data.effectiveTo) : null }
                : {}),
              ...(meta.data.roomTypeId !== undefined ? { roomTypeId: meta.data.roomTypeId } : {}),
              ...(meta.data.contractTemplateId !== undefined ? { contractTemplateId: meta.data.contractTemplateId } : {}),
              ...(meta.data.requiresPrepayment !== undefined
                ? { requiresPrepayment: Boolean(meta.data.requiresPrepayment) }
                : {}),
              ...(meta.data.requiresContract !== undefined
                ? { requiresContract: Boolean(meta.data.requiresContract) }
                : {}),
              ...(meta.data.categoryName !== undefined ? { categoryName: meta.data.categoryName } : {}),
              ...(meta.data.thumbnailUrl !== undefined ? { thumbnailUrl: meta.data.thumbnailUrl } : {}),
              sourceRevision: meta.aggregateRevision,
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
              isDeleted,
            },
          });
          return true;
        }

        if (meta.messageType === CatalogSyncEventPatterns.SERVICE_SYNCED) {
          const serviceId = meta.data.serviceId || meta.aggregateId;
          await tx.contractCatalogPriceProjection.updateMany({
            where: { serviceId },
            data: {
              ...(meta.data.name !== undefined || meta.data.serviceName !== undefined
                ? { serviceName: meta.data.name ?? meta.data.serviceName }
                : {}),
              ...(meta.data.status !== undefined || meta.data.serviceStatus !== undefined
                ? { serviceStatus: meta.data.status ?? meta.data.serviceStatus }
                : {}),
              ...(meta.data.serviceType !== undefined ? { serviceType: meta.data.serviceType } : {}),
              ...(meta.data.roomTypeId !== undefined ? { roomTypeId: meta.data.roomTypeId } : {}),
              ...(meta.data.contractTemplateId !== undefined
                ? { contractTemplateId: meta.data.contractTemplateId }
                : {}),
              ...(meta.data.categoryName !== undefined ? { categoryName: meta.data.categoryName } : {}),
              ...(meta.data.thumbnailUrl !== undefined ? { thumbnailUrl: meta.data.thumbnailUrl } : {}),
              ...(meta.data.isDeleted !== undefined ? { isDeleted: Boolean(meta.data.isDeleted) } : {}),
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });
          return true;
        }

        if (meta.messageType === CatalogSyncEventPatterns.BILLING_RULE_SYNCED && meta.data.serviceId) {
          await tx.contractCatalogPriceProjection.updateMany({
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

  async handleInvoiceSummaryEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<Record<string, any>>(envelope, {
      aggregateType: 'Invoice',
    });

    // Skip Contract-level void completion sentinels (no real invoiceId) so ContractInvoiceSummaryProjection stays clean
    if (
      !meta.data.invoiceId &&
      !meta.data.id &&
      (meta.aggregateType === 'Contract' || meta.data.voidedCount === 0)
    ) {
      return { duplicate: false, applied: false };
    }

    const invoiceId = meta.data.invoiceId || meta.data.id || meta.aggregateId;
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CONTRACT_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: invoiceId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        const existing = await tx.contractInvoiceSummaryProjection.findUnique({
          where: { id: invoiceId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }

        const defaultStatus =
          meta.messageType === BillingEventPatterns.INVOICE_PAID
            ? 'PAID'
            : meta.messageType === BillingEventPatterns.INVOICE_MARKED_OVERDUE
              ? 'OVERDUE'
              : meta.messageType === BillingEventPatterns.INVOICE_CANCELLED
                ? 'CANCELLED'
                : 'UNPAID';

        const resolvedTotal = meta.data.total ?? meta.data.totalAmount ?? meta.data.amount;
        const resolvedDueAt = meta.data.dueAt ?? meta.data.dueDate;

        await tx.contractInvoiceSummaryProjection.upsert({
          where: { id: invoiceId },
          create: {
            id: invoiceId,
            contractId: meta.data.contractId || invoiceId,
            providerId: meta.data.providerId || envelope?.providerid || invoiceId,
            customerId: meta.data.customerId ?? null,
            purpose: meta.data.purpose || 'SERVICE',
            status: meta.data.status || defaultStatus,
            total: resolvedTotal ?? 0,
            paidAmount: meta.data.paidAmount ?? (defaultStatus === 'PAID' ? resolvedTotal ?? 0 : 0),
            availableRefundAmount: meta.data.availableRefundAmount ?? 0,
            dueAt: resolvedDueAt ? new Date(resolvedDueAt) : null,
            paidAt: meta.data.paidAt ? new Date(meta.data.paidAt) : defaultStatus === 'PAID' ? meta.occurredAt : null,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted),
          },
          update: {
            ...(meta.data.purpose ? { purpose: meta.data.purpose } : {}),
            ...(meta.data.status || defaultStatus ? { status: meta.data.status || defaultStatus } : {}),
            ...(resolvedTotal !== undefined ? { total: resolvedTotal } : {}),
            ...(meta.data.paidAmount !== undefined ? { paidAmount: meta.data.paidAmount } : {}),
            ...(meta.data.availableRefundAmount !== undefined
              ? { availableRefundAmount: meta.data.availableRefundAmount }
              : {}),
            ...(resolvedDueAt !== undefined ? { dueAt: resolvedDueAt ? new Date(resolvedDueAt) : null } : {}),
            ...(meta.data.paidAt !== undefined || defaultStatus === 'PAID'
              ? { paidAt: meta.data.paidAt ? new Date(meta.data.paidAt) : meta.occurredAt }
              : {}),
            ...(meta.data.isDeleted !== undefined ? { isDeleted: Boolean(meta.data.isDeleted) } : {}),
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
          },
        });
        return true;
      },
    });
  }

  async handleIdentityKeyEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      identityId?: string;
      activeKeyId?: string | null;
      keyStatus?: string;
      status?: string;
      fingerprint?: string | null;
      isDeleted?: boolean;
    }>(envelope, { aggregateType: 'GnupgKey' });

    const identityId = meta.data.identityId || meta.aggregateId;
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CONTRACT_PROJECTION_CONSUMER,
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
        const existing = await tx.contractIdentityKeyProjection.findUnique({
          where: { identityId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        await tx.contractIdentityKeyProjection.upsert({
          where: { identityId },
          create: {
            identityId,
            activeKeyId: meta.data.activeKeyId ?? null,
            keyStatus: meta.data.keyStatus || meta.data.status || 'ACTIVE',
            fingerprint: meta.data.fingerprint ?? null,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: Boolean(meta.data.isDeleted),
          },
          update: {
            ...(meta.data.activeKeyId !== undefined ? { activeKeyId: meta.data.activeKeyId } : {}),
            ...(meta.data.keyStatus !== undefined || meta.data.status !== undefined
              ? { keyStatus: meta.data.keyStatus || meta.data.status }
              : {}),
            ...(meta.data.fingerprint !== undefined ? { fingerprint: meta.data.fingerprint } : {}),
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

  async handlePartySignedEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      signatureId?: string;
      contractFileId: string;
      contractId: string;
      documentRevision: number;
      hashContract: string;
      signerIdentityId: string;
      signerRole: string;
      keyFingerprint: string;
      verificationStatus: string;
      signedAt?: string;
      verifiedAt?: string | null;
    }>(envelope, { aggregateType: 'ContractSignature' });

    // Fail-closed invariant (§4.5 & §5.2): do not project non-VERIFIED signatures
    if (meta.data.verificationStatus !== 'VERIFIED') {
      return { duplicate: false, applied: false };
    }

    const signatureId = meta.data.signatureId || meta.aggregateId;
    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: CONTRACT_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: signatureId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        const existing = await tx.contractFileSignatureProjection.findUnique({
          where: { id: signatureId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }
        const signedAt = meta.data.signedAt ? new Date(meta.data.signedAt) : meta.occurredAt;
        const verifiedAt = meta.data.verifiedAt ? new Date(meta.data.verifiedAt) : meta.occurredAt;

        await tx.contractFileSignatureProjection.upsert({
          where: {
            contractFileId_documentRevision_signerRole_signerIdentityId: {
              contractFileId: meta.data.contractFileId,
              documentRevision: meta.data.documentRevision ?? 1,
              signerRole: meta.data.signerRole,
              signerIdentityId: meta.data.signerIdentityId,
            },
          },
          create: {
            id: signatureId,
            contractFileId: meta.data.contractFileId,
            contractId: meta.data.contractId,
            documentRevision: meta.data.documentRevision ?? 1,
            hashContract: meta.data.hashContract,
            signerIdentityId: meta.data.signerIdentityId,
            signerRole: meta.data.signerRole,
            keyFingerprint: meta.data.keyFingerprint,
            verificationStatus: 'VERIFIED',
            signedAt,
            verifiedAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: false,
          },
          update: {
            hashContract: meta.data.hashContract,
            keyFingerprint: meta.data.keyFingerprint,
            verificationStatus: 'VERIFIED',
            verifiedAt,
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
          },
        });
        return true;
      },
    });
  }

  // =========================================================================
  // Backfill, Reconciliation, Shadow Rebuild & Pilot Read Queries (§6.3)
  // =========================================================================

  async backfillProviderSnapshots(
    fetchBatch: (cursor: string | null, limit: number) => Promise<Array<any>>,
    snapshotId?: string,
  ) {
    return runCursorBackfill({
      prisma: this.prisma,
      checkpointService: this.checkpointService,
      projectionName: CONTRACT_PROJECTION_NAMES.PROVIDER,
      sourceService: 'identity-service',
      snapshotId,
      fetchBatch,
      applyBatch: async (rows) => {
        let applied = 0;
        for (const row of rows) {
          const incomingRev = toBigIntRevision(row.revision);
          const existing = await this.prisma.contractProviderProjection.findUnique({
            where: { id: row.id },
            select: { sourceRevision: true },
          });
          if (!shouldApplyProjectionRevision(existing?.sourceRevision, incomingRev)) continue;
          await this.prisma.contractProviderProjection.upsert({
            where: { id: row.id },
            create: {
              id: row.id,
              identityId: row.identityId,
              providerName: row.providerName,
              status: row.status,
              businessType: row.businessType ?? null,
              providerType: row.providerType ?? null,
              companyName: row.companyName ?? null,
              taxCode: row.taxCode ?? null,
              address: row.address ?? null,
              phone: row.phone ?? null,
              representativeName: row.representativeName ?? null,
              logoUrl: row.logoUrl ?? null,
              sourceRevision: incomingRev,
              sourceUpdatedAt: row.updatedAt,
              lastEventId: `backfill:${snapshotId || 'snapshot'}`,
              syncedAt: new Date(),
              isDeleted: Boolean(row.isDeleted),
            },
            update: {
              providerName: row.providerName,
              status: row.status,
              companyName: row.companyName ?? null,
              taxCode: row.taxCode ?? null,
              address: row.address ?? null,
              phone: row.phone ?? null,
              representativeName: row.representativeName ?? null,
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
    const localRows = await this.prisma.contractProviderProjection.findMany({
      select: {
        id: true,
        identityId: true,
        providerName: true,
        status: true,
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
      }),
      isDeleted: r.isDeleted,
    }));
    const diff = compareShadowBuckets(sourceBuckets, localBuckets);
    await this.checkpointService.recordReconciliation(
      this.prisma,
      CONTRACT_PROJECTION_NAMES.PROVIDER,
      diff.driftCount,
    );
    return diff;
  }

  async rebuildUserDisplayProjection(
    fetchBatch: (cursor: string | null, limit: number) => Promise<Array<any>>,
  ) {
    const staged: any[] = [];
    return runShadowRebuild({
      prisma: this.prisma,
      checkpointService: this.checkpointService,
      projectionName: CONTRACT_PROJECTION_NAMES.USER_DISPLAY,
      sourceService: 'identity-service',
      prepareShadow: async () => {
        staged.length = 0;
      },
      fetchBatch,
      applyToShadow: async (rows) => {
        for (const r of rows) {
          const erased = Boolean(r.piiErasedAt || r.isDeleted);
          staged.push({
            id: r.id,
            fullName: erased ? 'Deleted User' : r.fullName || 'Người dùng',
            status: r.status || 'ACTIVE',
            isEkycVerified: erased ? false : Boolean(r.isEkycVerified),
            hasRefundBankProfile: erased ? false : Boolean(r.hasRefundBankProfile),
            piiErasedAt: r.piiErasedAt ?? null,
            sourceRevision: toBigIntRevision(r.revision),
            sourceUpdatedAt: r.updatedAt ?? new Date(),
            lastEventId: 'shadow-rebuild',
            syncedAt: new Date(),
            isDeleted: erased,
          });
        }
        return rows.length;
      },
      swapShadow: async () => {
        await this.prisma.$transaction(async (tx) => {
          await tx.contractUserDisplayProjection.deleteMany({});
          for (const item of staged) {
            await tx.contractUserDisplayProjection.create({ data: item });
          }
        });
      },
    });
  }

  async isProjectionReady(projectionName: string): Promise<boolean> {
    const cp = await this.checkpointService.getCheckpoint(this.prisma, projectionName);
    return cp?.status === 'COMPLETED';
  }

  async getUserDisplayFromProjection(identityId: string): Promise<{
    data: {
      id: string;
      fullName: string;
      status: string;
      isEkycVerified: boolean;
      hasRefundBankProfile: boolean;
      piiErasedAt: Date | null;
      isDeleted: boolean;
    } | null;
    _meta?: DegradedMeta;
  }> {
    const [row, _meta] = await Promise.all([
      this.prisma.contractUserDisplayProjection.findUnique({
        where: { id: identityId },
        select: {
          id: true,
          fullName: true,
          status: true,
          isEkycVerified: true,
          hasRefundBankProfile: true,
          piiErasedAt: true,
          isDeleted: true,
        },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: CONTRACT_PROJECTION_NAMES.USER_DISPLAY,
        dependencyName: 'contract-user-display-projection',
      }),
    ]);
    return { data: row ?? null, ...(_meta ? { _meta } : {}) };
  }

  async getIdentityKeyFromProjection(identityId: string): Promise<{
    data: { identityId: string; activeKeyId: string | null; keyStatus: string; fingerprint: string | null } | null;
    _meta?: DegradedMeta;
  }> {
    const [row, _meta] = await Promise.all([
      this.prisma.contractIdentityKeyProjection.findUnique({
        where: { identityId },
        select: { identityId: true, activeKeyId: true, keyStatus: true, fingerprint: true },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: CONTRACT_PROJECTION_NAMES.IDENTITY_KEY,
        dependencyName: 'contract-identity-key-projection',
      }),
    ]);
    return { data: row ?? null, ...(_meta ? { _meta } : {}) };
  }

  async getActiveProvidersFromProjection(providerIds: string[]): Promise<{
    data: Array<{ id: string; providerName: string; status: string; logoUrl: string | null }>;
    _meta?: DegradedMeta;
  }> {
    if (providerIds.length === 0) return { data: [] };
    const [rows, _meta] = await Promise.all([
      this.prisma.contractProviderProjection.findMany({
        where: { id: { in: providerIds }, status: 'ACTIVE', isDeleted: false },
        select: { id: true, providerName: true, status: true, logoUrl: true },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: CONTRACT_PROJECTION_NAMES.PROVIDER,
        dependencyName: 'contract-provider-projection',
      }),
    ]);
    return { data: rows, ...(_meta ? { _meta } : {}) };
  }

  async getCatalogPricesFromProjection(servicePriceIds: string[]): Promise<{
    data: Array<any>;
    _meta?: DegradedMeta;
  }> {
    if (servicePriceIds.length === 0) return { data: [] };
    const [rows, _meta] = await Promise.all([
      this.prisma.contractCatalogPriceProjection.findMany({
        where: { id: { in: servicePriceIds }, isDeleted: false },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: CONTRACT_PROJECTION_NAMES.CATALOG_PRICE,
        dependencyName: 'contract-catalog-price-projection',
      }),
    ]);
    return { data: rows, ...(_meta ? { _meta } : {}) };
  }

  async getRoomFromProjection(roomId: string): Promise<{
    data: any | null;
    _meta?: DegradedMeta;
  }> {
    const [row, _meta] = await Promise.all([
      this.prisma.contractRoomProjection.findUnique({ where: { id: roomId } }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: CONTRACT_PROJECTION_NAMES.ROOM,
        dependencyName: 'contract-room-projection',
      }),
    ]);
    return { data: row ?? null, ...(_meta ? { _meta } : {}) };
  }

  async getInvoiceSummariesByContract(contractId: string): Promise<{
    data: Array<any>;
    _meta?: DegradedMeta;
  }> {
    const [rows, _meta] = await Promise.all([
      this.prisma.contractInvoiceSummaryProjection.findMany({
        where: { contractId, isDeleted: false },
        orderBy: { sourceUpdatedAt: 'desc' },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: CONTRACT_PROJECTION_NAMES.INVOICE_SUMMARY,
        dependencyName: 'contract-invoice-summary-projection',
      }),
    ]);
    return { data: rows, ...(_meta ? { _meta } : {}) };
  }

  async getProvidersByIdsFromProjection(providerIds: string[]): Promise<Array<any>> {
    if (!providerIds.length) return [];
    return this.prisma.contractProviderProjection.findMany({
      where: { id: { in: providerIds }, isDeleted: false },
    });
  }

  async getUserDisplaysByIdsFromProjection(identityIds: string[]): Promise<Array<any>> {
    if (!identityIds.length) return [];
    return this.prisma.contractUserDisplayProjection.findMany({
      where: { id: { in: identityIds }, isDeleted: false },
    });
  }

  async getRoomsByIdsFromProjection(roomIds: string[]): Promise<Array<any>> {
    if (!roomIds.length) return [];
    return this.prisma.contractRoomProjection.findMany({
      where: { id: { in: roomIds }, isDeleted: false },
    });
  }

  async getSignaturesByContractFileIdsFromProjection(
    contractFileIds: string[],
  ): Promise<Array<any>> {
    if (!contractFileIds.length) return [];
    return this.prisma.contractFileSignatureProjection.findMany({
      where: { contractFileId: { in: contractFileIds } },
    });
  }
}
