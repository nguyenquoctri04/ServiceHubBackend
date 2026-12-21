import {
  canonicalProjectionHash,
  CatalogSyncEventPatterns,
  ContractEventPatterns,
  IdentitySyncEventPatterns,
  InboxService,
  ProjectionCheckpointService,
} from '@app/common';
import { PropertiesService } from '../property/properties.service';
import { CatalogOutboxWorker } from './catalog-outbox.worker';
import {
  CATALOG_PROJECTION_NAMES,
  CatalogProjectionService,
} from './catalog-projection.service';

function makeInMemoryCatalogPrisma() {
  const inbox = new Map<string, any>();
  const checkpoints = new Map<string, any>();
  const providers = new Map<string, any>();
  const users = new Map<string, any>();
  const restrictions = new Map<string, any>();
  const usages = new Map<string, any>();
  const popularities = new Map<string, any>();

  const tx: any = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join(' ');
      if (sql.includes('INSERT INTO inbox_message')) {
        const [consumerName, source, messageId, , , , , , , payloadHash] = values;
        const key = `${consumerName}:${source}:${messageId}`;
        if (inbox.has(key)) {
          return [];
        }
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
    catalogProviderProjection: {
      findUnique: jest.fn(async ({ where }: any) => providers.get(where.id) ?? null),
      findMany: jest.fn(async () => Array.from(providers.values())),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const cur = providers.get(where.id);
        const next = cur ? { ...cur, ...update } : { ...create };
        providers.set(where.id, next);
        return next;
      }),
    },
    catalogUserDisplayProjection: {
      findUnique: jest.fn(async ({ where }: any) => users.get(where.id) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const cur = users.get(where.id);
        const next = cur ? { ...cur, ...update } : { ...create };
        users.set(where.id, next);
        return next;
      }),
    },
    catalogRestrictionProjection: {
      findUnique: jest.fn(async ({ where }: any) => restrictions.get(where.id) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const cur = restrictions.get(where.id);
        const next = cur ? { ...cur, ...update } : { ...create };
        restrictions.set(where.id, next);
        return next;
      }),
    },
    catalogServiceContractUsageProjection: {
      findUnique: jest.fn(async ({ where }: any) => {
        const k = `${where.contractId_serviceId.contractId}:${where.contractId_serviceId.serviceId}`;
        return usages.get(k) ?? null;
      }),
      findMany: jest.fn(async ({ where, take, cursor, skip }: any) => {
        let rows = Array.from(usages.values());
        if (where?.contractId) {
          rows = rows.filter((r) => r.contractId === where.contractId);
        }
        rows.sort((a, b) => a.id.localeCompare(b.id));
        if (cursor?.id) {
          const idx = rows.findIndex((r) => r.id === cursor.id);
          rows = idx >= 0 ? rows.slice(idx + (skip ?? 0)) : [];
        }
        return take ? rows.slice(0, take) : rows;
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const k = `${where.contractId_serviceId.contractId}:${where.contractId_serviceId.serviceId}`;
        const cur = usages.get(k);
        const next = cur
          ? { ...cur, ...update }
          : { id: `usage-${usages.size + 1}`, ...create };
        usages.set(k, next);
        return next;
      }),
    },
    catalogServicePopularityProjection: {
      findUnique: jest.fn(async ({ where }: any) => popularities.get(where.serviceId) ?? null),
      findMany: jest.fn(async () => Array.from(popularities.values())),
      deleteMany: jest.fn(async () => {
        popularities.clear();
        return { count: 0 };
      }),
      create: jest.fn(async ({ data }: any) => {
        popularities.set(data.serviceId, { ...data, updatedAt: new Date() });
        return popularities.get(data.serviceId);
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const cur = popularities.get(where.serviceId);
        const next = cur ? { ...cur, ...update } : { ...create };
        popularities.set(where.serviceId, next);
        return next;
      }),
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

  return { prisma: tx, stores: { inbox, checkpoints, providers, users, restrictions, usages, popularities } };
}

