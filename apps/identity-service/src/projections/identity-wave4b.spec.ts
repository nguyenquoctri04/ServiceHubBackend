import { IdentitySyncEventPatterns } from '@app/common';
import { IdentityOutboxWorker } from './identity-outbox.worker';
import { IdentityProjectionProducerService } from './identity-projection-producer.service';
import { ProvidersService } from '../providers/providers.service';
import { IdentityComplianceService } from '../providers/identity-compliance.consumer';

describe('IdentityService Wave 4B Producer & Snapshot Scenarios', () => {
  const IDENTITY_ID = '11111111-1111-4111-8111-111111111111';
  const PROVIDER_ID = '22222222-2222-4222-8222-222222222222';
  const CONTRACT_ID = '33333333-3333-4333-8333-333333333333';

  beforeEach(() => {
    process.env.CQRS_FORCE_EMIT_SYNC_EVENTS = 'true';
  });

  afterEach(() => {
    delete process.env.CQRS_FORCE_EMIT_SYNC_EVENTS;
  });

  it('Scenario S1: snapshot exports strip sensitive bank/CCCD/email PII', async () => {
    const prisma: any = {
      provider: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: PROVIDER_ID,
            identityId: IDENTITY_ID,
            providerName: 'Nhà Trọ Xanh',
            status: 'ACTIVE',
            businessType: 'COMPANY',
            providerType: 'PROPERTY_MANAGER',
            companyName: 'Công ty Xanh',
            taxCode: '0101234567',
            address: 'Hà Nội',
            phone: '0900000000',
            representativeName: 'Nguyễn Văn A',
            logoUrl: 'https://cdn.example/logo.png',
            revision: 3,
            updatedAt: new Date(),
          },
        ]),
      },
      identity: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: IDENTITY_ID,
            status: 'ACTIVE',
            isEkycVerified: true,
            numberCard: '999988887777',
            bin: '970436',
            piiErasedAt: null,
            revision: 2,
            updatedAt: new Date(),
            providers: [{ id: PROVIDER_ID }],
            verifications: [{ documents: [{ fullName: 'Nguyễn Văn A' }] }],
          },
        ]),
      },
    };

    const producer = new IdentityProjectionProducerService(prisma);
    const providers = await producer.exportProvidersSnapshotBatch(null, 10);
    expect(providers[0]).not.toHaveProperty('numberCard');
    expect(providers[0]).not.toHaveProperty('bin');

    const users = await producer.exportUserDisplaysSnapshotBatch(null, 10);
    expect(users[0]).toMatchObject({
      id: IDENTITY_ID,
      providerId: PROVIDER_ID,
      fullName: 'Nguyễn Văn A',
      isEkycVerified: true,
      hasRefundBankProfile: true,
      isDeleted: false,
    });
    expect(users[0]).not.toHaveProperty('numberCard');
    expect(users[0]).not.toHaveProperty('email');
  });

  it('Scenario S2: bank update rotates immutable payoutDestinationRef & emits PROVIDER_SYNCED; PII purge emits PII_ERASED', async () => {
    const enqueued: any[] = [];
    const tx: any = {
      outboxMessage: {},
      provider: {
        findFirst: jest.fn().mockResolvedValue({
          id: PROVIDER_ID,
          identityId: IDENTITY_ID,
          numberCard: '111122223333',
          nameBank: 'Vietcombank',
          bin: '970436',
          payoutProfileVersion: 1,
        }),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: PROVIDER_ID,
          identityId: IDENTITY_ID,
          providerName: 'Nhà Trọ Xanh',
          status: 'ACTIVE',
          revision: 2,
          payoutProfileVersion: 2,
          payoutDestinationRef: data.payoutDestinationRef,
          updatedAt: new Date(),
        })),
      },
      bank: {
        findUnique: jest.fn().mockResolvedValue({ id: 1, bin: '970415', name: 'VietinBank' }),
      },
      identityVerification: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      identity: {
        update: jest.fn().mockResolvedValue({
          id: IDENTITY_ID,
          revision: 5,
          piiErasedAt: new Date(),
        }),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };

    const outboxService: any = {
      enqueueEvent: jest.fn(async (_t: any, evt: any) => {
        enqueued.push(evt);
        return { id: `evt-${enqueued.length}`, streamSequence: null };
      }),
    };
    const producer = new IdentityProjectionProducerService(tx, outboxService);
    const providersService = new ProvidersService(
      tx,
      { get: jest.fn() } as any,
      { get: jest.fn().mockResolvedValue('1'), del: jest.fn().mockResolvedValue(1) } as any,
      producer,
    );

    const updated = await providersService.updateProviderProfile(IDENTITY_ID, {
      bankId: 1,
      numberCard: '444455556666',
    });

    expect(updated.payoutDestinationRef).toMatch(/^dest:v2:/);
    expect(enqueued.find((e) => e.eventType === IdentitySyncEventPatterns.PROVIDER_SYNCED)).toBeDefined();

    const complianceService = new IdentityComplianceService(
      tx,
      { claim: jest.fn().mockResolvedValue(true), markProcessed: jest.fn(), markFailed: jest.fn() } as any,
      {} as any,
      { send: jest.fn().mockResolvedValue({ safeToPurge: true, customerId: IDENTITY_ID }) } as any,
      undefined,
      producer,
    );

    await complianceService.handlePiiPurged({
      id: 'evt-purge-1',
      eventType: 'compliance.pii_purged.v1',
      source: 'urn:servicehub:contract-service',
      aggregateId: CONTRACT_ID,
      aggregateType: 'Contract',
      aggregateRevision: 1,
      orderingKey: CONTRACT_ID,
      occurredAt: new Date().toISOString(),
      payload: { contractId: CONTRACT_ID, customerId: IDENTITY_ID },
    } as any);

    expect(enqueued.find((e) => e.eventType === IdentitySyncEventPatterns.PII_ERASED)).toBeDefined();
  });

  it('Scenario S3: IdentityOutboxWorker delegates ticks to OutboxPollerService', async () => {
    const outboxPoller: any = { processPendingMessages: jest.fn().mockResolvedValue(3) };
    const worker = new IdentityOutboxWorker({} as any, outboxPoller, {} as any);
    await expect(worker.tick()).resolves.toBe(3);
    worker.onModuleDestroy();
  });
});
