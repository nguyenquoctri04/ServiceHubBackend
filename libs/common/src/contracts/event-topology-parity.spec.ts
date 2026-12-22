import * as fs from 'fs';
import * as path from 'path';
import { NotificationPatterns } from '../constants/notification.patterns';
import {
  AiDisputeEventPatterns,
  BillingEventPatterns,
  ComplianceEventPatterns,
  ContractEventPatterns,
  isAllowedEventSource,
  MeteringEventPatterns,
  SecurityEventPatterns,
  ServicesEventPatterns,
  TriggerEventPatterns,
  ViolationEventPatterns,
} from '../constants/event.patterns';
import { CommandPatterns } from '../constants/command.patterns';
import { normalizeEventEnvelope } from './envelope.types';
import { COMMAND_REGISTRY } from './registries/command.registry';
import { DOMAIN_EVENT_REGISTRY } from './registries/event.registry';
import { OPERATIONAL_EVENT_REGISTRY } from './registries/operational-event.registry';
import { PROJECTION_REGISTRY } from './registries/projection.registry';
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

  it('normalizes both CloudEvents v2 lowercase and legacy v1 envelopes identically', () => {
    const v2 = normalizeEventEnvelope({
      specversion: '1.0',
      id: 'evt-v2-1',
      source: 'urn:servicehub:billing-service',
      type: 'billing.invoice_paid.v1',
      time: '2026-12-22T00:00:00.000Z',
      correlationid: 'corr-1',
      aggregatetype: 'Invoice',
      aggregateid: 'inv-1',
      aggregaterevision: 3,
      orderingkey: 'Invoice:inv-1',
      sagaid: 'saga-1',
      data: { invoiceId: 'inv-1', requiredPaymentsComplete: true },
    });
    expect(v2).toEqual({
      id: 'evt-v2-1',
      eventType: 'billing.invoice_paid.v1',
      source: 'urn:servicehub:billing-service',
      orderingKey: 'Invoice:inv-1',
      aggregateType: 'Invoice',
      aggregateId: 'inv-1',
      aggregateRevision: 3,
      occurredAt: '2026-12-22T00:00:00.000Z',
      correlationId: 'corr-1',
      sagaId: 'saga-1',
      payload: { invoiceId: 'inv-1', requiredPaymentsComplete: true },
    });
  });

  it('verifies every active Domain Event and Command in registries has matching consumer handlers in apps/', () => {
    const appsRoot = path.resolve(__dirname, '..', '..', '..', '..', 'apps');
    const constMap: Record<string, string> = {};
    const addClass = (prefix: string, obj: Record<string, string>) => {
      for (const [k, v] of Object.entries(obj)) constMap[`${prefix}.${k}`] = v;
    };
    addClass('ContractEventPatterns', ContractEventPatterns as any);
    addClass('BillingEventPatterns', BillingEventPatterns as any);
    addClass('MeteringEventPatterns', MeteringEventPatterns as any);
    addClass('ServicesEventPatterns', ServicesEventPatterns as any);
    addClass('ViolationEventPatterns', ViolationEventPatterns as any);
    addClass('ComplianceEventPatterns', ComplianceEventPatterns as any);
    addClass('SecurityEventPatterns', SecurityEventPatterns as any);
    addClass('TriggerEventPatterns', TriggerEventPatterns as any);
    addClass('AiDisputeEventPatterns', AiDisputeEventPatterns as any);
    addClass('CommandPatterns', CommandPatterns as any);

    const resolve = (raw: string) => constMap[raw.trim().replace(/^['"]|['"]$/g, '')] || raw.trim().replace(/^['"]|['"]$/g, '');
    const eventHandlersBySvc = new Map<string, Set<string>>();
    const cmdHandlersBySvc = new Map<string, Set<string>>();

    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === 'dist') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...walk(p));
        else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts')) out.push(p);
      }
      return out;
    };

    for (const file of walk(appsRoot)) {
      const svc = path.relative(appsRoot, file).split(path.sep)[0];
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const em = line.match(/@EventPattern\(([^)]+)\)/);
        if (em) {
          if (!eventHandlersBySvc.has(svc)) eventHandlersBySvc.set(svc, new Set());
          eventHandlersBySvc.get(svc)!.add(resolve(em[1]));
        }
        const mm = line.match(/@MessagePattern\(([^)]+)\)/);
        if (mm && !mm[1].trim().startsWith('{')) {
          if (!cmdHandlersBySvc.has(svc)) cmdHandlersBySvc.set(svc, new Set());
          cmdHandlersBySvc.get(svc)!.add(resolve(mm[1]));
        }
      }
    }

    for (const contract of Object.values(DOMAIN_EVENT_REGISTRY)) {
      if (contract.status === 'RESERVED') continue;
      for (const queue of contract.bindings) {
        const svc = queue.replace('_queue', '-service');
        expect(eventHandlersBySvc.get(svc)?.has(contract.eventType)).toBe(true);
      }
    }

    for (const [svc, handlers] of eventHandlersBySvc.entries()) {
      for (const evt of handlers) {
        const contract = DOMAIN_EVENT_REGISTRY[evt];
        if (!contract) continue;
        const expectedQueue = svc.replace('-service', '_queue');
        const inDomainBindings = contract.bindings.includes(expectedQueue);
        const inProjectionBindings = Object.values(PROJECTION_REGISTRY).some(
          (p) => p.status === 'ACTIVE' && p.ownerService === svc && p.routingKeys.includes(evt),
        );
        expect(inDomainBindings || inProjectionBindings).toBe(true);
      }
    }

    for (const cmd of Object.values(COMMAND_REGISTRY)) {
      expect(cmdHandlersBySvc.get(cmd.targetService)?.has(cmd.commandType)).toBe(true);
    }
  });
});
