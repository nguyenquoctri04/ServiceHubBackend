import { NotificationPatterns } from '../constants/notification.patterns';
import { isAllowedEventSource } from '../constants/event.patterns';
import { DOMAIN_EVENT_REGISTRY } from './registries/event.registry';
import { OPERATIONAL_EVENT_REGISTRY } from './registries/operational-event.registry';
import {
  buildQueueTopicBindingsFromRegistries,
  QUEUE_TOPIC_BINDINGS,
} from '../rabbitmq/rabbitmq-topology.service';

describe('Event topology static contract parity', () => {
  it('keeps unique event types and canonical producer source in the domain registry', () => {
    const contracts = Object.values(DOMAIN_EVENT_REGISTRY);
    const eventTypes = contracts.map(({ eventType }) => eventType);

    expect(new Set(eventTypes).size).toBe(eventTypes.length);
    for (const contract of contracts) {
      expect(contract.eventType).toBeTruthy();
      expect(contract.allowedSources).toContain(`urn:servicehub:${contract.owner}`);
      expect(isAllowedEventSource(contract.eventType, `urn:servicehub:${contract.owner}`)).toBe(true);

      if (contract.status === 'RESERVED') {
        expect(contract.bindings).toEqual([]);
        for (const routingKeys of Object.values(QUEUE_TOPIC_BINDINGS)) {
          expect(routingKeys).not.toContain(contract.eventType);
        }
      } else {
        expect(contract.bindings.length).toBeGreaterThan(0);
        for (const queue of contract.bindings) {
          expect(QUEUE_TOPIC_BINDINGS[queue]).toContain(contract.eventType);
        }
      }
    }
  });

  it('builds topology only from active registry bindings and excludes removed event routes', () => {
    const computedBindings = buildQueueTopicBindingsFromRegistries();
    expect(computedBindings).toEqual(QUEUE_TOPIC_BINDINGS);

    const removedRoutes = [
      'billing.deposit_refund_requested.v1',
      'billing.payment_reconciled.v1',
      'catalog.booking.completed.v1',
      'catalog.booking.cancelled.v1',
      'contract.service_completed.v1',
      'dispute.opened.v1',
      'dispute.resolved.v1',
      'violation.refund_requested.v1',
    ];
    for (const routingKeys of Object.values(computedBindings)) {
      for (const removedRoute of removedRoutes) {
        expect(routingKeys).not.toContain(removedRoute);
      }
    }
  });

  it('keeps operational events outside the durable domain registry and excludes RPC bindings', () => {
    expect(Object.values(OPERATIONAL_EVENT_REGISTRY)).toHaveLength(2);
    expect(OPERATIONAL_EVENT_REGISTRY[NotificationPatterns.SESSION_DISPLACED].durableInbox).toBe(false);
    expect(DOMAIN_EVENT_REGISTRY[NotificationPatterns.SESSION_DISPLACED]).toBeUndefined();
    expect(DOMAIN_EVENT_REGISTRY[NotificationPatterns.CREATE_IN_APP]).toBeUndefined();

    for (const routingKeys of Object.values(QUEUE_TOPIC_BINDINGS)) {
      expect(routingKeys).not.toContain(NotificationPatterns.CREATE_IN_APP);
      expect(routingKeys).not.toContain(NotificationPatterns.SESSION_DISPLACED);
    }
  });

  it('fails closed for unknown event types and accepts legacy source only before the drain gate', () => {
    const previous = process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED;
    const previousSource = process.env.EVENT_AUDIT_SOURCE_COMPAT_REMOVED;
    try {
      delete process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED;
      delete process.env.EVENT_AUDIT_SOURCE_COMPAT_REMOVED;
      const invoicePaid = 'billing.invoice_paid.v1';
      expect(isAllowedEventSource('rogue.event.v1', 'urn:servicehub:billing-service')).toBe(false);
      expect(isAllowedEventSource(invoicePaid, 'urn:servicehub:unknown-service')).toBe(false);
      expect(isAllowedEventSource(invoicePaid, 'servicehub.internal')).toBe(true);

      process.env.EVENT_AUDIT_SOURCE_COMPAT_REMOVED = 'true';
      expect(isAllowedEventSource(invoicePaid, 'urn:servicehub:billing-service')).toBe(true);
      expect(isAllowedEventSource(invoicePaid, 'billing-service')).toBe(false);
      expect(isAllowedEventSource(invoicePaid, 'servicehub.internal')).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED;
      else process.env.EVENT_AUDIT_LEGACY_COMPAT_REMOVED = previous;
      if (previousSource === undefined) delete process.env.EVENT_AUDIT_SOURCE_COMPAT_REMOVED;
      else process.env.EVENT_AUDIT_SOURCE_COMPAT_REMOVED = previousSource;
    }
  });
});
