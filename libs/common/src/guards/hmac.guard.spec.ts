import { ExecutionContext } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { HmacGuard } from './hmac.guard';
import { computeCloudEventSignature } from '../reliability/outbox.service';
import { QUEUE_TOPIC_BINDINGS, SERVICE_QUEUES } from '../rabbitmq/rabbitmq-topology.service';
import {
  BillingEventPatterns,
  ContractEventPatterns,
  ViolationEventPatterns,
} from '../constants/event.patterns';

describe('HmacGuard & RabbitMQ Topology Security Guardrails', () => {
  const SECRET = 'unit-test-shared-hmac-secret-32chars';

  let guard: HmacGuard;
  let mockConfig: any;
  let mockHmac: any;
  let mockReplay: any;

  const createRpcContext = (data: any): ExecutionContext =>
    ({
      getType: () => 'rpc',
      switchToRpc: () => ({
        getData: () => data,
      }),
    }) as any;

  beforeEach(() => {
    mockConfig = {
      get: jest.fn((key: string) => {
        if (key === 'OUTBOX_HMAC_SECRET' || key === 'HMAC_SECRET') return SECRET;
        return undefined;
      }),
    };
    mockHmac = {
      verify: jest.fn().mockReturnValue(true),
    };
    mockReplay = {
      validateTimestamp: jest.fn().mockReturnValue(true),
      checkAndStoreNonce: jest.fn().mockResolvedValue(true),
    };
    guard = new HmacGuard(mockHmac, mockReplay, mockConfig);
  });

  it('allows a CloudEvent with valid source and valid HMAC eventSignature', async () => {
    const envelope: any = {
      id: 'evt-valid-1',
      specVersion: '1.0',
      eventType: BillingEventPatterns.INVOICE_PAID,
      source: 'billing-service',
      aggregateType: 'Invoice',
      aggregateId: 'inv-1',
      aggregateRevision: 1,
      occurredAt: '2026-12-01T00:00:00.000Z',
      payload: { contractId: 'c-1', invoiceId: 'inv-1', amount: 1_500_000 },
    };
    envelope.eventSignature = computeCloudEventSignature(envelope, SECRET);

    await expect(guard.canActivate(createRpcContext(envelope))).resolves.toBe(true);
  });

  it('blocks spoofed CloudEvent source even if payload is signed', async () => {
    const envelope: any = {
      id: 'evt-spoof-1',
      specVersion: '1.0',
      eventType: BillingEventPatterns.INVOICE_PAID,
      source: 'evil-rogue-service',
      payload: { contractId: 'c-1', invoiceId: 'inv-1' },
    };
    envelope.eventSignature = computeCloudEventSignature(envelope, SECRET);

    await expect(guard.canActivate(createRpcContext(envelope))).rejects.toThrow(RpcException);
  });

  it('blocks unsigned legacy CloudEvents ({ specVersion, eventType } without eventSignature)', async () => {
    const unsignedEnvelope = {
      id: 'evt-unsigned-1',
      specVersion: '1.0',
      eventType: ContractEventPatterns.ACTIVATED,
      source: 'contract-service',
      payload: { contractId: 'c-1' },
    };

    await expect(guard.canActivate(createRpcContext(unsignedEnvelope))).rejects.toThrow(RpcException);
  });

  it('blocks CloudEvent whose payload was tampered after signing', async () => {
    const envelope: any = {
      id: 'evt-tampered-1',
      specVersion: '1.0',
      eventType: BillingEventPatterns.INVOICE_PAID,
      source: 'billing-service',
      aggregateId: 'inv-1',
      occurredAt: '2026-12-01T00:00:00.000Z',
      payload: { contractId: 'c-1', amount: 100_000 },
    };
    envelope.eventSignature = computeCloudEventSignature(envelope, SECRET);
    envelope.payload.amount = 999_999_999;

    await expect(guard.canActivate(createRpcContext(envelope))).rejects.toThrow(RpcException);
  });

  it('verifies RabbitMQ topic bindings contain zero greedy self-loop wildcards', () => {
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.CONTRACT]).not.toContain('contract.#');
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.CONTRACT]).not.toContain('contract.*');
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.CONTRACT]).not.toContain('billing.#');
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.BILLING]).not.toContain('billing.#');
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.CATALOG]).not.toContain('contract.#');

    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.CONTRACT]).toContain(BillingEventPatterns.INVOICE_PAID);
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.BILLING]).toContain(BillingEventPatterns.PENALTY_IMPOSED);
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.NOTIFICATION]).not.toContain('contract.#');
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.NOTIFICATION]).not.toContain(
      ContractEventPatterns.TRIGGERS_FROZEN,
    );
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.NOTIFICATION]).not.toContain(
      ContractEventPatterns.TRIGGERS_RESUMED,
    );
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.NOTIFICATION]).toContain(
      ContractEventPatterns.SENT_FOR_SIGNING,
    );
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.NOTIFICATION]).toContain(
      ViolationEventPatterns.CASE_RESOLVED,
    );
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.IDENTITY]).toContain('compliance.pii_purged.v1');
    expect(QUEUE_TOPIC_BINDINGS[SERVICE_QUEUES.AUDIT]).toContain('security.#');
  });
});
