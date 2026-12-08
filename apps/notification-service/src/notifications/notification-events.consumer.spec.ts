import { NotificationEventsService } from './notification-events.consumer';
import {
  BillingEventPatterns,
  ComplianceEventPatterns,
  ContractEventPatterns,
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
});
