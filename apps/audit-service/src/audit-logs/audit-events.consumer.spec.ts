import { AuditAction } from '@prisma/client-audit';
import {
  ComplianceEventPatterns,
  ContractEventPatterns,
  SecurityEventPatterns,
} from '@app/common';
import { AuditEventsService, redactAuditPayload } from './audit-events.consumer';

describe('AuditEventsService (Audit Trail & PII Redaction)', () => {
  let service: AuditEventsService;
  let mockPrisma: any;
  let mockInbox: any;
  let mockAuditLogs: any;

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
    mockPrisma = {};
    mockInbox = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    mockAuditLogs = {
      createLog: jest.fn().mockResolvedValue({ success: true, logId: 'log-1' }),
    };

    service = new AuditEventsService(mockPrisma, mockInbox, mockAuditLogs);
  });

  it('recursively redacts sensitive PII & credential fields before persisting audit logs', () => {
    const raw = {
      contractId: 'c-1',
      customerCccd: '079099000999',
      nested: {
        documentNumber: '123456789',
        frontImageUrl: 'https://cdn.example/cccd.jpg',
        email: 'user@example.com',
        safeField: 'HD-2026-01',
      },
      eventSignature: 'hmac-abc',
    };

    const redacted = redactAuditPayload(raw) as any;
    expect(redacted.contractId).toBe('c-1');
    expect(redacted.customerCccd).toBe('[REDACTED]');
    expect(redacted.nested.documentNumber).toBe('[REDACTED]');
    expect(redacted.nested.frontImageUrl).toBe('[REDACTED]');
    expect(redacted.nested.email).toBe('[REDACTED]');
    expect(redacted.nested.safeField).toBe('HD-2026-01');
    expect(redacted.eventSignature).toBe('[REDACTED]');
  });

  it('records integrity tamper & contract termination with mapped AuditAction and UUID actor', async () => {
    await service.handleAuditEvent(
      makeEnvelope('evt-audit-1', SecurityEventPatterns.INTEGRITY_TAMPER_DETECTED, {
        contractId: 'c-1',
        documentNumber: '0011223344',
        message: 'PDF hash mismatch detected',
      }),
    );

    await service.handleAuditEvent(
      makeEnvelope('evt-audit-2', ContractEventPatterns.TERMINATED, {
        contractId: 'c-1',
        terminatedBy: '11111111-1111-4111-8111-111111111111',
        message: 'Terminated by admin',
      }),
    );

    expect(mockAuditLogs.createLog).toHaveBeenCalledTimes(2);
    expect(mockAuditLogs.createLog.mock.calls[0][0].action).toBe(AuditAction.OTHER);
    expect(mockAuditLogs.createLog.mock.calls[0][0].newData.payload.documentNumber).toBe('[REDACTED]');
    expect(mockAuditLogs.createLog.mock.calls[1][0].action).toBe(AuditAction.TERMINATE_CONTRACT);
    expect(mockAuditLogs.createLog.mock.calls[1][0].userId).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('skips duplicate audit events via InboxService', async () => {
    mockInbox.claim.mockResolvedValueOnce(false);

    const res = await service.handleAuditEvent(
      makeEnvelope('evt-audit-dup', ComplianceEventPatterns.PII_PURGED, { contractId: 'c-1' }),
    );

    expect(res).toEqual({ deduplicated: true });
    expect(mockAuditLogs.createLog).not.toHaveBeenCalled();
  });

  it('maps ContractEventPatterns.SIGNED to AuditAction.SIGN_CONTRACT', async () => {
    await service.handleAuditEvent(
      makeEnvelope('evt-audit-signed', ContractEventPatterns.SIGNED, {
        contractId: 'c-1',
        actorId: '22222222-2222-4222-8222-222222222222',
        message: 'Both parties verified signatures',
      }),
    );

    expect(mockAuditLogs.createLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.SIGN_CONTRACT,
        userId: '22222222-2222-4222-8222-222222222222',
      }),
    );
  });

  it('processes CloudEvents v2 lowercase wire envelopes (type, data, orderingkey, aggregateid)', async () => {
    const res = await service.handleAuditEvent({
      specversion: '1.0',
      id: 'evt-audit-v2',
      source: 'urn:servicehub:contract-service',
      type: ContractEventPatterns.ACTIVATED,
      time: '2026-12-22T00:00:00.000Z',
      aggregatetype: 'Contract',
      aggregateid: 'c-v2-1',
      orderingkey: 'Contract:c-v2-1',
      data: {
        contractId: 'c-v2-1',
        actorId: '33333333-3333-4333-8333-333333333333',
        message: 'Activated via v2 envelope',
      },
    } as any);

    expect(res).toEqual({ recorded: true, eventType: ContractEventPatterns.ACTIVATED });
    expect(mockAuditLogs.createLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.UPDATE_CONTRACT,
        entityId: 'c-v2-1',
        userId: '33333333-3333-4333-8333-333333333333',
      }),
    );
  });
});
