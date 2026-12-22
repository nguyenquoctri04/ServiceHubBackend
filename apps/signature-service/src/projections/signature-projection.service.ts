import { Injectable } from '@nestjs/common';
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

export const SIGNATURE_PROJECTION_NAME = 'signature_contract_file_projection';
const SIGNATURE_PROJECTION_CONSUMER = 'signature-projection-consumer';

@Injectable()
export class SignatureProjectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly checkpointService: ProjectionCheckpointService,
  ) {}

  async handleContractFileEvent(envelope: any): Promise<{ duplicate: boolean; applied?: boolean }> {
    const meta = extractCloudEventMetadata<{
      contractFileId?: string;
      id?: string;
      contractId?: string;
      documentRevision?: number;
      hashContract?: string;
      providerIdentityId?: string | null;
      customerId?: string;
      status?: string;
      isDeleted?: boolean;
    }>(envelope, { aggregateType: 'ContractFile' });

    const contractFileId = meta.data.contractFileId || meta.data.id || meta.aggregateId;
    const contractId = meta.data.contractId || meta.aggregateId;
    const isCancelled =
      meta.messageType === ContractEventPatterns.CANCELLED || Boolean(meta.data.isDeleted);

    return this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: SIGNATURE_PROJECTION_CONSUMER,
      source: meta.source,
      messageId: meta.messageId,
      messageKind: meta.messageKind,
      messageType: meta.messageType,
      payloadHash: meta.payloadHash,
      aggregateType: meta.aggregateType,
      aggregateId: contractFileId,
      streamName: meta.streamName,
      streamSequence: meta.streamSequence,
      handler: async (tx) => {
        if (meta.messageType === ContractEventPatterns.CANCELLED && !meta.data.contractFileId) {
          // Tombstone any projected contract files belonging to the cancelled contract
          // without mixing Contract revision into ContractFile's sourceRevision column (§6.1).
          await tx.signatureContractFileProjection.updateMany({
            where: {
              contractId,
              isDeleted: false,
            },
            data: {
              status: 'CANCELLED',
              isDeleted: true,
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });
          return true;
        }

        if (meta.messageType === ContractEventPatterns.SENT_FOR_SIGNING && !meta.data.contractFileId) {
          // SENT_FOR_SIGNING is emitted by Contract aggregate without a ContractFile ID;
          // update existing projected contract files by contractId instead of inserting a phantom row.
          await tx.signatureContractFileProjection.updateMany({
            where: {
              contractId,
              isDeleted: false,
            },
            data: {
              status: meta.data.status || 'PENDING_SIGNATURE',
              sourceUpdatedAt: meta.occurredAt,
              lastEventId: meta.messageId,
              syncedAt: new Date(),
            },
          });
          return true;
        }

        const existing = await tx.signatureContractFileProjection.findUnique({
          where: { id: contractFileId },
          select: { sourceRevision: true },
        });
        if (!shouldApplyProjectionRevision(existing?.sourceRevision, meta.aggregateRevision)) {
          return false;
        }

        await tx.signatureContractFileProjection.upsert({
          where: { id: contractFileId },
          create: {
            id: contractFileId,
            contractId,
            documentRevision: meta.data.documentRevision ?? 1,
            hashContract: meta.data.hashContract || '',
            providerIdentityId: meta.data.providerIdentityId ?? null,
            customerId: meta.data.customerId || contractId,
            status: isCancelled ? 'CANCELLED' : meta.data.status || 'PENDING_SIGNATURE',
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: isCancelled,
          },
          update: {
            ...(meta.data.documentRevision !== undefined
              ? { documentRevision: meta.data.documentRevision }
              : {}),
            ...(meta.data.hashContract !== undefined ? { hashContract: meta.data.hashContract } : {}),
            ...(meta.data.providerIdentityId !== undefined
              ? { providerIdentityId: meta.data.providerIdentityId }
              : {}),
            ...(meta.data.customerId ? { customerId: meta.data.customerId } : {}),
            status: isCancelled ? 'CANCELLED' : meta.data.status || 'PENDING_SIGNATURE',
            sourceRevision: meta.aggregateRevision,
            sourceUpdatedAt: meta.occurredAt,
            lastEventId: meta.messageId,
            syncedAt: new Date(),
            isDeleted: isCancelled,
          },
        });

        return true;
      },
    });
  }

  async backfillContractFileSnapshots(
    fetchBatch: (
      cursor: string | null,
      limit: number,
    ) => Promise<
      Array<{
        id: string;
        contractId: string;
        documentRevision: number;
        hashContract: string;
        providerIdentityId?: string | null;
        customerId: string;
        status: string;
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
      projectionName: SIGNATURE_PROJECTION_NAME,
      sourceService: 'contract-service',
      snapshotId,
      fetchBatch,
      applyBatch: async (rows) => {
        let applied = 0;
        for (const row of rows) {
          const incomingRev = toBigIntRevision(row.revision);
          const existing = await this.prisma.signatureContractFileProjection.findUnique({
            where: { id: row.id },
            select: { sourceRevision: true },
          });
          if (!shouldApplyProjectionRevision(existing?.sourceRevision, incomingRev)) {
            continue;
          }
          await this.prisma.signatureContractFileProjection.upsert({
            where: { id: row.id },
            create: {
              id: row.id,
              contractId: row.contractId,
              documentRevision: row.documentRevision,
              hashContract: row.hashContract,
              providerIdentityId: row.providerIdentityId ?? null,
              customerId: row.customerId,
              status: row.status,
              sourceRevision: incomingRev,
              sourceUpdatedAt: row.updatedAt,
              lastEventId: `backfill:${snapshotId || 'snapshot'}`,
              syncedAt: new Date(),
              isDeleted: Boolean(row.isDeleted),
            },
            update: {
              contractId: row.contractId,
              documentRevision: row.documentRevision,
              hashContract: row.hashContract,
              providerIdentityId: row.providerIdentityId ?? null,
              customerId: row.customerId,
              status: row.status,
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

  async reconcileContractFileProjection(
    sourceBuckets: ReadonlyArray<ShadowCompareBucket>,
  ): Promise<ShadowCompareDiff> {
    const localRows = await this.prisma.signatureContractFileProjection.findMany({
      select: {
        id: true,
        contractId: true,
        documentRevision: true,
        hashContract: true,
        status: true,
        sourceRevision: true,
        isDeleted: true,
      },
    });

    const localBuckets: ShadowCompareBucket[] = localRows.map((r) => ({
      id: r.id,
      sourceRevision: r.sourceRevision,
      canonicalDataHash: canonicalProjectionHash({
        contractId: r.contractId,
        documentRevision: r.documentRevision,
        hashContract: r.hashContract,
        status: r.status,
      }),
      isDeleted: r.isDeleted,
    }));

    const diff = compareShadowBuckets(sourceBuckets, localBuckets);
    await this.checkpointService.recordReconciliation(
      this.prisma,
      SIGNATURE_PROJECTION_NAME,
      diff.driftCount,
    );
    return diff;
  }

  async rebuildContractFileProjection(
    fetchBatch: (
      cursor: string | null,
      limit: number,
    ) => Promise<
      Array<{
        id: string;
        contractId: string;
        documentRevision: number;
        hashContract: string;
        providerIdentityId?: string | null;
        customerId: string;
        status: string;
        revision: bigint | number;
        updatedAt: Date;
        isDeleted?: boolean;
      }>
    >,
  ) {
    const staged: Array<any> = [];
    return runShadowRebuild({
      prisma: this.prisma,
      checkpointService: this.checkpointService,
      projectionName: SIGNATURE_PROJECTION_NAME,
      sourceService: 'contract-service',
      prepareShadow: async () => {
        staged.length = 0;
      },
      fetchBatch,
      applyToShadow: async (rows) => {
        for (const row of rows) {
          staged.push({
            id: row.id,
            contractId: row.contractId,
            documentRevision: row.documentRevision,
            hashContract: row.hashContract,
            providerIdentityId: row.providerIdentityId ?? null,
            customerId: row.customerId,
            status: row.status,
            sourceRevision: toBigIntRevision(row.revision),
            sourceUpdatedAt: row.updatedAt,
            lastEventId: 'shadow-rebuild',
            syncedAt: new Date(),
            isDeleted: Boolean(row.isDeleted),
          });
        }
        return rows.length;
      },
      swapShadow: async () => {
        await this.prisma.$transaction(async (tx) => {
          await tx.signatureContractFileProjection.deleteMany({});
          for (const item of staged) {
            await tx.signatureContractFileProjection.create({ data: item });
          }
        });
      },
    });
  }

  async isProjectionReady(): Promise<boolean> {
    const cp = await this.checkpointService.getCheckpoint(this.prisma, SIGNATURE_PROJECTION_NAME);
    return cp?.status === 'COMPLETED';
  }

  async getContractFileFromProjection(contractFileId: string): Promise<{
    data: {
      id: string;
      contractId: string;
      documentRevision: number;
      hashContract: string;
      providerIdentityId: string | null;
      customerId: string;
      status: string;
      isDeleted: boolean;
    } | null;
    _meta?: DegradedMeta;
  }> {
    const [row, _meta] = await Promise.all([
      this.prisma.signatureContractFileProjection.findUnique({
        where: { id: contractFileId },
        select: {
          id: true,
          contractId: true,
          documentRevision: true,
          hashContract: true,
          providerIdentityId: true,
          customerId: true,
          status: true,
          isDeleted: true,
        },
      }),
      this.checkpointService.evaluateDegradedMeta(this.prisma, {
        projectionName: SIGNATURE_PROJECTION_NAME,
        dependencyName: 'signature-contract-file-projection',
      }),
    ]);

    return {
      data: row ?? null,
      ...(_meta ? { _meta } : {}),
    };
  }
}
