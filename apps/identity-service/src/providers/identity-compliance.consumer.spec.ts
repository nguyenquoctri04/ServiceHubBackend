import { of, throwError } from 'rxjs';
import { ProviderStatus } from '@prisma/client-identity';
import { ComplianceEventPatterns } from '@app/common';
import { IdentityComplianceService } from './identity-compliance.consumer';

describe('IdentityComplianceService (Human Gate & PII Purge Safety)', () => {
  let service: IdentityComplianceService;
  let mockPrisma: any;
  let mockInbox: any;
  let mockContractClient: any;
  let mockSecureRpc: any;
  let mockOutbox: any;

  const makeEnvelope = (id: string, eventType: string, payload: any) => ({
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
    mockPrisma = {
      $transaction: jest.fn(async (opsOrFn) => {
        if (Array.isArray(opsOrFn)) return Promise.all(opsOrFn);
        return opsOrFn(mockPrisma);
      }),
      provider: {
        findUnique: jest.fn().mockResolvedValue({ id: 'prov-1', status: ProviderStatus.ACTIVE }),
        update: jest.fn().mockResolvedValue({ id: 'prov-1', status: ProviderStatus.SUSPENDED }),
      },
      identityVerification: {
        findMany: jest.fn().mockResolvedValue([{ id: 'verif-1' }, { id: 'verif-2' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      identityDocument: {
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };
    mockInbox = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    mockContractClient = {
      send: jest.fn(),
    };
    mockSecureRpc = {
      send: jest.fn((_client, pattern, data) => {
        const obs = mockContractClient.send(pattern, data);
        return require('rxjs').firstValueFrom(obs);
      }),
    };
    mockOutbox = { publishLocal: jest.fn().mockResolvedValue({ id: 'outbox-1' }) };

    service = new IdentityComplianceService(mockPrisma, mockInbox, mockContractClient, mockSecureRpc, mockOutbox);
  });

  it('commits provider lock, outbox event, and inbox completion in one transaction', async () => {
    const envelope = makeEnvelope('evt-lock-approved', ComplianceEventPatterns.PROVIDER_LOCK_APPROVED, {
      providerId: 'prov-1', decisionId: 'decision-1', approvedBy: 'admin-1', contractId: 'contract-1',
    });

    const result = await service.handleProviderLockApproved(envelope as any);

    expect(result).toEqual({ suspended: true, providerId: 'prov-1' });
    expect(mockOutbox.publishLocal).toHaveBeenCalledWith(mockPrisma, expect.objectContaining({
      idempotencyKey: 'identity:provider-locked:decision-1',
      eventType: ComplianceEventPatterns.PROVIDER_LOCKED,
    }));
    expect(mockInbox.markProcessed).toHaveBeenCalledWith(
      mockPrisma, 'identity-provider-lock-approved-consumer', 'evt-lock-approved',
    );
    expect(mockInbox.markProcessed.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockOutbox.publishLocal.mock.invocationCallOrder[0],
    );
  });

  describe('Human Gate Invariant on PROVIDER_LOCKED', () => {
    it('does NOT suspend provider without explicit adminApproved/enforced flag', async () => {
      const res = await service.handleProviderLocked(
        makeEnvelope('evt-lock-proposal', ComplianceEventPatterns.PROVIDER_LOCKED, {
          providerId: 'prov-1',
          contractId: 'c-1',
          reason: 'License expired',
        }),
      );

      expect(res).toEqual({ suspended: false, reason: 'AWAITING_HUMAN_GATE' });
      expect(mockPrisma.provider.update).not.toHaveBeenCalled();
      expect(mockInbox.markProcessed).toHaveBeenCalled();
    });

    it('suspends provider when adminApproved === true', async () => {
      const res = await service.handleProviderLocked(
        makeEnvelope('evt-lock-approved', ComplianceEventPatterns.PROVIDER_LOCKED, {
          providerId: 'prov-1',
          contractId: 'c-1',
          adminApproved: true,
          approvedBy: 'admin-uuid',
        }),
      );

      expect(res).toEqual({ suspended: true, providerId: 'prov-1' });
      expect(mockPrisma.provider.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'prov-1' },
          data: expect.objectContaining({ status: ProviderStatus.SUSPENDED }),
        }),
      );
      expect(mockInbox.markProcessed).toHaveBeenCalled();
    });
  });

  describe('Phương án A Safety Gate on PII_PURGED (NĐ 13/2023/NĐ-CP)', () => {
    it('blocks PII redaction if contract-service reports active LegalHold or open ViolationCase', async () => {
      mockContractClient.send.mockReturnValue(
        of({
          safeToPurge: false,
          contractId: 'c-1',
          customerId: 'cust-1',
          activeLegalHolds: 1,
          openViolationCases: 0,
          activeOtherContracts: 0,
          reason: 'ACTIVE_LEGAL_HOLD',
        }),
      );

      const res = await service.handlePiiPurged(
        makeEnvelope('evt-purge-blocked', ComplianceEventPatterns.PII_PURGED, {
          contractId: 'c-1',
          customerId: 'cust-1',
        }),
      );

      expect(res).toEqual({ purged: false, blocked: true, reason: 'ACTIVE_LEGAL_HOLD' });
      expect(mockPrisma.identityDocument.updateMany).not.toHaveBeenCalled();
      expect(mockInbox.markProcessed).toHaveBeenCalled();
    });

    it('fails closed and marks inbox FAILED if CONTRACT_SERVICE RPC fails', async () => {
      mockContractClient.send.mockReturnValue(throwError(() => new Error('RMQ unreachable')));

      await expect(
        service.handlePiiPurged(
          makeEnvelope('evt-purge-rpc-err', ComplianceEventPatterns.PII_PURGED, {
            contractId: 'c-1',
            customerId: 'cust-1',
          }),
        ),
      ).rejects.toThrow('RMQ unreachable');

      expect(mockPrisma.identityDocument.updateMany).not.toHaveBeenCalled();
      expect(mockInbox.markFailed).toHaveBeenCalled();
    });

    it('redacts IdentityDocument & IdentityVerification when safety check returns safeToPurge: true', async () => {
      mockContractClient.send.mockReturnValue(
        of({
          safeToPurge: true,
          contractId: 'c-1',
          customerId: 'cust-1',
          activeLegalHolds: 0,
          openViolationCases: 0,
          activeOtherContracts: 0,
          reason: 'OK',
        }),
      );

      const res = await service.handlePiiPurged(
        makeEnvelope('evt-purge-ok', ComplianceEventPatterns.PII_PURGED, {
          contractId: 'c-1',
          customerId: 'cust-1',
          purgedAt: '2026-12-01T00:00:00.000Z',
        }),
      );

      expect(mockSecureRpc.send).toHaveBeenCalledWith(
        mockContractClient,
        { cmd: 'triggers.compliance.checkPiiSafety' },
        { contractId: 'c-1', customerId: 'cust-1' },
        5000,
      );
      expect(res).toEqual({ purged: true, identityId: 'cust-1', redactedVerifications: 2 });
      expect(mockPrisma.identityDocument.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { verificationId: { in: ['verif-1', 'verif-2'] } },
          data: expect.objectContaining({
            documentNumber: '***REDACTED_ND13***',
            fullName: 'REDACTED',
            frontImageUrl: null,
            backImageUrl: null,
            selfieImageUrl: null,
          }),
        }),
      );
      expect(mockInbox.markProcessed).toHaveBeenCalled();
    });
  });
});
