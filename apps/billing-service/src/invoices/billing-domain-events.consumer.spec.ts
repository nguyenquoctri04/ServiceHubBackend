import { BillingDomainEventsConsumer } from './billing-domain-events.consumer';
import { BillingEventPatterns } from '@app/common';

describe('BillingDomainEventsConsumer (B2B 8% Cap BVA, Idempotency & Faults)', () => {
  let consumer: BillingDomainEventsConsumer;
  let mockPrisma: any;
  let mockInbox: any;
  let mockOutbox: any;

  const makeEnvelope = (id: string, payload: any) => ({
    id,
    specVersion: '1.0' as const,
    eventType: BillingEventPatterns.PENALTY_IMPOSED,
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
    mockPrisma = {
      $transaction: jest.fn(async (fn) => {
        if (typeof fn === 'function') return fn(mockPrisma);
        return Promise.all(fn);
      }),
      invoice: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'inv-pen-1', ...data })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      payment: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      escrowRecord: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    mockInbox = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue({ id: 'outbox-1' }),
    };

    consumer = new BillingDomainEventsConsumer(mockPrisma, mockInbox, mockOutbox);
  });

  describe('BVA: 8% Statutory Penalty Cap (Art. 301 Commercial Law)', () => {
    it.each([
      { desc: 'below cap (7.99%)', penalty: 79_900, breachedValue: 1_000_000, expected: 79_900 },
      { desc: 'at exact cap (8.00%)', penalty: 80_000, breachedValue: 1_000_000, expected: 80_000 },
      { desc: 'above cap (8.01% -> clamped to 8%)', penalty: 80_100, breachedValue: 1_000_000, expected: 80_000 },
      { desc: 'extreme overcharge (50% -> clamped to 8%)', penalty: 500_000, breachedValue: 1_000_000, expected: 80_000 },
    ])('handles $desc properly', async ({ penalty, breachedValue, expected }) => {
      await consumer.handlePenaltyImposed(
        makeEnvelope(`evt-pen-${penalty}`, {
          contractId: 'contract-b2b-1',
          contractNumber: 'HD-B2B-01',
          providerId: 'prov-1',
          customerId: 'cust-1',
          penaltyAmount: penalty,
          breachedObligationValue: breachedValue,
          executionId: `exec-${penalty}`,
          reason: 'Late cancellation fee',
        }),
      );

      expect(mockPrisma.invoice.create).toHaveBeenCalled();
      const createdData = mockPrisma.invoice.create.mock.calls[0][0].data;
      expect(Number(createdData.total)).toBe(expected);
      expect(mockInbox.markProcessed).toHaveBeenCalled();
    });
  });

  it('skips zero or negative penalty amounts cleanly without creating invoice', async () => {
    await consumer.handlePenaltyImposed(
      makeEnvelope('evt-pen-neg', {
        contractId: 'contract-1',
        providerId: 'prov-1',
        penaltyAmount: -5000,
      }),
    );

    expect(mockPrisma.invoice.create).not.toHaveBeenCalled();
    expect(mockInbox.markProcessed).toHaveBeenCalled();
  });

  it('skips duplicate penalty events via InboxService dedupe', async () => {
    mockInbox.claim.mockResolvedValueOnce(false);

    await consumer.handlePenaltyImposed(
      makeEnvelope('evt-pen-dup', {
        contractId: 'contract-1',
        providerId: 'prov-1',
        penaltyAmount: 50_000,
      }),
    );

    expect(mockPrisma.invoice.create).not.toHaveBeenCalled();
    expect(mockInbox.markProcessed).not.toHaveBeenCalled();
  });

  it('marks event FAILED when DB transaction crashes so RabbitMQ can redeliver safely', async () => {
    mockPrisma.$transaction.mockRejectedValueOnce(new Error('DB connection dropped'));

    await expect(
      consumer.handlePenaltyImposed(
        makeEnvelope('evt-pen-err', {
          contractId: 'contract-1',
          providerId: 'prov-1',
          penaltyAmount: 50_000,
        }),
      ),
    ).rejects.toThrow('DB connection dropped');

    expect(mockInbox.markFailed).toHaveBeenCalled();
    expect(mockInbox.markProcessed).not.toHaveBeenCalled();
  });
});
