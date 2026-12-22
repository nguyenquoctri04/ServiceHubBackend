import { OutboxService, computeCloudEventSignature, verifyCloudEventSignature } from './outbox.service';
import { InboxService } from './inbox.service';

describe('Phase 1 Reliability Enhancements (Subject Dedupe & FAILED Inbox Reclaim)', () => {
  it('OutboxService throws if SERVICE_IDENTITY is missing (W0-03 no hardcoded fallback)', () => {
    const prevOutbox = process.env.OUTBOX_HMAC_SECRET;
    const prevHmac = process.env.HMAC_SECRET;
    const prevGw = process.env.API_GATEWAY_SECRET;
    delete process.env.OUTBOX_HMAC_SECRET;
    delete process.env.HMAC_SECRET;
    delete process.env.API_GATEWAY_SECRET;
    try {
      expect(() => new OutboxService({ get: () => undefined } as any)).toThrow(/SERVICE_IDENTITY/);
    } finally {
      if (prevOutbox !== undefined) process.env.OUTBOX_HMAC_SECRET = prevOutbox;
      if (prevHmac !== undefined) process.env.HMAC_SECRET = prevHmac;
      if (prevGw !== undefined) process.env.API_GATEWAY_SECRET = prevGw;
    }
  });

  it('OutboxService.publishLocal uses payload.executionId as subject fallback for recurring triggers', async () => {
    const outbox = new OutboxService({ get: () => undefined } as any, { name: 'contract-service', secret: 'unit-test-secret' });
    const mockTx: any = {
      outboxMessage: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }) => data),
      },
    };

    const row = await outbox.publishLocal(mockTx, {
      aggregateType: 'Contract',
      aggregateId: 'c-1',
      aggregateRevision: 2,
      orderingKey: 'c-1',
      eventType: 'billing.payment_remind.v1',
      payload: { executionId: 'exec-month-11', amount: 5_000_000 },
    });

    expect(row.subject).toBe('exec-month-11');
    expect(mockTx.outboxMessage.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          messageKind: 'EVENT',
          messageType: 'billing.payment_remind.v1',
          aggregateId: 'c-1',
          aggregateRevision: 2,
          subject: 'exec-month-11',
        }),
      }),
    );
  });

  it('OutboxService signs rowSignature cleanly and CloudEvent HMAC verifies wire envelope', async () => {
    const secret = 'phase1-test-secret';
    const outbox = new OutboxService({ get: () => undefined } as any, { name: 'contract-service', secret });
    const mockTx: any = {
      outboxMessage: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'outbox-1', ...data })),
      },
    };

    const saved = await outbox.publishLocal(mockTx, {
      aggregateType: 'Contract',
      aggregateId: 'c-1',
      aggregateRevision: 1,
      orderingKey: 'c-1',
      eventType: 'contract.activated.v1',
      payload: { contractId: 'c-1' },
    });

    expect(saved.rowSignature).toBeTruthy();
    expect(outbox.verifySignature(saved as any)).toBe(true);

    const envelope: any = {
      id: saved.id,
      specVersion: saved.specVersion,
      eventType: saved.eventType,
      source: saved.source,
      aggregateId: saved.aggregateId,
      aggregateRevision: saved.aggregateRevision,
      occurredAt: (saved.occurredAt as Date).toISOString(),
      payload: saved.payload,
    };
    envelope.eventSignature = computeCloudEventSignature(envelope, secret);
    expect(verifyCloudEventSignature(envelope, secret)).toBe(true);
    expect(verifyCloudEventSignature(envelope, 'wrong-secret')).toBe(false);
  });

  it('InboxService.claim reclaims previously FAILED events atomically on P2002 collision', async () => {
    const inbox = new InboxService();
    const p2002Error = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

    const mockPrisma: any = {
      inboxMessage: {
        create: jest.fn().mockRejectedValueOnce(p2002Error),
        updateMany: jest.fn().mockResolvedValueOnce({ count: 1 }),
      },
    };

    const reclaimed = await inbox.claim(mockPrisma, {
      consumerName: 'test-consumer',
      eventId: 'evt-failed-1',
      eventType: 'billing.penalty_imposed.v1',
      producer: 'contract-service',
    });

    expect(reclaimed).toBe(true);
    expect(mockPrisma.inboxMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          consumerName: 'test-consumer',
          eventId: 'evt-failed-1',
          status: 'FAILED',
        }),
        data: expect.objectContaining({ status: 'PROCESSING' }),
      }),
    );
  });

  it('InboxService.claim skips when event is already PROCESSING or PROCESSED', async () => {
    const inbox = new InboxService();
    const p2002Error = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

    const mockPrisma: any = {
      inboxMessage: {
        create: jest.fn().mockRejectedValueOnce(p2002Error),
        updateMany: jest.fn().mockResolvedValueOnce({ count: 0 }),
      },
    };

    const claimed = await inbox.claim(mockPrisma, {
      consumerName: 'test-consumer',
      eventId: 'evt-done-1',
      eventType: 'billing.penalty_imposed.v1',
      producer: 'contract-service',
    });

    expect(claimed).toBe(false);
  });
});
