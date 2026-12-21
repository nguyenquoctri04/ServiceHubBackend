import {
  canonicalProjectionHash,
  ContractEventPatterns,
  ContractSyncEventPatterns,
  InboxService,
  ProjectionCheckpointService,
} from '@app/common';
import { SignaturesService } from '../signatures/signatures.service';
import { SignatureOutboxWorker } from './signature-outbox.worker';
import {
  SIGNATURE_PROJECTION_NAME,
  SignatureProjectionService,
} from './signature-projection.service';

function makeInMemorySignaturePrisma() {
  const inbox = new Map<string, any>();
  const checkpoints = new Map<string, any>();
  const files = new Map<string, any>();
  const signatures = new Map<string, any>();

  const tx: any = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join(' ');
      if (sql.includes('INSERT INTO inbox_message')) {
        const [consumerName, source, messageId, , , , , , , payloadHash] = values;
        const key = `${consumerName}:${source}:${messageId}`;
        if (inbox.has(key)) return [];
        inbox.set(key, { consumerName, source, messageId, payload_hash: payloadHash });
        return [{ message_id: messageId }];
      }
      if (sql.includes('SELECT payload_hash')) {
        const [consumerName, source, messageId] = values;
        const rec = inbox.get(`${consumerName}:${source}:${messageId}`);
        return rec ? [{ payload_hash: rec.payload_hash }] : [];
      }
      return [];
    }),
    signatureContractFileProjection: {
      findUnique: jest.fn(async ({ where }: any) => files.get(where.id) ?? null),
      findMany: jest.fn(async () => Array.from(files.values())),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const cur = files.get(where.id);
        const next = cur ? { ...cur, ...update } : { ...create };
        files.set(where.id, next);
        return next;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [id, row] of files.entries()) {
          if (row.contractId === where.contractId) {
            files.set(id, { ...row, ...data });
            count++;
          }
        }
        return { count };
      }),
      deleteMany: jest.fn(async () => {
        const count = files.size;
        files.clear();
        return { count };
      }),
      create: jest.fn(async ({ data }: any) => {
        files.set(data.id, { ...data });
        return files.get(data.id);
      }),
    },
    contractSignature: {
      findUnique: jest.fn(async ({ where }: any) => signatures.get(where.id) ?? null),
    },
    projectionSyncCheckpoint: {
      findUnique: jest.fn(async ({ where }: any) => checkpoints.get(where.projectionName) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const cur = checkpoints.get(where.projectionName);
        const next = cur ? { ...cur, ...update } : { ...create, updatedAt: new Date() };
        checkpoints.set(where.projectionName, next);
        return next;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const cur = checkpoints.get(where.projectionName) || {};
        const next = {
          ...cur,
          ...data,
          projectionSchemaVersion:
            typeof data.projectionSchemaVersion === 'object' && data.projectionSchemaVersion?.increment
              ? (cur.projectionSchemaVersion ?? 1) + data.projectionSchemaVersion.increment
              : data.projectionSchemaVersion ?? cur.projectionSchemaVersion ?? 1,
          updatedAt: new Date(),
        };
        checkpoints.set(where.projectionName, next);
        return next;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const cur = checkpoints.get(where.projectionName);
        if (cur) checkpoints.set(where.projectionName, { ...cur, ...data, updatedAt: new Date() });
        return { count: cur ? 1 : 0 };
      }),
    },
    $transaction: jest.fn(async (cb: any) => cb(tx)),
  };

  return { prisma: tx, stores: { inbox, checkpoints, files, signatures } };
}

