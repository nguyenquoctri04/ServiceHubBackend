import {
  isAllowedEventSource,
  BillingEventPatterns,
  resolveEventHmacSecret,
  ReliabilityRetentionService,
} from '@app/common';

describe('Wave 0 Hotfix Gate (W0-03 & W0-05)', () => {
  describe('W0-03: isAllowedEventSource fail-closed & no hardcoded secret', () => {
    it('rejects unknown/unregistered event types (fail-closed)', () => {
      expect(isAllowedEventSource('unknown.rogue.event.v1', 'contract-service')).toBe(false);
      expect(isAllowedEventSource('unknown.rogue.event.v1', 'servicehub.internal')).toBe(false);
    });

    it('rejects untrusted sources for registered event types and accepts canonical urn:servicehub:* + legacy allowlist', () => {
      const previous = process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED;
      delete process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED;
      try {
        expect(isAllowedEventSource(BillingEventPatterns.INVOICE_PAID, 'evil-service')).toBe(false);
        expect(isAllowedEventSource(BillingEventPatterns.INVOICE_PAID, undefined)).toBe(false);
        expect(isAllowedEventSource(BillingEventPatterns.INVOICE_PAID, 'urn:servicehub:billing-service')).toBe(true);
        expect(isAllowedEventSource(BillingEventPatterns.INVOICE_PAID, 'billing-service')).toBe(true);
        expect(isAllowedEventSource(BillingEventPatterns.INVOICE_PAID, 'servicehub.internal')).toBe(true);
      } finally {
        if (previous !== undefined) process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED = previous;
      }
    });

    it('rejects aliases and servicehub.internal after the legacy drain gate is enabled', () => {
      const previous = process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED;
      process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED = 'true';
      try {
        expect(isAllowedEventSource(BillingEventPatterns.INVOICE_PAID, 'urn:servicehub:billing-service')).toBe(true);
        expect(isAllowedEventSource(BillingEventPatterns.INVOICE_PAID, 'billing-service')).toBe(false);
        expect(isAllowedEventSource(BillingEventPatterns.INVOICE_PAID, 'servicehub.internal')).toBe(false);
      } finally {
        if (previous === undefined) delete process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED;
        else process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED = previous;
      }
    });

    it('never falls back to a hardcoded HMAC secret', () => {
      const prev = [
        process.env.OUTBOX_HMAC_SECRET,
        process.env.HMAC_SECRET,
        process.env.API_GATEWAY_SECRET,
      ];
      delete process.env.OUTBOX_HMAC_SECRET;
      delete process.env.HMAC_SECRET;
      delete process.env.API_GATEWAY_SECRET;
      try {
        expect(() => resolveEventHmacSecret({ get: () => undefined } as any)).toThrow();
      } finally {
        if (prev[0] !== undefined) process.env.OUTBOX_HMAC_SECRET = prev[0];
        if (prev[1] !== undefined) process.env.HMAC_SECRET = prev[1];
        if (prev[2] !== undefined) process.env.API_GATEWAY_SECRET = prev[2];
      }
    });
  });

  describe('W0-05: ReliabilityRetentionService safe purge', () => {
    it('never deletes PENDING/PROCESSING/UNKNOWN records and uses publishedAt/processedAt', async () => {
      const service = new ReliabilityRetentionService();
      const prisma = {
        outboxMessage: {
          findMany: jest.fn().mockResolvedValue([]),
          deleteMany: jest.fn(),
        },
        inboxMessage: {
          findMany: jest.fn().mockResolvedValue([]),
          deleteMany: jest.fn(),
        },
        idempotencyRecord: {
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        requestJob: {
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
      };

      await service.purgeOldRecords(prisma, { olderThanDays: 7, batchSize: 100 });

      const outboxWhere = prisma.outboxMessage.findMany.mock.calls[0][0].where;
      expect(outboxWhere.status).toEqual({ in: ['PUBLISHED', 'EXPIRED'] });
      expect(JSON.stringify(outboxWhere)).not.toContain('createdAt');

      const inboxWhere = prisma.inboxMessage.findMany.mock.calls[0][0].where;
      expect(inboxWhere.status).toBe('PROCESSED');
      expect(JSON.stringify(inboxWhere)).not.toContain('createdAt');

      expect(prisma.idempotencyRecord.deleteMany).toHaveBeenCalledWith({
        where: {
          status: { in: ['COMPLETED', 'FAILED_FINAL'] },
          expiresAt: { lt: expect.any(Date) },
        },
      });
      expect(prisma.requestJob.deleteMany).toHaveBeenCalledWith({
        where: {
          status: { in: ['COMPLETED', 'FAILED_FINAL'] },
          purgeAfter: { lt: expect.any(Date) },
        },
      });
    });
  });
});
