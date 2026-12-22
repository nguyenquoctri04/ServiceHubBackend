import { HmacService } from './hmac.service';

describe('HmacService durable key rotation', () => {
  const currentKey = 'current-service-hmac-secret';
  const previousKey = 'previous-service-hmac-secret';
  let service: HmacService;

  beforeEach(() => {
    const values: Record<string, string> = {
      HMAC_KEY_BILLING_SERVICE_CURRENT_K2: currentKey,
      HMAC_PREVIOUS_KEY_BILLING_SERVICE: previousKey,
    };
    service = new HmacService({ get: (key: string) => values[key] } as any);
  });

  it('accepts a durable event signed by the previous per-service key during rotation', () => {
    const envelope: any = {
      id: 'event-1', source: 'billing-service', type: 'billing.invoice.paid.v1',
      time: '2026-12-01T00:00:00.000Z', correlationid: 'corr-1', aggregatetype: 'Invoice',
      aggregateid: 'invoice-1', aggregaterevision: 1, orderingkey: 'invoice-1',
      keyid: 'current-k2', data: { amount: 100 },
    };
    envelope.eventsignature = service.computeDurableEventSignature(envelope, previousKey);

    expect(service.verifyDurableEventSignature(envelope)).toBe(true);
  });

  it('accepts a durable command signed by the previous per-service key during rotation', () => {
    const envelope: any = {
      commandId: 'command-1', commandType: 'billing.invoice.reconcile.v1', source: 'billing-service',
      targetService: 'contract-service', idempotencyKey: 'idem-1', correlationId: 'corr-1',
      aggregateType: 'Invoice', aggregateId: 'invoice-1', orderingKey: 'invoice-1',
      issuedAt: '2026-12-01T00:00:00.000Z', keyId: 'current-k2', payload: { amount: 100 },
    };
    envelope.signature = service.computeDurableCommandSignature(envelope, previousKey);

    expect(service.verifyDurableCommandSignature(envelope)).toBe(true);
  });

  it('does not use shared fallback secrets after legacy compatibility is removed', () => {
    const values: Record<string, string> = {
      EVENT_AUDIT_SOURCE_COMPAT_REMOVED: 'true',
      OUTBOX_HMAC_SECRET: 'shared-secret-that-must-not-be-accepted',
    };
    const strictService = new HmacService({ get: (key: string) => values[key] } as any);
    const envelope: any = {
      id: 'event-2', source: 'billing-service', type: 'billing.invoice.paid.v1',
      time: '2026-12-01T00:00:00.000Z', correlationid: 'corr-2', aggregatetype: 'Invoice',
      aggregateid: 'invoice-2', aggregaterevision: 1, orderingkey: 'invoice-2',
      keyid: 'current-k2', data: {},
    };
    envelope.eventsignature = strictService.computeDurableEventSignature(envelope, values.OUTBOX_HMAC_SECRET);

    expect(strictService.verifyDurableEventSignature(envelope)).toBe(false);
  });
});
