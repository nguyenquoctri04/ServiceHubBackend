import { NotificationEventsService } from './notification-events.consumer';
import { NotificationLeasedWorker } from './notification-leased.worker';
import { NotificationsService } from './notifications.service';
import {
  BillingEventPatterns,
  ComplianceEventPatterns,
  ContractEventPatterns,
  NotificationTargetTypeValue,
  SecurityEventPatterns,
  TriggerEventPatterns,
} from '@app/common';

describe('NotificationEventsService (Unit & Domain Coverage)', () => {
  let service: NotificationEventsService;
  let mockPrisma: any;
  let mockInbox: any;
  let mockSecureRpc: any;
  let mockIdentityClient: any;
  let mockGateway: any;

  const makeEnvelope = (id: string, eventType: string, payload: Record<string, any>) => ({
    id,
    specVersion: '1.0' as const,
    eventType,
    source: 'contract-service',
    aggregateType: 'Contract',
    aggregateId: payload.contractId || 'c-1',
    aggregateRevision: 1,
    subject: payload.contractId || 'c-1',
    orderingKey: payload.contractId || 'c-1',
    occurredAt: new Date().toISOString(),
    payload,
  });

  beforeEach(() => {
    delete process.env.NOTIFICATION_OUTBOX_CONSUMER_ENABLED;

    mockPrisma = {
      notification: { create: jest.fn().mockResolvedValue({ id: 'notif-1' }) },
    };
    mockInbox = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    mockSecureRpc = {
      send: jest.fn().mockResolvedValue({ identityId: 'ident-provider-1' }),
    };
    mockIdentityClient = {};
    mockGateway = {
      emitToUser: jest.fn(),
      server: { to: jest.fn().mockReturnValue({ emit: jest.fn() }) },
    };

    service = new NotificationEventsService(
      mockPrisma,
      mockInbox,
      mockSecureRpc,
      mockIdentityClient,
      mockGateway,
    );
  });

  it('handles critical integrity tamper & awaiting approval, strips PII/secrets, and caches provider identity RPC', async () => {
    const basePayload = {
      contractId: 'contract-1',
      contractNumber: 'HD-2026-001',
      providerId: 'prov-1',
      customerId: 'cust-1',
      documentNumber: '079099000123',
      cccd: '079099000123',
      frontImageUrl: 'https://secret.example/front.jpg',
      eventSignature: 'hmac-secret-sig',
    };

    await service.handleDomainEvent(
      makeEnvelope('evt-tamper-1', SecurityEventPatterns.INTEGRITY_TAMPER_DETECTED, basePayload),
    );

    await service.handleDomainEvent(
      makeEnvelope('evt-await-1', TriggerEventPatterns.EXECUTED_SAFE, {
        providerId: 'prov-1',
        customerId: 'cust-1',
        contractId: 'contract-1',
        contractNumber: 'HD-2026-001',
        triggerCode: 'TRIG_EXPIRY_NOTICE_30D',
      }),
    );

    await service.handleDomainEvent(
      makeEnvelope('evt-term-2', ContractEventPatterns.EXPIRY_NOTICE_30D, {
        providerId: 'prov-1',
        customerId: 'cust-1',
        contractId: 'contract-1',
        contractNumber: 'HD-2026-001',
      }),
    );

    expect(mockInbox.markProcessed).toHaveBeenCalledTimes(2);
    // Provider identity RPC should be cached after first lookup
    expect(mockSecureRpc.send).toHaveBeenCalledTimes(1);

    const createdCalls = mockPrisma.notification.create.mock.calls;
    expect(createdCalls.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(createdCalls);
    expect(serialized).not.toContain('079099000123');
    expect(serialized).not.toContain('front.jpg');
    expect(serialized).not.toContain('hmac-secret-sig');
  });

  it('skips duplicate events cleanly when InboxService.claim returns false', async () => {
    mockInbox.claim.mockResolvedValueOnce(false);

    await service.handleDomainEvent(
      makeEnvelope('evt-dup-1', BillingEventPatterns.PAYMENT_REMIND, {
        contractId: 'contract-1',
        customerId: 'cust-1',
        providerId: 'prov-1',
      }),
    );

    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    expect(mockInbox.markProcessed).not.toHaveBeenCalled();
  });

  it('degrades gracefully when identity RPC fails on TERMINATED & PII_PURGED events', async () => {
    mockSecureRpc.send.mockRejectedValue(new Error('RPC timeout'));

    await expect(
      service.handleDomainEvent(
        makeEnvelope('evt-term-1', ContractEventPatterns.TERMINATED, {
          contractId: 'contract-1',
          contractNumber: 'HD-01',
          providerId: 'prov-99',
          customerId: 'cust-1',
        }),
      ),
    ).resolves.not.toThrow();

    await expect(
      service.handleDomainEvent(
        makeEnvelope('evt-purge-1', ComplianceEventPatterns.PII_PURGED, {
          contractId: 'contract-1',
          contractNumber: 'HD-01',
          providerId: 'prov-99',
        }),
      ),
    ).resolves.not.toThrow();

    expect(mockInbox.markProcessed).toHaveBeenCalledTimes(2);
  });

  it('creates customer notifications for RENEWAL_APPROVED and RENEWAL_REJECTED events', async () => {
    await service.handleDomainEvent(
      makeEnvelope('evt-ren-app-1', ContractEventPatterns.RENEWAL_APPROVED, {
        contractId: 'contract-1',
        contractNumber: 'HD-2026-001',
        newContractId: 'contract-2',
        newContractNumber: 'HD-2027-001',
        providerId: 'prov-1',
        customerId: 'cust-1',
        initiatedBy: 'CUSTOMER_REQUEST',
      }),
    );

    await service.handleDomainEvent(
      makeEnvelope('evt-ren-rej-1', ContractEventPatterns.RENEWAL_REJECTED, {
        contractId: 'contract-1',
        contractNumber: 'HD-2026-001',
        providerId: 'prov-1',
        customerId: 'cust-1',
        decisionNote: 'Phòng đang có lịch bảo trì sau khi hết hạn.',
      }),
    );

    expect(mockPrisma.notification.create).toHaveBeenCalledTimes(2);
    expect(mockPrisma.notification.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'cust-1',
          eventType: ContractEventPatterns.RENEWAL_APPROVED,
          content: expect.stringContaining('HD-2027-001'),
        }),
      }),
    );
    expect(mockPrisma.notification.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'cust-1',
          eventType: ContractEventPatterns.RENEWAL_REJECTED,
          content: expect.stringContaining('Phòng đang có lịch bảo trì'),
        }),
      }),
    );
    expect(mockInbox.markProcessed).toHaveBeenCalledTimes(2);
  });

  it('Model B LeasedWorkItem + Projection: accepts into leased_work_item on $queryRaw DB and delivers via NotificationProjectionService without Identity RPC', async () => {
    const leasedPayloadCapture: any[] = [];
    const sqlPrisma: any = {
      $queryRaw: jest.fn(),
      $transaction: jest.fn(async (cb: any) => cb(sqlPrisma)),
      notification: {
        create: jest.fn().mockResolvedValue({ id: 'notif-modelb-1', userId: 'ident-proj-1' }),
        count: jest.fn().mockResolvedValue(1),
      },
    };
    const leasedInbox: any = {
      acceptLeased: jest.fn(async (_tx: any, params: any) => {
        leasedPayloadCapture.push(params);
        return { duplicate: false };
      }),
      claimLeasedBatch: jest.fn(async (_p: any, opts: any) =>
        opts.consumerName === 'notification-domain-event-consumer'
          ? [
              {
                consumerName: opts.consumerName,
                source: 'servicehub.contract',
                messageId: '11111111-1111-4111-8111-111111111111',
                claimGeneration: 1n,
                payload: leasedPayloadCapture[0].payload,
              },
            ]
          : [],
      ),
      markExternalStatus: jest.fn().mockResolvedValue(true),
      completeLeased: jest.fn().mockResolvedValue(true),
    };
    const projMock: any = {
      isProjectionReady: jest.fn().mockResolvedValue(true),
      getIdentityIdByProviderIdFromProjection: jest.fn().mockResolvedValue('ident-proj-1'),
      getActiveRecipientIdsFromProjection: jest.fn().mockResolvedValue(['cust-proj-1']),
    };

    const eventsSvc = new NotificationEventsService(
      sqlPrisma,
      leasedInbox,
      mockSecureRpc,
      mockIdentityClient,
      mockGateway,
      projMock,
    );
    await eventsSvc.handleDomainEvent(
      makeEnvelope('11111111-1111-4111-8111-111111111111', ContractEventPatterns.ACTIVATED, {
        contractId: '22222222-2222-4222-8222-222222222222',
        contractNumber: 'HD-MODELB-01',
        providerId: '33333333-3333-4333-8333-333333333333',
        customerId: '44444444-4444-4444-8444-444444444444',
      }),
    );

    // RMQ handler hands off via acceptLeased cleanly without blocking on delivery
    expect(leasedInbox.acceptLeased).toHaveBeenCalledTimes(1);
    expect(sqlPrisma.notification.create).not.toHaveBeenCalled();

    const worker = new NotificationLeasedWorker(sqlPrisma, leasedInbox, eventsSvc);
    const delivered = await worker.tick(10);
    expect(delivered).toBe(1);
    expect(projMock.getIdentityIdByProviderIdFromProjection).toHaveBeenCalledTimes(1);
    expect(mockSecureRpc.send).not.toHaveBeenCalled();
    expect(leasedInbox.markExternalStatus).toHaveBeenCalledWith(
      sqlPrisma,
      expect.objectContaining({ claimGeneration: 1n }),
      'SENT',
    );
    expect(leasedInbox.completeLeased).toHaveBeenCalledTimes(1);
    worker.onModuleDestroy();

    // NotificationsService.resolveRecipients also uses projection when targeting SPECIFIC_USERS
    const adminPrisma: any = {
      $transaction: jest.fn(async (cb: any) => cb({
        adminBroadcast: { create: jest.fn().mockResolvedValue({ id: 'b-1', targetType: 'USER', createdBy: 'admin-1', title: 'Hi', content: 'Body', channel: 'IN_APP', sendAt: new Date(), payload: {} }) },
        adminBroadcastRecipient: { createMany: jest.fn(), findMany: jest.fn().mockResolvedValue([{ id: 'r-1', userId: 'cust-proj-1', status: 'SENT', deliveredAt: new Date(), readAt: null, createdAt: new Date(), updatedAt: new Date() }]) },
      })),
      notification: { count: jest.fn().mockResolvedValue(1), updateMany: jest.fn() },
      adminBroadcastRecipient: { count: jest.fn().mockResolvedValue(0) },
    };
    const gw: any = { emitNewNotification: jest.fn(), emitUnreadCount: jest.fn() };
    const notifSvc = new NotificationsService(adminPrisma, gw, mockSecureRpc, mockIdentityClient, projMock);
    await notifSvc.createAdminNotification(
      {
        title: 'Hi',
        content: 'Body',
        targetType: NotificationTargetTypeValue.USER,
        recipientIds: ['cust-proj-1'],
      } as any,
      'admin-1',
    );
    expect(projMock.getActiveRecipientIdsFromProjection).toHaveBeenCalledWith(['cust-proj-1']);
    expect(mockSecureRpc.send).not.toHaveBeenCalled();
  });
});