describe('CatalogProjectionService (Wave 4A Pilot — Chaos #9, #10, #11)', () => {
  const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
  const CONTRACT_A = '22222222-2222-4222-8222-222222222222';
  const CONTRACT_B = '33333333-3333-4333-8333-333333333333';
  const PROVIDER_ID = '44444444-4444-4444-8444-444444444444';
  const IDENTITY_ID = '55555555-5555-4555-8555-555555555555';

  it('Chaos #11: computes accurate 2-table popularity deltas across multiple concurrent contracts without cross-contract revision overwrites', async () => {
    const { prisma, stores } = makeInMemoryCatalogPrisma();
    const service = new CatalogProjectionService(
      prisma,
      new InboxService(),
      new ProjectionCheckpointService(),
    );

    // Contract A activates Service S (rev 1) -> active=1, total=1
    await service.handleContractLifecycleForPopularity({
      specversion: '1.0',
      id: 'evt-a1',
      source: 'urn:servicehub:contract-service',
      type: ContractEventPatterns.ACTIVATED,
      aggregatetype: 'Contract',
      aggregateid: CONTRACT_A,
      aggregaterevision: 1,
      data: { contractId: CONTRACT_A, serviceIds: [SERVICE_ID] },
    });

    // Contract B activates the same Service S (rev 1) -> active=2, total=2
    await service.handleContractLifecycleForPopularity({
      specversion: '1.0',
      id: 'evt-b1',
      source: 'urn:servicehub:contract-service',
      type: ContractEventPatterns.ACTIVATED,
      aggregatetype: 'Contract',
      aggregateid: CONTRACT_B,
      aggregaterevision: 1,
      data: { contractId: CONTRACT_B, serviceIds: [SERVICE_ID] },
    });

    expect(stores.popularities.get(SERVICE_ID)).toEqual(
      expect.objectContaining({ activeContractCount: 2, totalUsageCount: 2 }),
    );

    // Duplicate delivery of evt-b1 -> idempotent no-op
    const dup = await service.handleContractLifecycleForPopularity({
      specversion: '1.0',
      id: 'evt-b1',
      source: 'urn:servicehub:contract-service',
      type: ContractEventPatterns.ACTIVATED,
      aggregatetype: 'Contract',
      aggregateid: CONTRACT_B,
      aggregaterevision: 1,
      data: { contractId: CONTRACT_B, serviceIds: [SERVICE_ID] },
    });
    expect(dup.duplicate).toBe(true);
    expect(stores.popularities.get(SERVICE_ID).activeContractCount).toBe(2);

    // Contract A terminates (rev 2) -> active=1, total=2
    await service.handleContractLifecycleForPopularity({
      specversion: '1.0',
      id: 'evt-a2',
      source: 'urn:servicehub:contract-service',
      type: ContractEventPatterns.TERMINATED,
      aggregatetype: 'Contract',
      aggregateid: CONTRACT_A,
      aggregaterevision: 2,
      data: { contractId: CONTRACT_A },
    });

    expect(stores.popularities.get(SERVICE_ID)).toEqual(
      expect.objectContaining({ activeContractCount: 1, totalUsageCount: 2 }),
    );

    // Chaos #9: Out-of-order delayed event for Contract A (rev 1) must NOT reactivate it
    await service.handleContractLifecycleForPopularity({
      specversion: '1.0',
      id: 'evt-a1-late',
      source: 'urn:servicehub:contract-service',
      type: ContractEventPatterns.ACTIVATED,
      aggregatetype: 'Contract',
      aggregateid: CONTRACT_A,
      aggregaterevision: 1,
      data: { contractId: CONTRACT_A, serviceIds: [SERVICE_ID] },
    });
    expect(stores.popularities.get(SERVICE_ID).activeContractCount).toBe(1);

    // Independent Shadow Rebuild produces identical counters
    const rebuilt = await service.rebuildPopularityFromUsageProjection();
    expect(rebuilt.rowsRebuilt).toBe(2);
    expect(stores.popularities.get(SERVICE_ID)).toEqual(
      expect.objectContaining({ activeContractCount: 1, totalUsageCount: 2 }),
    );
  });

  it('Chaos #9 & #10: backfill does not overwrite newer live revision and PII erasure tombstone prevents name resurrection', async () => {
    const { prisma, stores } = makeInMemoryCatalogPrisma();
    const service = new CatalogProjectionService(
      prisma,
      new InboxService(),
      new ProjectionCheckpointService(),
    );

    // Live event arrives at rev 5
    await service.handleProviderSynced({
      specversion: '1.0',
      id: 'evt-prov-5',
      source: 'urn:servicehub:identity-service',
      type: IdentitySyncEventPatterns.PROVIDER_SYNCED,
      aggregatetype: 'Provider',
      aggregateid: PROVIDER_ID,
      aggregaterevision: 5,
      data: { providerId: PROVIDER_ID, identityId: IDENTITY_ID, providerName: 'Live Name v5', status: 'ACTIVE' },
    });

    // Stale backfill snapshot arrives with rev 3 -> skipped by monotonic revision guard
    const backfill = await service.backfillProviderSnapshots(async (cursor) =>
      cursor
        ? []
        : [
            {
              id: PROVIDER_ID,
              identityId: IDENTITY_ID,
              providerName: 'Stale Snapshot v3',
              status: 'ACTIVE',
              revision: 3,
              updatedAt: new Date(),
            },
          ],
    );
    expect(backfill.rowsApplied).toBe(0);
    expect(stores.providers.get(PROVIDER_ID).providerName).toBe('Live Name v5');

    // Reconciliation detects 0 drift against matching source bucket
    const diff = await service.reconcileProviderProjection([
      {
        id: PROVIDER_ID,
        sourceRevision: 5n,
        canonicalDataHash: canonicalProjectionHash({
          identityId: IDENTITY_ID,
          providerName: 'Live Name v5',
          status: 'ACTIVE',
          logoUrl: null,
        }),
        isDeleted: false,
      },
    ]);
    expect(diff.driftCount).toBe(0);
    expect(stores.checkpoints.get(CATALOG_PROJECTION_NAMES.PROVIDER).status).toBe('COMPLETED');

    // PII Erasure sets tombstone at rev 2, then rev 3 sync cannot resurrect fullName
    await service.handlePiiErased({
      specversion: '1.0',
      id: 'evt-erase-2',
      source: 'urn:servicehub:identity-service',
      type: IdentitySyncEventPatterns.PII_ERASED,
      aggregatetype: 'Identity',
      aggregateid: IDENTITY_ID,
      aggregaterevision: 2,
      data: { identityId: IDENTITY_ID },
    });
    await service.handleUserDisplaySynced({
      specversion: '1.0',
      id: 'evt-user-3',
      source: 'urn:servicehub:identity-service',
      type: IdentitySyncEventPatterns.USER_DISPLAY_SYNCED,
      aggregatetype: 'Identity',
      aggregateid: IDENTITY_ID,
      aggregaterevision: 3,
      data: { identityId: IDENTITY_ID, fullName: 'Nguyen Van A' },
    });
    expect(stores.users.get(IDENTITY_ID).fullName).toBe('Deleted User');
    expect(stores.users.get(IDENTITY_ID).piiErasedAt).toBeInstanceOf(Date);
  });

  it('CatalogOutboxWorker delegates ticks to OutboxPollerService', async () => {
    const outboxPoller: any = { processPendingMessages: jest.fn().mockResolvedValue(2) };
    const worker = new CatalogOutboxWorker({} as any, outboxPoller, {} as any);
    await expect(worker.tick()).resolves.toBe(2);
    expect(outboxPoller.processPendingMessages).toHaveBeenCalledTimes(1);
    worker.onModuleDestroy();
  });

  it('PropertiesService emits ROOM_SYNCED tombstone inside $transaction when deleting a room', async () => {
    const outboxEvents: any[] = [];
    const tx: any = {
      outboxMessage: {},
      room: {
        findFirst: jest.fn().mockResolvedValue({
          id: '11111111-1111-4111-8111-111111111111',
          floorId: '22222222-2222-4222-8222-222222222222',
          roomTypeId: '33333333-3333-4333-8333-333333333333',
          revision: 4,
        }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const outboxService: any = {
      enqueueEvent: jest.fn(async (_tx: any, params: any) => {
        outboxEvents.push(params);
        return { id: 'evt-1', streamSequence: null };
      }),
    };

    const prevFlag = process.env.CQRS_FORCE_EMIT_SYNC_EVENTS;
    process.env.CQRS_FORCE_EMIT_SYNC_EVENTS = 'true';
    try {
      const propService = new PropertiesService(
        tx,
        { geocode: jest.fn() } as any,
        new InboxService(),
        outboxService,
      );
      await propService.deleteRoom('provider-1', '11111111-1111-4111-8111-111111111111');
      expect(outboxEvents).toHaveLength(1);
      expect(outboxEvents[0]).toMatchObject({
        eventType: CatalogSyncEventPatterns.ROOM_SYNCED,
        aggregateType: 'Room',
        aggregateRevision: 5,
        payload: expect.objectContaining({ isDeleted: true }),
      });
    } finally {
      if (prevFlag === undefined) {
        delete process.env.CQRS_FORCE_EMIT_SYNC_EVENTS;
      } else {
        process.env.CQRS_FORCE_EMIT_SYNC_EVENTS = prevFlag;
      }
    }
  });
});
