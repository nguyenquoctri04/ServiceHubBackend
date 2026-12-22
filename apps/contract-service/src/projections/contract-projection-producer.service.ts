import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  ContractSyncEventPatterns,
  hasActiveProjectionRoute,
  OutboxService,
} from '@app/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class ContractProjectionProducerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxService: OutboxService,
  ) {}

  runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return typeof (this.prisma as any).$transaction === 'function'
      ? (this.prisma as any).$transaction(fn)
      : fn(this.prisma);
  }

  async enqueueContractSynced(
    tx: any,
    contract: {
      id: string;
      contractNumber: string;
      providerId: string;
      customerId: string;
      roomId?: string | null;
      status: string;
      isExecutionPaused?: boolean;
      settlementStatus?: string;
      startDate: Date;
      endDate?: Date | null;
      depositAmount?: any;
      termsParameters?: any;
      renewedFromContractId?: string | null;
      revision?: number;
      updatedAt?: Date;
    },
    services?: Array<{ servicePriceId: string; quantity?: any }>,
  ): Promise<void> {
    if (
      !this.outboxService ||
      !tx?.outboxMessage ||
      !hasActiveProjectionRoute(ContractSyncEventPatterns.CONTRACT_SYNCED)
    ) {
      return;
    }

    let resolvedServices = services;
    if (!resolvedServices && tx.contractService?.findMany) {
      resolvedServices = await tx.contractService.findMany({
        where: { contractId: contract.id },
        select: { servicePriceId: true, quantity: true },
      });
    }

    const rev = contract.revision ?? 1;
    await this.outboxService.enqueueEvent(tx, {
      eventType: ContractSyncEventPatterns.CONTRACT_SYNCED,
      aggregateType: 'Contract',
      aggregateId: contract.id,
      aggregateRevision: rev,
      correlationId: randomUUID(),
      providerId: contract.providerId,
      payload: {
        id: contract.id,
        contractId: contract.id,
        contractNumber: contract.contractNumber,
        providerId: contract.providerId,
        customerId: contract.customerId,
        roomId: contract.roomId ?? null,
        status: contract.status,
        isExecutionPaused: Boolean(contract.isExecutionPaused),
        settlementStatus: contract.settlementStatus || 'NONE',
        startDate: contract.startDate.toISOString(),
        endDate: contract.endDate ? contract.endDate.toISOString() : null,
        depositAmount:
          contract.depositAmount !== undefined && contract.depositAmount !== null
            ? Number(contract.depositAmount)
            : null,
        termsParameters: contract.termsParameters ?? null,
        servicesJson: (resolvedServices ?? []).map((s) => ({
          servicePriceId: s.servicePriceId,
          quantity: s.quantity !== undefined && s.quantity !== null ? Number(s.quantity) : 1,
        })),
        renewedFromContractId: contract.renewedFromContractId ?? null,
        revision: rev,
        updatedAt: (contract.updatedAt ?? new Date()).toISOString(),
      },
    });
  }

  async enqueueBillingPeriodSynced(
    tx: any,
    period: {
      id: string;
      contractId: string;
      periodStart: Date;
      periodEnd: Date;
      revision?: number;
      isDeleted?: boolean;
      updatedAt?: Date;
    },
    contractMeta?: { providerId: string; customerId: string },
  ): Promise<void> {
    if (
      !this.outboxService ||
      !tx?.outboxMessage ||
      !hasActiveProjectionRoute(ContractSyncEventPatterns.PERIOD_SYNCED)
    ) {
      return;
    }

    let resolvedMeta = contractMeta;
    if (!resolvedMeta && tx.contract?.findUnique) {
      const c = await tx.contract.findUnique({
        where: { id: period.contractId },
        select: { providerId: true, customerId: true },
      });
      if (c) resolvedMeta = c;
    }
    if (!resolvedMeta) {
      return;
    }

    const rev = period.revision ?? 1;
    await this.outboxService.enqueueEvent(tx, {
      eventType: ContractSyncEventPatterns.PERIOD_SYNCED,
      aggregateType: 'BillingPeriod',
      aggregateId: period.id,
      aggregateRevision: rev,
      correlationId: randomUUID(),
      providerId: resolvedMeta.providerId,
      payload: {
        id: period.id,
        billingPeriodId: period.id,
        contractId: period.contractId,
        providerId: resolvedMeta.providerId,
        customerId: resolvedMeta.customerId,
        periodStart: period.periodStart.toISOString(),
        periodEnd: period.periodEnd.toISOString(),
        isDeleted: Boolean(period.isDeleted),
        revision: rev,
        updatedAt: (period.updatedAt ?? new Date()).toISOString(),
      },
    });
  }

  async enqueueContractFileSynced(
    tx: any,
    file: {
      id: string;
      contractId: string;
      hashContract?: string | null;
      status?: string | null;
      revision?: number;
      updatedAt?: Date;
    },
    contractMeta?: { providerId?: string; customerId?: string; providerIdentityId?: string | null },
  ): Promise<void> {
    if (
      !this.outboxService ||
      !tx?.outboxMessage ||
      !hasActiveProjectionRoute(ContractSyncEventPatterns.FILE_SYNCED)
    ) {
      return;
    }

    let resolvedMeta = contractMeta ? { ...contractMeta } : undefined;
    if (!resolvedMeta && tx.contract?.findUnique) {
      const c = await tx.contract.findUnique({
        where: { id: file.contractId },
        select: { providerId: true, customerId: true },
      });
      if (c) resolvedMeta = { ...c };
    }

    let providerIdentityId = resolvedMeta?.providerIdentityId ?? null;
    if (!providerIdentityId && resolvedMeta?.providerId && tx.contractProviderProjection?.findUnique) {
      const prov = await tx.contractProviderProjection
        .findUnique({
          where: { id: resolvedMeta.providerId },
          select: { identityId: true },
        })
        .catch(() => null);
      providerIdentityId = prov?.identityId ?? null;
    }

    const rev = file.revision ?? 1;
    await this.outboxService.enqueueEvent(tx, {
      eventType: ContractSyncEventPatterns.FILE_SYNCED,
      aggregateType: 'ContractFile',
      aggregateId: file.id,
      aggregateRevision: rev,
      correlationId: randomUUID(),
      providerId: resolvedMeta?.providerId,
      payload: {
        id: file.id,
        contractFileId: file.id,
        contractId: file.contractId,
        documentRevision: rev,
        hashContract: file.hashContract || '',
        providerIdentityId,
        customerId: resolvedMeta?.customerId ?? file.contractId,
        status: file.status || 'PENDING_SIGNATURE',
        revision: rev,
        updatedAt: (file.updatedAt ?? new Date()).toISOString(),
      },
    });
  }

  async enqueueRestrictionSynced(
    tx: any,
    restriction: {
      id: string;
      scopeType: string;
      providerId?: string | null;
      customerId?: string | null;
      serviceId?: string | null;
      startAt: Date;
      endAt?: Date | null;
      isDeleted?: boolean;
      revision?: number;
      updatedAt?: Date;
    },
  ): Promise<void> {
    if (
      !this.outboxService ||
      !tx?.outboxMessage ||
      !hasActiveProjectionRoute(ContractSyncEventPatterns.RESTRICTION_SYNCED)
    ) {
      return;
    }

    const rev = restriction.revision ?? 1;
    await this.outboxService.enqueueEvent(tx, {
      eventType: ContractSyncEventPatterns.RESTRICTION_SYNCED,
      aggregateType: 'Restriction',
      aggregateId: restriction.id,
      aggregateRevision: rev,
      correlationId: randomUUID(),
      providerId: restriction.providerId ?? undefined,
      payload: {
        id: restriction.id,
        restrictionId: restriction.id,
        scopeType: restriction.scopeType,
        providerId: restriction.providerId ?? null,
        customerId: restriction.customerId ?? null,
        serviceId: restriction.serviceId ?? null,
        startAt: restriction.startAt.toISOString(),
        endAt: restriction.endAt ? restriction.endAt.toISOString() : null,
        isDeleted: Boolean(restriction.isDeleted),
        revision: rev,
        updatedAt: (restriction.updatedAt ?? new Date()).toISOString(),
      },
    });
  }

  async exportContractsSnapshotBatch(cursor: string | null, limit = 500) {
    const safeLimit = Math.min(500, Math.max(1, limit));
    const rows = await this.prisma.contract.findMany({
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: safeLimit,
      orderBy: { id: 'asc' },
      include: { services: { select: { servicePriceId: true, quantity: true } } },
    });

    return rows.map((row) => ({
      id: row.id,
      contractNumber: row.contractNumber,
      providerId: row.providerId,
      customerId: row.customerId,
      roomId: row.roomId,
      status: row.status,
      isExecutionPaused: row.isExecutionPaused,
      settlementStatus: row.settlementStatus,
      startDate: row.startDate,
      endDate: row.endDate,
      depositAmount: row.depositAmount ? Number(row.depositAmount) : null,
      termsParameters: row.termsParameters,
      servicesJson: row.services.map((s) => ({
        servicePriceId: s.servicePriceId,
        quantity: s.quantity ? Number(s.quantity) : 1,
      })),
      renewedFromContractId: row.renewedFromContractId,
      revision: row.revision,
      updatedAt: row.updatedAt,
    }));
  }

  async exportBillingPeriodsSnapshotBatch(cursor: string | null, limit = 500) {
    const safeLimit = Math.min(500, Math.max(1, limit));
    const rows = await this.prisma.billingPeriod.findMany({
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: safeLimit,
      orderBy: { id: 'asc' },
      include: { contract: { select: { providerId: true, customerId: true } } },
    });

    return rows.map((row) => ({
      id: row.id,
      contractId: row.contractId,
      providerId: row.contract.providerId,
      customerId: row.contract.customerId,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      revision: row.revision,
      updatedAt: row.updatedAt,
      isDeleted: row.isDeleted,
    }));
  }
}
