import {
  AiDisputeEventPatterns,
  BillingEventPatterns,
  ComplianceEventPatterns,
  ContractEventPatterns,
  DisputeEventPatterns,
  MeteringEventPatterns,
  SecurityEventPatterns,
  ServicesEventPatterns,
  TriggerEventPatterns,
  ViolationEventPatterns,
} from '../constants/event.patterns';
import { AuditPatterns } from '../constants/audit.patterns';
import { NotificationPatterns } from '../constants/notification.patterns';
import {
  canonicalJson,
  COMMAND_REGISTRY,
  DEFAULT_TENANT_SCOPE,
  deriveCommandIdempotencyKey,
  deriveOrderingKey,
  deriveSagaCommandIdempotencyKey,
  DOMAIN_EVENT_REGISTRY,
  formatStreamSequence,
  normalizeTenantScope,
  OPERATIONAL_EVENT_REGISTRY,
  OPERATION_OWNER_ALLOWLIST,
  parseStreamSequence,
  PROJECTION_REGISTRY,
  resolveCommandContract,
} from './index';

describe('C1 Platform Contracts & Registries Baseline', () => {
  it('registers all 66 Domain Events separately from 2 Operational Events and RPC patterns', () => {
    const allEventConstants = [
      ...Object.values(ContractEventPatterns),
      ...Object.values(BillingEventPatterns),
      ...Object.values(MeteringEventPatterns),
      ...Object.values(ServicesEventPatterns),
      ...Object.values(ViolationEventPatterns),
      ...Object.values(DisputeEventPatterns),
      ...Object.values(ComplianceEventPatterns),
      ...Object.values(SecurityEventPatterns),
      ...Object.values(TriggerEventPatterns),
      ...Object.values(AiDisputeEventPatterns),
    ];

    expect(allEventConstants).toHaveLength(66);
    expect(Object.keys(DOMAIN_EVENT_REGISTRY)).toHaveLength(66);
    for (const evt of allEventConstants) {
      expect(DOMAIN_EVENT_REGISTRY[evt]).toBeDefined();
    }

    expect(Object.keys(OPERATIONAL_EVENT_REGISTRY)).toEqual([
      AuditPatterns.LOG,
      NotificationPatterns.SESSION_DISPLACED,
    ]);
    expect(OPERATIONAL_EVENT_REGISTRY[AuditPatterns.LOG].durableInbox).toBe(false);
    expect(OPERATIONAL_EVENT_REGISTRY[NotificationPatterns.SESSION_DISPLACED].durableInbox).toBe(false);
    expect(DOMAIN_EVENT_REGISTRY[NotificationPatterns.CREATE_IN_APP]).toBeUndefined();
  });

  it('activates billing.invoice_cancelled.v1 and contract.signed.v1 in Wave 5 with explicit bindings', () => {
    expect(DOMAIN_EVENT_REGISTRY[BillingEventPatterns.INVOICE_CANCELLED].status).toBe('ACTIVE');
    expect(DOMAIN_EVENT_REGISTRY[BillingEventPatterns.INVOICE_CANCELLED].bindings).toEqual([
      'contract_queue',
      'notification_queue',
    ]);
    expect(DOMAIN_EVENT_REGISTRY[ContractEventPatterns.SIGNED].status).toBe('ACTIVE');
    expect(DOMAIN_EVENT_REGISTRY[ContractEventPatterns.SIGNED].bindings).toEqual([
      'contract_queue',
      'notification_queue',
      'audit_queue',
    ]);
  });

  it('validates D-10 static operation owner allowlist and D-11 bigint streamSequence serialization', () => {
    expect(OPERATION_OWNER_ALLOWLIST).toEqual({
      contracts: 'CONTRACT_SERVICE',
      billing: 'BILLING_SERVICE',
      identity: 'IDENTITY_SERVICE',
      signatures: 'SIGNATURE_SERVICE',
    });

    expect(parseStreamSequence('9007199254740993')).toBe(9007199254740993n);
    expect(formatStreamSequence(9007199254740993n)).toBe('9007199254740993');
    expect(formatStreamSequence(null)).toBeNull();
    expect(() => parseStreamSequence('0')).toThrow('INVALID_STREAM_SEQUENCE');
    expect(() => parseStreamSequence('-1')).toThrow('INVALID_STREAM_SEQUENCE');
    expect(() => parseStreamSequence('12.5')).toThrow('INVALID_STREAM_SEQUENCE');
    expect(() => parseStreamSequence('abc')).toThrow('INVALID_STREAM_SEQUENCE');
  });

  it('validates D-13 RFC 8785 JCS canonicalJson & fixed-length command idempotency keys', () => {
    expect(canonicalJson({ b: 2, a: 1, c: undefined })).toBe('{"a":1,"b":2}');
    expect(canonicalJson({ x: -0, y: [undefined, true, 'ok'] })).toBe('{"x":0,"y":[null,true,"ok"]}');
    expect(normalizeTenantScope(null)).toBe(DEFAULT_TENANT_SCOPE);
    expect(deriveOrderingKey('Contract', '0194b1a2-7c3d-7000-8000-000000000001')).toBe(
      'Contract:0194b1a2-7c3d-7000-8000-000000000001',
    );

    const longRawKey = 'A'.repeat(255);
    const k1 = deriveCommandIdempotencyKey({
      operationScope: 'CONTRACT_CREATE_V1',
      commandType: 'FinalizeContractRenewal',
      actorId: 'actor-1',
      tenantScope: '',
      rawKey: longRawKey,
    });
    const k2 = deriveCommandIdempotencyKey({
      operationScope: 'CONTRACT_RENEW_V1',
      commandType: 'FinalizeContractRenewal',
      actorId: 'actor-1',
      tenantScope: '',
      rawKey: longRawKey,
    });
    expect(k1).toHaveLength(71);
    expect(k2).toHaveLength(71);
    expect(k1).not.toBe(k2);

    const s1 = deriveSagaCommandIdempotencyKey({
      sagaId: 'saga-1',
      targetService: 'billing-service',
      commandType: 'IssueDepositInvoice',
      stepInstanceKey: 'step-1',
    });
    expect(s1).toHaveLength(72);
  });

  it('validates command & projection registries', () => {
    expect(resolveCommandContract('IssueDepositInvoice').profile).toBe('SAGA_REPLY');
    expect(resolveCommandContract('FinalizeContractRenewal').profile).toBe('STANDARD');
    expect(() => resolveCommandContract('NonExistentCommand')).toThrow('UNKNOWN_COMMAND_CONTRACT');
    expect(Object.keys(COMMAND_REGISTRY).length).toBeGreaterThanOrEqual(8);
    expect(Object.keys(PROJECTION_REGISTRY).length).toBe(5);
  });
});
