import {
  BillingEventPatterns,
  canonicalProjectionHash,
  CatalogSyncEventPatterns,
  ContractSyncEventPatterns,
  IdentitySyncEventPatterns,
  InboxService,
  ProjectionCheckpointService,
  PROJECTION_REGISTRY,
  SignatureSyncEventPatterns,
} from '@app/common';
import { CONTRACT_PROJECTION_NAMES, ContractProjectionService } from './contract-projection.service';
import { ContractProjectionProducerService } from './contract-projection-producer.service';

function makeInMemoryContractPrisma() {
  const inbox = new Map<string, any>();
  const checkpoints = new Map<string, any>();
  const providers = new Map<string, any>();
  const users = new Map<string, any>();
  const rooms = new Map<string, any>();
  const prices = new Map<string, any>();
  const invoices = new Map<string, any>();
  const keys = new Map<string, any>();
  const signatures = new Map<string, any>();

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
    contractProviderProjection: {
      findUnique: jest.fn(async ({ where }: any) => providers.get(where.id) ?? null),
      findMany: jest.fn(async () => Array.from(providers.values())),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = providers.get(where.id) ? { ...providers.get(where.id), ...update } : { ...create };
        providers.set(where.id, next);
        return next;
      }),
    },
    contractUserDisplayProjection: {
      findUnique: jest.fn(async ({ where }: any) => users.get(where.id) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = users.get(where.id) ? { ...users.get(where.id), ...update } : { ...create };
        users.set(where.id, next);
        return next;
      }),
      deleteMany: jest.fn(async () => {
        users.clear();
        return { count: 0 };
      }),
      create: jest.fn(async ({ data }: any) => {
        users.set(data.id, data);
        return data;
      }),
    },
    contractRoomProjection: {
      findUnique: jest.fn(async ({ where }: any) => rooms.get(where.id) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = rooms.get(where.id) ? { ...rooms.get(where.id), ...update } : { ...create };
        rooms.set(where.id, next);
        return next;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [id, r] of rooms.entries()) {
          if (
            (where.propertyId && r.propertyId === where.propertyId) ||
            (where.blockId && r.blockId === where.blockId) ||
            (where.floorId && r.floorId === where.floorId) ||
            (where.roomTypeId && r.roomTypeId === where.roomTypeId)
          ) {
            rooms.set(id, { ...r, ...data });
            count++;
          }
        }
        return { count };
      }),
    },
    contractCatalogPriceProjection: {
      findUnique: jest.fn(async ({ where }: any) => prices.get(where.id) ?? null),
      findMany: jest.fn(async () => Array.from(prices.values())),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = prices.get(where.id) ? { ...prices.get(where.id), ...update } : { ...create };
        prices.set(where.id, next);
        return next;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [id, p] of prices.entries()) {
          if (
            (where.serviceId && p.serviceId === where.serviceId) ||
            (where.roomTypeId && p.roomTypeId === where.roomTypeId)
          ) {
            prices.set(id, { ...p, ...data });
            count++;
          }
        }
        return { count };
      }),
    },
    contractInvoiceSummaryProjection: {
      findUnique: jest.fn(async ({ where }: any) => invoices.get(where.id) ?? null),
      findMany: jest.fn(async () => Array.from(invoices.values())),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = invoices.get(where.id) ? { ...invoices.get(where.id), ...update } : { ...create };
        invoices.set(where.id, next);
        return next;
      }),
    },
    contractIdentityKeyProjection: {
      findUnique: jest.fn(async ({ where }: any) => keys.get(where.identityId) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = keys.get(where.identityId)
          ? { ...keys.get(where.identityId), ...update }
          : { ...create };
        keys.set(where.identityId, next);
        return next;
      }),
    },
    contractFileSignatureProjection: {
      findUnique: jest.fn(async ({ where }: any) => signatures.get(where.id) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const uk = where.contractFileId_documentRevision_signerRole_signerIdentityId;
        const id = uk
          ? `${uk.contractFileId}:${uk.documentRevision}:${uk.signerRole}:${uk.signerIdentityId}`
          : where.id;
        const next = signatures.get(id) ? { ...signatures.get(id), ...update } : { ...create };
        signatures.set(id, next);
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

  return { prisma: tx, stores: { checkpoints, providers, users, rooms, prices, invoices, keys, signatures } };
}

describe('ContractService Wave 4B Projections & Producers Scenarios', () => {
  const PROVIDER_ID = '11111111-1111-4111-8111-111111111111';
  const IDENTITY_ID = '22222222-2222-4222-8222-222222222222';
  const PROPERTY_ID = '33333333-3333-4333-8333-333333333333';
  const ROOM_ID = '44444444-4444-4444-8444-444444444444';
  const ROOM_TYPE_ID = '55555555-5555-4555-8555-555555555555';
  const SERVICE_ID = '66666666-6666-4666-8666-666666666666';
  const PRICE_ID = '77777777-7777-4777-8777-777777777777';
  const CONTRACT_ID = '88888888-8888-4888-8888-888888888888';
  const FILE_ID = '99999999-9999-4999-8999-999999999999';
  const INVOICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('Scenario S4: cascades Property/Block hierarchy changes onto ContractRoomProjection and rule updates onto ContractCatalogPriceProjection', async () => {
    const { prisma, stores } = makeInMemoryContractPrisma();
    const service = new ContractProjectionService(prisma, new InboxService(), new ProjectionCheckpointService());

    await service.handleRoomHierarchyEvent({
      specversion: '1.0',
      id: 'evt-room-1',
      source: 'urn:servicehub:catalog-service',
      type: CatalogSyncEventPatterns.ROOM_SYNCED,
      aggregatetype: 'Room',
      aggregateid: ROOM_ID,
      aggregaterevision: 1,
      data: {
        roomId: ROOM_ID,
        providerId: PROVIDER_ID,
        roomNumber: 'P.101',
        roomTypeId: ROOM_TYPE_ID,
        propertyId: PROPERTY_ID,
        propertyStatus: 'ACTIVE',
      },
    });

    await service.handleRoomHierarchyEvent({
      specversion: '1.0',
      id: 'evt-prop-2',
      source: 'urn:servicehub:catalog-service',
      type: CatalogSyncEventPatterns.PROPERTY_SYNCED,
      aggregatetype: 'Property',
      aggregateid: PROPERTY_ID,
      aggregaterevision: 2,
      data: { propertyId: PROPERTY_ID, propertyName: 'Khu Mới', status: 'INACTIVE' },
    });

    expect(stores.rooms.get(ROOM_ID)).toMatchObject({
      roomNumber: 'P.101',
      propertyName: 'Khu Mới',
      propertyStatus: 'INACTIVE',
    });

    await service.handleCatalogPriceEvent({
      specversion: '1.0',
      id: 'evt-price-1',
      source: 'urn:servicehub:catalog-service',
      type: CatalogSyncEventPatterns.SERVICE_PRICE_SYNCED,
      aggregatetype: 'ServicePrice',
      aggregateid: PRICE_ID,
      aggregaterevision: 1,
      data: {
        servicePriceId: PRICE_ID,
        serviceId: SERVICE_ID,
        providerId: PROVIDER_ID,
        serviceName: 'Dịch vụ Điện',
        price: 3500,
        unit: 'kWh',
      },
    });
    await service.handleCatalogPriceEvent({
      specversion: '1.0',
      id: 'evt-rule-2',
      source: 'urn:servicehub:catalog-service',
      type: CatalogSyncEventPatterns.BILLING_RULE_SYNCED,
      aggregatetype: 'ServiceBillingRule',
      aggregateid: SERVICE_ID,
      aggregaterevision: 2,
      data: { serviceId: SERVICE_ID, billingFrequency: 'RECURRING', calculationMethod: 'METERED' },
    });

    expect(stores.prices.get(PRICE_ID).billingRuleJson).toMatchObject({
      billingFrequency: 'RECURRING',
      calculationMethod: 'METERED',
    });
  });

  it('Scenario S5 & S6: rejects non-VERIFIED signatures, enforces PII erasure tombstone, reconciles providers, and keeps billing.invoice_cancelled.v1 RESERVED until Wave 5', async () => {
    const { prisma, stores } = makeInMemoryContractPrisma();
    const service = new ContractProjectionService(prisma, new InboxService(), new ProjectionCheckpointService());

    // Fail-closed: PENDING signature ignored
    const ignored = await service.handlePartySignedEvent({
      specversion: '1.0',
      id: 'evt-sig-pending',
      source: 'urn:servicehub:signature-service',
      type: SignatureSyncEventPatterns.PARTY_SIGNED,
      aggregatetype: 'ContractSignature',
      aggregateid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      aggregaterevision: 1,
      data: {
        contractFileId: FILE_ID,
        contractId: CONTRACT_ID,
        documentRevision: 2,
        hashContract: 'hash-2',
        signerIdentityId: IDENTITY_ID,
        signerRole: 'CUSTOMER',
        keyFingerprint: 'FP-1',
        verificationStatus: 'PENDING',
      },
    });
    expect(ignored.applied).toBe(false);
    expect(stores.signatures.size).toBe(0);

    // VERIFIED signature accepted
    await service.handlePartySignedEvent({
      specversion: '1.0',
      id: 'evt-sig-verified',
      source: 'urn:servicehub:signature-service',
      type: SignatureSyncEventPatterns.PARTY_SIGNED,
      aggregatetype: 'ContractSignature',
      aggregateid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      aggregaterevision: 2,
      data: {
        contractFileId: FILE_ID,
        contractId: CONTRACT_ID,
        documentRevision: 2,
        hashContract: 'hash-2',
        signerIdentityId: IDENTITY_ID,
        signerRole: 'CUSTOMER',
        keyFingerprint: 'FP-1',
        verificationStatus: 'VERIFIED',
      },
    });
    expect(stores.signatures.size).toBe(1);

    // PII erasure prevents subsequent snapshot resurrection
    await service.handlePiiErased({
      specversion: '1.0',
      id: 'evt-pii-erase',
      source: 'urn:servicehub:identity-service',
      type: IdentitySyncEventPatterns.PII_ERASED,
      aggregatetype: 'Identity',
      aggregateid: IDENTITY_ID,
      aggregaterevision: 2,
      data: { identityId: IDENTITY_ID },
    });
    await service.handleUserDisplaySynced({
      specversion: '1.0',
      id: 'evt-user-late',
      source: 'urn:servicehub:identity-service',
      type: IdentitySyncEventPatterns.USER_DISPLAY_SYNCED,
      aggregatetype: 'Identity',
      aggregateid: IDENTITY_ID,
      aggregaterevision: 3,
      data: { identityId: IDENTITY_ID, fullName: 'Trần Văn B', isEkycVerified: true },
    });
    expect(stores.users.get(IDENTITY_ID)).toMatchObject({
      fullName: 'Deleted User',
      isEkycVerified: false,
      isDeleted: true,
    });

    // Invoice summary projection updates on PAID
    await service.handleInvoiceSummaryEvent({
      specversion: '1.0',
      id: 'evt-inv-paid',
      source: 'urn:servicehub:billing-service',
      type: BillingEventPatterns.INVOICE_PAID,
      aggregatetype: 'Invoice',
      aggregateid: INVOICE_ID,
      aggregaterevision: 2,
      data: { invoiceId: INVOICE_ID, contractId: CONTRACT_ID, providerId: PROVIDER_ID, total: 500000 },
    });
    expect(stores.invoices.get(INVOICE_ID).status).toBe('PAID');

    // Consumer-First boundary check: billing.invoice_cancelled.v1 activated in Wave 5
    expect(PROJECTION_REGISTRY.contract_projections.status).toBe('ACTIVE');
    expect(PROJECTION_REGISTRY.contract_projections.routingKeys).toContain('billing.invoice_cancelled.v1');

    // Reconcile & Shadow Rebuild
    await service.backfillProviderSnapshots(async (cursor) =>
      cursor ? [] : [{ id: PROVIDER_ID, identityId: IDENTITY_ID, providerName: 'Prov 1', status: 'ACTIVE', revision: 1, updatedAt: new Date() }],
    );
    const diff = await service.reconcileProviderProjection([
      {
        id: PROVIDER_ID,
        sourceRevision: 1n,
        canonicalDataHash: canonicalProjectionHash({ identityId: IDENTITY_ID, providerName: 'Prov 1', status: 'ACTIVE' }),
        isDeleted: false,
      },
    ]);
    expect(diff.driftCount).toBe(0);

    const rebuilt = await service.rebuildUserDisplayProjection(async (cursor) =>
      cursor ? [] : [{ id: IDENTITY_ID, fullName: 'Should stay masked', piiErasedAt: new Date(), revision: 5 }],
    );
    expect(rebuilt.rowsRebuilt).toBe(1);
    expect(stores.checkpoints.get(CONTRACT_PROJECTION_NAMES.PROVIDER).status).toBe('COMPLETED');
  });

  it('Scenario S7: ContractProjectionProducerService enqueues CONTRACT_SYNCED and FILE_SYNCED inside local TX', async () => {
    const outboxEvents: any[] = [];
    const tx: any = {
      outboxMessage: {},
      contractProviderProjection: {
        findUnique: jest.fn(async () => ({ identityId: 'ident-prov-1' })),
      },
    };
    const outboxService: any = {
      enqueueEvent: jest.fn(async (_tx: any, evt: any) => {
        outboxEvents.push(evt);
        return { id: 'evt-1', streamSequence: null };
      }),
    };
    const producer = new ContractProjectionProducerService(tx, outboxService);

    await producer.enqueueContractSynced(
      tx,
      {
        id: CONTRACT_ID,
        contractNumber: 'CTR-001',
        providerId: PROVIDER_ID,
        customerId: IDENTITY_ID,
        status: 'ACTIVE',
        startDate: new Date(),
        revision: 4,
      },
      [{ servicePriceId: PRICE_ID, quantity: 2 }],
    );
    await producer.enqueueContractFileSynced(
      tx,
      { id: FILE_ID, contractId: CONTRACT_ID, hashContract: 'hash-rev3', revision: 3 },
      { providerId: PROVIDER_ID, customerId: IDENTITY_ID },
    );

    expect(outboxEvents.map((e) => e.eventType)).toEqual([
      ContractSyncEventPatterns.CONTRACT_SYNCED,
      ContractSyncEventPatterns.FILE_SYNCED,
    ]);
    expect(outboxEvents[1].payload.providerIdentityId).toBe('ident-prov-1');
    expect(outboxEvents[1].payload.documentRevision).toBe(3);
  });

  it('Scenario S8: handleInvoiceSummaryEvent parses INVOICE_ISSUED (totalAmount/dueDate) and preserves purpose', async () => {
    const { prisma, stores } = makeInMemoryContractPrisma();
    const service = new ContractProjectionService(prisma, new InboxService(), new ProjectionCheckpointService());

    const dueIso = '2026-12-30T00:00:00.000Z';
    await service.handleInvoiceSummaryEvent({
      id: 'evt-inv-issued-1',
      type: BillingEventPatterns.INVOICE_ISSUED,
      source: 'servicehub.billing',
      aggregateid: '99999999-9999-4999-8999-999999999999',
      aggregaterevision: 1,
      time: new Date().toISOString(),
      data: {
        invoiceId: '99999999-9999-4999-8999-999999999999',
        contractId: CONTRACT_ID,
        providerId: PROVIDER_ID,
        customerId: IDENTITY_ID,
        purpose: 'CONTRACT_DEPOSIT',
        totalAmount: 1500000,
        dueDate: dueIso,
      },
    });

    const projected = stores.invoices.get('99999999-9999-4999-8999-999999999999');
    expect(Number(projected.total)).toBe(1500000);
    expect(projected.purpose).toBe('CONTRACT_DEPOSIT');
    expect(projected.dueAt).toEqual(new Date(dueIso));
  });
});
