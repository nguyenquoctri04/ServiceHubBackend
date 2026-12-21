import {
  BillingSyncEventPatterns,
  canonicalProjectionHash,
  CatalogSyncEventPatterns,
  ContractEventPatterns,
  ContractSyncEventPatterns,
  IdentitySyncEventPatterns,
  InboxService,
  ProjectionCheckpointService,
} from '@app/common';
import { BILLING_PROJECTION_NAMES, BillingProjectionService } from './billing-projection.service';
import { BillingProjectionProducerService } from './billing-projection-producer.service';
import { MetersService } from '../meters/meters.service';

function makeInMemoryBillingPrisma() {
  const inbox = new Map<string, any>();
  const checkpoints = new Map<string, any>();
  const contracts = new Map<string, any>();
  const periods = new Map<string, any>();
  const rooms = new Map<string, any>();
  const prices = new Map<string, any>();
  const providers = new Map<string, any>();
  const customers = new Map<string, any>();

  const tx: any = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join(' ');
      if (sql.includes('INSERT INTO inbox_message')) {
        const [consumerName, source, messageId, , , , , , , payloadHash] = values;
        const k = `${consumerName}:${source}:${messageId}`;
        if (inbox.has(k)) return [];
        inbox.set(k, { payload_hash: payloadHash });
        return [{ message_id: messageId }];
      }
      if (sql.includes('SELECT payload_hash')) {
        const [consumerName, source, messageId] = values;
        const rec = inbox.get(`${consumerName}:${source}:${messageId}`);
        return rec ? [{ payload_hash: rec.payload_hash }] : [];
      }
      return [];
    }),
    billingContractProjection: {
      findUnique: jest.fn(async ({ where }: any) => contracts.get(where.id) ?? null),
      findMany: jest.fn(async ({ where }: any) =>
        Array.from(contracts.values()).filter(
          (c) => (!where?.providerId || c.providerId === where.providerId) && (!where?.id?.in || where.id.in.includes(c.id)),
        ),
      ),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = contracts.get(where.id) ? { ...contracts.get(where.id), ...update } : { ...create };
        contracts.set(where.id, next);
        return next;
      }),
      deleteMany: jest.fn(async () => {
        contracts.clear();
        return { count: 0 };
      }),
      create: jest.fn(async ({ data }: any) => {
        contracts.set(data.id, data);
        return data;
      }),
    },
    billingPeriodProjection: {
      findUnique: jest.fn(async ({ where }: any) => periods.get(where.id) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = periods.get(where.id) ? { ...periods.get(where.id), ...update } : { ...create };
        periods.set(where.id, next);
        return next;
      }),
    },
    billingRoomProjection: {
      findUnique: jest.fn(async ({ where }: any) => rooms.get(where.id) ?? null),
      findMany: jest.fn(async ({ where }: any) =>
        Array.from(rooms.values()).filter(
          (r) => (!where?.providerId || r.providerId === where.providerId) && (!where?.id?.in || where.id.in.includes(r.id)),
        ),
      ),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = rooms.get(where.id) ? { ...rooms.get(where.id), ...update } : { ...create };
        rooms.set(where.id, next);
        return next;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [id, r] of rooms.entries()) {
          if (where.floorId && r.floorId === where.floorId) {
            rooms.set(id, { ...r, ...data });
            count++;
          }
        }
        return { count };
      }),
    },
    billingCatalogPriceProjection: {
      findUnique: jest.fn(async ({ where }: any) => prices.get(where.id) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = prices.get(where.id) ? { ...prices.get(where.id), ...update } : { ...create };
        prices.set(where.id, next);
        return next;
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    billingProviderDisplayProjection: {
      findUnique: jest.fn(async ({ where }: any) => providers.get(where.id) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = providers.get(where.id) ? { ...providers.get(where.id), ...update } : { ...create };
        providers.set(where.id, next);
        return next;
      }),
    },
    billingCustomerDisplayProjection: {
      findUnique: jest.fn(async ({ where }: any) => customers.get(where.id) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = customers.get(where.id) ? { ...customers.get(where.id), ...update } : { ...create };
        customers.set(where.id, next);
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
    meter: { findMany: jest.fn().mockResolvedValue([{ id: 'meter-1', roomId: '44444444-4444-4444-8444-444444444444' }]) },
    meterReading: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(async (cb: any) => cb(tx)),
  };

  return { prisma: tx, stores: { checkpoints, contracts, periods, rooms, providers, customers } };
}

describe('BillingService Wave 4B Projections & Degraded Mode Scenarios', () => {
  const PROVIDER_ID = '11111111-1111-4111-8111-111111111111';
  const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
  const CONTRACT_ID = '33333333-3333-4333-8333-333333333333';
  const ROOM_ID = '44444444-4444-4444-8444-444444444444';
  const PRICE_ID = '55555555-5555-4555-8555-555555555555';

  it('Scenario S8 & S9: guards contract monotonic revision, cascades Floor status to BillingRoomProjection, and stores zero bank PII', async () => {
    const { prisma, stores } = makeInMemoryBillingPrisma();
    const service = new BillingProjectionService(prisma, new InboxService(), new ProjectionCheckpointService());

    await service.handleContractEvent({
      specversion: '1.0',
      id: 'evt-ctr-3',
      source: 'urn:servicehub:contract-service',
      type: ContractEventPatterns.TERMINATED,
      aggregatetype: 'Contract',
      aggregateid: CONTRACT_ID,
      aggregaterevision: 3,
      data: {
        contractId: CONTRACT_ID,
        contractNumber: 'CTR-009',
        providerId: PROVIDER_ID,
        customerId: CUSTOMER_ID,
        roomId: ROOM_ID,
        servicesJson: [{ servicePriceId: PRICE_ID, quantity: 1 }],
      },
    });

    // Late revision 1 must not resurrect ACTIVE
    await service.handleContractEvent({
      specversion: '1.0',
      id: 'evt-ctr-1-late',
      source: 'urn:servicehub:contract-service',
      type: ContractEventPatterns.ACTIVATED,
      aggregatetype: 'Contract',
      aggregateid: CONTRACT_ID,
      aggregaterevision: 1,
      data: { contractId: CONTRACT_ID, providerId: PROVIDER_ID, customerId: CUSTOMER_ID },
    });
    expect(stores.contracts.get(CONTRACT_ID).status).toBe('TERMINATED');

    // Floor status cascade updates room projection
    await service.handleRoomHierarchyEvent({
      specversion: '1.0',
      id: 'evt-room-1',
      source: 'urn:servicehub:catalog-service',
      type: CatalogSyncEventPatterns.ROOM_SYNCED,
      aggregatetype: 'Room',
      aggregateid: ROOM_ID,
      aggregaterevision: 1,
      data: { roomId: ROOM_ID, providerId: PROVIDER_ID, roomNumber: '202', floorId: CUSTOMER_ID },
    });
    await service.handleRoomHierarchyEvent({
      specversion: '1.0',
      id: 'evt-floor-2',
      source: 'urn:servicehub:catalog-service',
      type: CatalogSyncEventPatterns.FLOOR_SYNCED,
      aggregatetype: 'Floor',
      aggregateid: CUSTOMER_ID,
      aggregaterevision: 2,
      data: { floorId: CUSTOMER_ID, status: 'INACTIVE' },
    });
    expect(stores.rooms.get(ROOM_ID).floorStatus).toBe('INACTIVE');

    // Provider/Customer display projections store zero bank account PII
    await service.handleProviderDisplayEvent({
      specversion: '1.0',
      id: 'evt-prov-1',
      source: 'urn:servicehub:identity-service',
      type: IdentitySyncEventPatterns.PROVIDER_SYNCED,
      aggregatetype: 'Provider',
      aggregateid: PROVIDER_ID,
      aggregaterevision: 1,
      data: { providerId: PROVIDER_ID, providerName: 'Prov', status: 'ACTIVE', bin: '970436', numberCard: 'SECRET' },
    });
    expect(stores.providers.get(PROVIDER_ID)).not.toHaveProperty('bin');
    expect(stores.providers.get(PROVIDER_ID)).not.toHaveProperty('numberCard');

    // Reconcile & Shadow Rebuild
    const diff = await service.reconcileContractProjection([
      {
        id: CONTRACT_ID,
        sourceRevision: 3n,
        canonicalDataHash: canonicalProjectionHash({
          status: 'TERMINATED',
          isExecutionPaused: false,
          settlementStatus: 'NONE',
        }),
        isDeleted: false,
      },
    ]);
    expect(diff.driftCount).toBe(0);

    const rebuilt = await service.rebuildContractProjection(async (cursor) =>
      cursor
        ? []
        : [
            {
              id: CONTRACT_ID,
              contractNumber: 'CTR-009',
              providerId: PROVIDER_ID,
              customerId: CUSTOMER_ID,
              roomId: ROOM_ID,
              status: 'TERMINATED',
              startDate: new Date(),
              revision: 3,
            },
          ],
    );
    expect(rebuilt.rowsRebuilt).toBe(1);
    expect(stores.checkpoints.get(BILLING_PROJECTION_NAMES.CONTRACT).status).toBe('COMPLETED');
  });

  it('Scenario S10: MetersService uses local BillingRoomProjection/BillingContractProjection when COMPLETED and returns _meta on degraded RPC fallback', async () => {
    const { prisma, stores } = makeInMemoryBillingPrisma();
    const billingProj = new BillingProjectionService(prisma, new InboxService(), new ProjectionCheckpointService());
    const secureRpc = { send: jest.fn().mockRejectedValue(new Error('Catalog RPC down')) };

    const metersService = new MetersService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      secureRpc as any,
      undefined,
      billingProj,
    );

    // 1. Checkpoints IDLE -> falls back to RPC and reports explicit _meta (no silent catch!)
    const degradedPreview = await metersService.previewImport(PROVIDER_ID, [
      { meterId: 'meter-1', roomId: ROOM_ID, value: 120 },
    ] as any);
    expect(degradedPreview._meta).toEqual(
      expect.objectContaining({
        degraded: true,
        unavailableDependencies: ['catalog-service'],
      }),
    );

    // 2. When ROOM & CONTRACT projections reach COMPLETED -> zero RPC calls
    secureRpc.send.mockClear();
    stores.rooms.set(ROOM_ID, { id: ROOM_ID, providerId: PROVIDER_ID, roomNumber: '202', isDeleted: false });
    stores.contracts.set(CONTRACT_ID, { id: CONTRACT_ID, providerId: PROVIDER_ID, isDeleted: false });
    stores.checkpoints.set(BILLING_PROJECTION_NAMES.ROOM, {
      projectionName: BILLING_PROJECTION_NAMES.ROOM,
      status: 'COMPLETED',
      lastDriftCount: 0,
      snapshotCompletedAt: new Date(),
    });
    stores.checkpoints.set(BILLING_PROJECTION_NAMES.CONTRACT, {
      projectionName: BILLING_PROJECTION_NAMES.CONTRACT,
      status: 'COMPLETED',
      lastDriftCount: 0,
      snapshotCompletedAt: new Date(),
    });

    const projPreview = await metersService.previewImport(PROVIDER_ID, [
      { meterId: 'meter-1', roomId: ROOM_ID, contractId: CONTRACT_ID, value: 120 },
    ] as any);
    expect(secureRpc.send).not.toHaveBeenCalled();
    expect(projPreview.preview[0].isValid).toBe(true);
    expect(projPreview._meta).toBeUndefined();
  });

  it('Scenario S6: BillingProjectionProducerService enqueues INVOICE_SUMMARY_SYNCED & ROOM_SYNCED updates hierarchy', async () => {
    const outboxEvents: any[] = [];
    const tx: any = { outboxMessage: {} };
    const outboxService: any = {
      enqueueEvent: jest.fn(async (_tx: any, evt: any) => {
        outboxEvents.push(evt);
        return { id: 'evt-inv-1', streamSequence: null };
      }),
    };
    const producer = new BillingProjectionProducerService(tx, outboxService);
    await producer.enqueueInvoiceSummarySynced(tx, {
      id: INVOICE_ID,
      contractId: CONTRACT_ID,
      providerId: PROVIDER_ID,
      customerId: CUSTOMER_ID,
      purpose: 'SERVICE',
      status: 'PAID',
      total: 500000,
      paidAmount: 500000,
      revision: 2,
    });

    expect(outboxEvents).toHaveLength(1);
    expect(outboxEvents[0].eventType).toBe(BillingSyncEventPatterns.INVOICE_SUMMARY_SYNCED);
    expect(outboxEvents[0].payload.purpose).toBe('SERVICE');
    expect(outboxEvents[0].payload.total).toBe(500000);

    const { prisma: roomPrisma, stores } = makeInMemoryBillingPrisma();
    const billingProj = new BillingProjectionService(roomPrisma, new InboxService(), new ProjectionCheckpointService());
    await billingProj.handleRoomHierarchyEvent({
      id: 'evt-room-1',
      type: CatalogSyncEventPatterns.ROOM_SYNCED,
      source: 'servicehub.catalog',
      aggregateid: ROOM_ID,
      aggregaterevision: 1,
      time: new Date().toISOString(),
      data: { roomId: ROOM_ID, providerId: PROVIDER_ID, roomNumber: '202', roomTypeId: 'rt-1' },
    });
    await billingProj.handleRoomHierarchyEvent({
      id: 'evt-room-2',
      type: CatalogSyncEventPatterns.ROOM_SYNCED,
      source: 'servicehub.catalog',
      aggregateid: ROOM_ID,
      aggregaterevision: 2,
      time: new Date().toISOString(),
      data: {
        roomId: ROOM_ID,
        providerId: PROVIDER_ID,
        roomNumber: '202B',
        roomTypeId: 'rt-2',
        roomTypeName: 'Deluxe',
        floorId: 'fl-2',
        floorName: 'Tầng 2',
        blockId: 'blk-2',
        blockName: 'Tòa B',
        propertyId: 'prop-2',
        propertyName: 'Trọ Xanh',
      },
    });

    expect(stores.rooms.get(ROOM_ID).blockId).toBe('blk-2');
    expect(stores.rooms.get(ROOM_ID).propertyName).toBe('Trọ Xanh');
    expect(stores.rooms.get(ROOM_ID).roomTypeName).toBe('Deluxe');
  });
});

const INVOICE_ID = '55555555-5555-4555-8555-555555555555';
