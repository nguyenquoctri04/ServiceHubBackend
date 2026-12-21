import {
  canonicalProjectionHash,
  compareShadowBuckets,
  extractCloudEventMetadata,
  ProjectionCheckpointService,
  runCursorBackfill,
  runShadowRebuild,
  shouldApplyProjectionRevision,
} from './index';
import { isAllowedEventSource } from '../constants/event.patterns';
import {
  CatalogSyncEventPatterns,
  SignatureSyncEventPatterns,
} from '../constants/cqrs-event.patterns';
import {
  hasActiveProjectionRoute,
  PROJECTION_REGISTRY,
} from '../contracts/registries/projection.registry';

describe('Wave 4A Shared Projection Framework', () => {
  it('enforces monotonic revision guard with bigint precision', () => {
    expect(shouldApplyProjectionRevision(null, 1n)).toBe(true);
    expect(shouldApplyProjectionRevision(5n, 6n)).toBe(true);
    expect(shouldApplyProjectionRevision(5n, 5n)).toBe(false);
    expect(shouldApplyProjectionRevision(10n, 4n)).toBe(false);
    expect(
      shouldApplyProjectionRevision('9007199254740993', '9007199254740994'),
    ).toBe(true);
    expect(
      shouldApplyProjectionRevision('9007199254740994', '9007199254740993'),
    ).toBe(false);
  });

  it('dual-reads CloudEvents 1.0 lowercase and legacy camelCase envelopes', () => {
    const aggId = '0194b1a2-7c3d-7000-8000-000000000101';
    const v2 = extractCloudEventMetadata({
      specversion: '1.0',
      id: '0194b1a2-7c3d-7000-8000-000000000001',
      source: 'urn:servicehub:identity-service',
      type: 'identity.provider.synced.v1',
      aggregatetype: 'Provider',
      aggregateid: aggId,
      aggregaterevision: 14,
      streamname: 'IDENTITY_PROVIDER_PROJECTION',
      streamsequence: '9007199254740993',
      time: '2026-12-21T00:00:00.000Z',
      data: { providerName: 'An Phat', status: 'ACTIVE' },
    });
    expect(v2.aggregateRevision).toBe(14n);
    expect(v2.streamSequence).toBe(9007199254740993n);
    expect(v2.aggregateId).toBe(aggId);
    expect(v2.payloadHash).toHaveLength(64);

    const legacy = extractCloudEventMetadata({
      specVersion: '1.0',
      id: '0194b1a2-7c3d-7000-8000-000000000002',
      source: 'urn:servicehub:contract-service',
      eventType: 'contract.activated.v1',
      aggregateType: 'Contract',
      aggregateId: aggId,
      aggregateRevision: 3,
      payload: { contractId: aggId },
    });
    expect(legacy.messageType).toBe('contract.activated.v1');
    expect(legacy.aggregateRevision).toBe(3n);
  });

  it('detects missing, stale, drifted, and extra buckets in shadow comparison', () => {
    const hashA = canonicalProjectionHash({ name: 'A' });
    const hashB = canonicalProjectionHash({ name: 'B' });

    const diff = compareShadowBuckets(
      [
        { id: '1', sourceRevision: 2n, canonicalDataHash: hashA },
        { id: '2', sourceRevision: 3n, canonicalDataHash: hashA },
        { id: '3', sourceRevision: 2n, canonicalDataHash: hashA },
        { id: '4', sourceRevision: 1n, canonicalDataHash: hashA },
      ],
      [
        { id: '1', sourceRevision: 2n, canonicalDataHash: hashA }, // match
        { id: '2', sourceRevision: 2n, canonicalDataHash: hashA }, // stale
        { id: '3', sourceRevision: 2n, canonicalDataHash: hashB }, // drifted
        { id: '5', sourceRevision: 1n, canonicalDataHash: hashA }, // extra
      ],
    );

    expect(diff.matchedCount).toBe(1);
    expect(diff.missingIds).toEqual(['4']);
    expect(diff.staleIds).toEqual(['2']);
    expect(diff.driftedIds).toEqual(['3']);
    expect(diff.extraIds).toEqual(['5']);
    expect(diff.driftCount).toBe(4);
  });

  it('runs cursor backfill and shadow rebuild via ProjectionCheckpointService', async () => {
    const store = new Map<string, any>();
    const prisma: any = {
      projectionSyncCheckpoint: {
        findUnique: jest.fn(({ where }) => store.get(where.projectionName) ?? null),
        upsert: jest.fn(({ where, create, update }) => {
          const existing = store.get(where.projectionName);
          const next = existing ? { ...existing, ...update } : { ...create, updatedAt: new Date() };
          store.set(where.projectionName, next);
          return next;
        }),
        update: jest.fn(({ where, data }) => {
          const existing = store.get(where.projectionName) || {};
          const next = {
            ...existing,
            ...data,
            projectionSchemaVersion:
              typeof data.projectionSchemaVersion === 'object' && data.projectionSchemaVersion?.increment
                ? (existing.projectionSchemaVersion ?? 1) + data.projectionSchemaVersion.increment
                : data.projectionSchemaVersion ?? existing.projectionSchemaVersion ?? 1,
            updatedAt: new Date(),
          };
          store.set(where.projectionName, next);
          return next;
        }),
        updateMany: jest.fn(({ where, data }) => {
          const existing = store.get(where.projectionName);
          if (existing) {
            store.set(where.projectionName, { ...existing, ...data, updatedAt: new Date() });
          }
          return { count: existing ? 1 : 0 };
        }),
      },
    };

    const checkpointService = new ProjectionCheckpointService();
    const summary = await runCursorBackfill({
      prisma,
      checkpointService,
      projectionName: 'catalog_provider_projection',
      sourceService: 'identity-service',
      batchSize: 2,
      fetchBatch: async (cursor) => {
        if (!cursor) return [{ id: 'a' }, { id: 'b' }];
        if (cursor === 'b') return [{ id: 'c' }];
        return [];
      },
      applyBatch: async (rows) => rows.length,
    });

    expect(summary.rowsProcessed).toBe(3);
    expect(summary.rowsApplied).toBe(3);
    expect(summary.lastCursor).toBe('c');
    expect(store.get('catalog_provider_projection').status).toBe('COMPLETED');
    expect(
      await checkpointService.evaluateDegradedMeta(prisma, {
        projectionName: 'catalog_provider_projection',
        dependencyName: 'catalog-provider-projection',
      }),
    ).toBeUndefined();

    await checkpointService.recordReconciliation(prisma, 'catalog_provider_projection', 2);
    const degraded = await checkpointService.evaluateDegradedMeta(prisma, {
      projectionName: 'catalog_provider_projection',
      dependencyName: 'catalog-provider-projection',
    });
    expect(degraded).toEqual(
      expect.objectContaining({
        degraded: true,
        stale: true,
        reason: 'PROJECTION_DRIFT_DETECTED',
      }),
    );

    const rebuilt = await runShadowRebuild({
      prisma,
      checkpointService,
      projectionName: 'catalog_provider_projection',
      sourceService: 'identity-service',
      prepareShadow: jest.fn().mockResolvedValue(undefined),
      fetchBatch: async (cursor) => (cursor ? [] : [{ id: 'a' }]),
      applyToShadow: async (rows) => rows.length,
      swapShadow: jest.fn().mockResolvedValue(undefined),
    });
    expect(rebuilt.schemaVersion).toBe(2);
    expect(rebuilt.rowsRebuilt).toBe(1);
  });

  it('activates Wave 4A & 4B projection registries and keeps fail-closed source validation for CQRS events', () => {
    expect(PROJECTION_REGISTRY.catalog_projections.status).toBe('ACTIVE');
    expect(PROJECTION_REGISTRY.signature_projections.status).toBe('ACTIVE');
    expect(PROJECTION_REGISTRY.contract_projections.status).toBe('ACTIVE');
    expect(PROJECTION_REGISTRY.billing_projections.status).toBe('ACTIVE');
    expect(PROJECTION_REGISTRY.notification_projections.status).toBe('ACTIVE');

    expect(isAllowedEventSource(CatalogSyncEventPatterns.ROOM_SYNCED, 'urn:servicehub:catalog-service')).toBe(true);
    expect(isAllowedEventSource(CatalogSyncEventPatterns.ROOM_SYNCED, 'urn:servicehub:contract-service')).toBe(false);
    expect(isAllowedEventSource(SignatureSyncEventPatterns.PARTY_SIGNED, 'urn:servicehub:signature-service')).toBe(true);
    expect(hasActiveProjectionRoute(CatalogSyncEventPatterns.ROOM_SYNCED)).toBe(true);
    expect(hasActiveProjectionRoute('billing.invoice_cancelled.v1')).toBe(false);
  });
});