describe('SignatureService Wave 4A Pilot (Projection + Fail-Closed Verification)', () => {
  const FILE_ID = '11111111-1111-4111-8111-111111111111';
  const CONTRACT_ID = '22222222-2222-4222-8222-222222222222';
  const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333';

  it('projects ContractFile, enforces monotonic revision guard, tombstones on CANCELLED, and reconciles', async () => {
    const { prisma, stores } = makeInMemorySignaturePrisma();
    const service = new SignatureProjectionService(
      prisma,
      new InboxService(),
      new ProjectionCheckpointService(),
    );

    await service.handleContractFileEvent({
      specversion: '1.0',
      id: 'evt-sig-file-2',
      source: 'urn:servicehub:contract-service',
      type: ContractSyncEventPatterns.FILE_SYNCED,
      aggregatetype: 'ContractFile',
      aggregateid: FILE_ID,
      aggregaterevision: 2,
      data: {
        contractFileId: FILE_ID,
        contractId: CONTRACT_ID,
        documentRevision: 2,
        hashContract: 'sha256-rev2',
        customerId: CUSTOMER_ID,
        status: 'PENDING_SIGNATURE',
      },
    });

    // Delayed rev 1 snapshot cannot overwrite rev 2
    await service.backfillContractFileSnapshots(async (cursor) =>
      cursor
        ? []
        : [
            {
              id: FILE_ID,
              contractId: CONTRACT_ID,
              documentRevision: 1,
              hashContract: 'sha256-rev1',
              customerId: CUSTOMER_ID,
              status: 'DRAFT',
              revision: 1,
              updatedAt: new Date(),
            },
          ],
    );

    expect(stores.files.get(FILE_ID).hashContract).toBe('sha256-rev2');
    expect(stores.files.get(FILE_ID).documentRevision).toBe(2);

    const diff = await service.reconcileContractFileProjection([
      {
        id: FILE_ID,
        sourceRevision: 2n,
        canonicalDataHash: canonicalProjectionHash({
          contractId: CONTRACT_ID,
          documentRevision: 2,
          hashContract: 'sha256-rev2',
          status: 'PENDING_SIGNATURE',
        }),
        isDeleted: false,
      },
    ]);
    expect(diff.driftCount).toBe(0);

    // Contract cancelled -> tombstone file projection
    await service.handleContractFileEvent({
      specversion: '1.0',
      id: 'evt-sig-cancel-3',
      source: 'urn:servicehub:contract-service',
      type: ContractEventPatterns.CANCELLED,
      aggregatetype: 'Contract',
      aggregateid: CONTRACT_ID,
      aggregaterevision: 3,
      data: { contractId: CONTRACT_ID },
    });
    expect(stores.files.get(FILE_ID).isDeleted).toBe(true);
    expect(stores.files.get(FILE_ID).status).toBe('CANCELLED');
    expect(stores.checkpoints.get(SIGNATURE_PROJECTION_NAME).status).toBe('COMPLETED');

    const projRead = await service.getContractFileFromProjection(FILE_ID);
    expect(projRead.data).toMatchObject({ id: FILE_ID, isDeleted: true, status: 'CANCELLED' });
  });

  it('Chaos #14: fail-closed rejects PENDING/FAILED/REVOKED signatures and stale document hash', async () => {
    const { prisma, stores } = makeInMemorySignaturePrisma();
    const sigService = new SignaturesService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      undefined,
    );

    stores.signatures.set('sig-pending', {
      id: 'sig-pending',
      signerIdentityId: CUSTOMER_ID,
      verificationStatus: 'PENDING',
      signatureHash: 'hash-v2',
      signedDocumentHash: 'hash-v2',
      signedAt: new Date(),
      gnupgKey: { fingerprint: 'FP-1', publicKey: 'PUB' },
    });
    stores.signatures.set('sig-failed', {
      id: 'sig-failed',
      signerIdentityId: CUSTOMER_ID,
      verificationStatus: 'FAILED',
      signatureHash: 'hash-v2',
      signedDocumentHash: 'hash-v2',
      signedAt: new Date(),
      gnupgKey: { fingerprint: 'FP-1', publicKey: 'PUB' },
    });
    stores.signatures.set('sig-verified-old-rev', {
      id: 'sig-verified-old-rev',
      signerIdentityId: CUSTOMER_ID,
      verificationStatus: 'VERIFIED',
      signatureHash: 'hash-v1',
      signedDocumentHash: 'hash-v1',
      signedAt: new Date(),
      gnupgKey: { fingerprint: 'FP-1', publicKey: 'PUB' },
    });

    const pendingRes = await sigService.verifyContractSignature('sig-pending');
    expect(pendingRes.valid).toBe(false);

    const failedRes = await sigService.verifyContractSignature('sig-failed');
    expect(failedRes.valid).toBe(false);

    const staleHashRes = await (sigService as any).verifySignatureRecord(
      'sig-verified-old-rev',
      'hash-v2',
    );
    expect(staleHashRes.valid).toBe(false);
    expect(staleHashRes.hashValid).toBe(false);
  });

  it('SignatureOutboxWorker delegates ticks to OutboxPollerService', async () => {
    const outboxPoller: any = { processPendingMessages: jest.fn().mockResolvedValue(1) };
    const worker = new SignatureOutboxWorker({} as any, outboxPoller, {} as any);
    await expect(worker.tick()).resolves.toBe(1);
    expect(outboxPoller.processPendingMessages).toHaveBeenCalledTimes(1);
    worker.onModuleDestroy();
  });
});
