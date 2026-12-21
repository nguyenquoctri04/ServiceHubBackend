import { Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  hasActiveProjectionRoute,
  IdentitySyncEventPatterns,
  OutboxService,
} from '@app/common';
import { PrismaService } from '../prisma/prisma.service';

export interface IdentityProviderSyncPayload {
  id: string;
  providerId: string;
  identityId: string;
  providerName: string;
  status: string;
  businessType?: string | null;
  providerType?: string | null;
  companyName?: string | null;
  taxCode?: string | null;
  address?: string | null;
  phone?: string | null;
  representativeName?: string | null;
  logoUrl?: string | null;
  revision: number;
  updatedAt: string;
}

export interface IdentityUserDisplaySyncPayload {
  id: string;
  identityId: string;
  providerId?: string | null;
  fullName: string;
  status: string;
  isEkycVerified: boolean;
  hasRefundBankProfile: boolean;
  piiErasedAt: string | null;
  revision: number;
  updatedAt: string;
}

@Injectable()
export class IdentityProjectionProducerService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly outboxService?: OutboxService,
  ) {}

  runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return typeof (this.prisma as any).$transaction === 'function'
      ? (this.prisma as any).$transaction(fn)
      : fn(this.prisma);
  }

  async enqueueProviderSynced(
    tx: any,
    provider: {
      id: string;
      identityId: string;
      providerName: string;
      status: string;
      businessType?: string | null;
      providerType?: string | null;
      companyName?: string | null;
      taxCode?: string | null;
      address?: string | null;
      phone?: string | null;
      representativeName?: string | null;
      logoUrl?: string | null;
      revision?: number;
      updatedAt?: Date;
    },
  ): Promise<void> {
    if (
      !this.outboxService ||
      !tx?.outboxMessage ||
      !hasActiveProjectionRoute(IdentitySyncEventPatterns.PROVIDER_SYNCED)
    ) {
      return;
    }

    const rev = provider.revision ?? 1;
    const payload: IdentityProviderSyncPayload = {
      id: provider.id,
      providerId: provider.id,
      identityId: provider.identityId,
      providerName: provider.providerName,
      status: provider.status,
      businessType: provider.businessType ?? null,
      providerType: provider.providerType ?? null,
      companyName: provider.companyName ?? null,
      taxCode: provider.taxCode ?? null,
      address: provider.address ?? null,
      phone: provider.phone ?? null,
      representativeName: provider.representativeName ?? null,
      logoUrl: provider.logoUrl ?? null,
      revision: rev,
      updatedAt: (provider.updatedAt ?? new Date()).toISOString(),
    };

    await this.outboxService.enqueueEvent(tx, {
      eventType: IdentitySyncEventPatterns.PROVIDER_SYNCED,
      aggregateType: 'Provider',
      aggregateId: provider.id,
      aggregateRevision: rev,
      correlationId: randomUUID(),
      providerId: provider.id,
      payload,
    });
  }

  async enqueueUserDisplaySynced(
    tx: any,
    input: {
      id: string;
      status: string;
      isEkycVerified: boolean;
      numberCard?: string | null;
      bin?: string | null;
      piiErasedAt?: Date | null;
      revision?: number;
      updatedAt?: Date;
      fullName?: string | null;
      providerId?: string | null;
    },
  ): Promise<void> {
    if (
      !this.outboxService ||
      !tx?.outboxMessage ||
      !hasActiveProjectionRoute(IdentitySyncEventPatterns.USER_DISPLAY_SYNCED)
    ) {
      return;
    }

    let resolvedFullName = input.fullName ?? null;
    let resolvedProviderId = input.providerId ?? null;

    if (!resolvedFullName && tx.identityVerification?.findFirst) {
      const latestVerification = await tx.identityVerification.findFirst({
        where: { identityId: input.id },
        orderBy: { createdAt: 'desc' },
        select: {
          documents: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { fullName: true },
          },
        },
      });
      resolvedFullName = latestVerification?.documents?.[0]?.fullName ?? null;
    }

    if (resolvedProviderId === null && tx.provider?.findFirst) {
      const provider = await tx.provider.findFirst({
        where: { identityId: input.id },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      resolvedProviderId = provider?.id ?? null;
    }

    const rev = input.revision ?? 1;
    const isErased = Boolean(input.piiErasedAt);
    const payload: IdentityUserDisplaySyncPayload = {
      id: input.id,
      identityId: input.id,
      providerId: resolvedProviderId,
      fullName: isErased ? 'Deleted User' : resolvedFullName || 'Người dùng',
      status: input.status,
      isEkycVerified: isErased ? false : Boolean(input.isEkycVerified),
      hasRefundBankProfile: !isErased && Boolean(input.numberCard && input.bin),
      piiErasedAt: input.piiErasedAt ? input.piiErasedAt.toISOString() : null,
      revision: rev,
      updatedAt: (input.updatedAt ?? new Date()).toISOString(),
    };

    await this.outboxService.enqueueEvent(tx, {
      eventType: IdentitySyncEventPatterns.USER_DISPLAY_SYNCED,
      aggregateType: 'Identity',
      aggregateId: input.id,
      aggregateRevision: rev,
      correlationId: randomUUID(),
      providerId: resolvedProviderId ?? undefined,
      payload,
    });
  }

  async enqueuePiiErased(
    tx: any,
    identityId: string,
    revision: number,
    erasedAt: Date,
  ): Promise<void> {
    if (
      !this.outboxService ||
      !tx?.outboxMessage ||
      !hasActiveProjectionRoute(IdentitySyncEventPatterns.PII_ERASED)
    ) {
      return;
    }

    await this.outboxService.enqueueEvent(tx, {
      eventType: IdentitySyncEventPatterns.PII_ERASED,
      aggregateType: 'Identity',
      aggregateId: identityId,
      aggregateRevision: revision,
      correlationId: randomUUID(),
      payload: {
        identityId,
        erasedAt: erasedAt.toISOString(),
        revision,
      },
    });
  }

  /**
   * Consistent cursor-based snapshot export for CQRS Wave 4B backfill (no raw bank PII).
   */
  async exportProvidersSnapshotBatch(cursor: string | null, limit = 500) {
    const safeLimit = Math.min(500, Math.max(1, limit));
    return this.prisma.provider.findMany({
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: safeLimit,
      orderBy: { id: 'asc' },
      select: {
        id: true,
        identityId: true,
        providerName: true,
        status: true,
        businessType: true,
        providerType: true,
        companyName: true,
        taxCode: true,
        address: true,
        phone: true,
        representativeName: true,
        logoUrl: true,
        revision: true,
        updatedAt: true,
      },
    });
  }

  /**
   * Consistent cursor-based snapshot export for user display projections (no CCCD/email/phone/bank).
   */
  async exportUserDisplaysSnapshotBatch(cursor: string | null, limit = 500) {
    const safeLimit = Math.min(500, Math.max(1, limit));
    const rows = await this.prisma.identity.findMany({
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: safeLimit,
      orderBy: { id: 'asc' },
      select: {
        id: true,
        status: true,
        isEkycVerified: true,
        numberCard: true,
        bin: true,
        piiErasedAt: true,
        revision: true,
        updatedAt: true,
        providers: {
          orderBy: { createdAt: 'asc' },
          take: 1,
          select: { id: true },
        },
        verifications: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            documents: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: { fullName: true },
            },
          },
        },
      },
    });

    return rows.map((row) => {
      const erased = Boolean(row.piiErasedAt);
      const rawName = row.verifications?.[0]?.documents?.[0]?.fullName ?? null;
      return {
        id: row.id,
        providerId: row.providers?.[0]?.id ?? null,
        fullName: erased ? 'Deleted User' : rawName || 'Người dùng',
        status: row.status,
        isEkycVerified: erased ? false : row.isEkycVerified,
        hasRefundBankProfile: !erased && Boolean(row.numberCard && row.bin),
        piiErasedAt: row.piiErasedAt,
        revision: row.revision,
        updatedAt: row.updatedAt,
        isDeleted: erased,
      };
    });
  }
}
