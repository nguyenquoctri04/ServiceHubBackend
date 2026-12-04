import { Test, TestingModule } from '@nestjs/testing';
import { ViolationCaseStatus, AppealStatus, LegalHoldStatus, RestrictionScopeType } from '@prisma/client-contract';
import { TriggerHandlerRegistry } from './trigger-handler.registry';
import { PaymentCriticalHandler } from './compliance-security/payment-critical.handler';
import { AppealWindowExpireHandler } from './compliance-security/appeal-window-expire.handler';
import { RestrictionAutoLiftHandler } from './compliance-security/restriction-auto-lift.handler';
import { AppealResolvedHandler } from './compliance-security/appeal-resolved.handler';
import { ComplianceWarnHandler } from './compliance-security/compliance-warn.handler';
import { ComplianceLockHandler } from './compliance-security/compliance-lock.handler';
import { PiiRetentionPurgeHandler } from './compliance-security/pii-retention-purge.handler';
import { IntegrityTamperHandler } from './compliance-security/integrity-tamper.handler';

describe('Subphase 4.4: Compliance & Platform Security Triggers (8 Triggers)', () => {
  let registry: TriggerHandlerRegistry;
  let paymentCritical: PaymentCriticalHandler;
  let appealWindowExpire: AppealWindowExpireHandler;
  let restrictionAutoLift: RestrictionAutoLiftHandler;
  let appealResolved: AppealResolvedHandler;
  let complianceWarn: ComplianceWarnHandler;
  let complianceLock: ComplianceLockHandler;
  let piiRetentionPurge: PiiRetentionPurgeHandler;
  let integrityTamper: IntegrityTamperHandler;

  let mockTx: any;
  let mockOutbox: any;

  beforeEach(async () => {
    mockTx = {
      contract: {
        update: jest.fn().mockResolvedValue({ id: 'c-1' }),
      },
      violationCase: {
        create: jest.fn().mockResolvedValue({ id: 'vc-auto-1' }),
      },
      violationAppeal: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      restriction: {
        create: jest.fn().mockResolvedValue({ id: 'res-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      legalHold: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      contractRevision: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'rev-1',
          renderedPdfHash: 'a665a45920422f9d417e4867efdc4fb8a04a1f3fff1fa07e998e86f7f7a27ae3',
        }),
      },
    };

    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TriggerHandlerRegistry,
        PaymentCriticalHandler,
        AppealWindowExpireHandler,
        RestrictionAutoLiftHandler,
        AppealResolvedHandler,
        ComplianceWarnHandler,
        ComplianceLockHandler,
        PiiRetentionPurgeHandler,
        IntegrityTamperHandler,
      ],
    }).compile();

    registry = module.get(TriggerHandlerRegistry);
    paymentCritical = module.get(PaymentCriticalHandler);
    appealWindowExpire = module.get(AppealWindowExpireHandler);
    restrictionAutoLift = module.get(RestrictionAutoLiftHandler);
    appealResolved = module.get(AppealResolvedHandler);
    complianceWarn = module.get(ComplianceWarnHandler);
    complianceLock = module.get(ComplianceLockHandler);
    piiRetentionPurge = module.get(PiiRetentionPurgeHandler);
    integrityTamper = module.get(IntegrityTamperHandler);

    registry.register(paymentCritical);
    registry.register(appealWindowExpire);
    registry.register(restrictionAutoLift);
    registry.register(appealResolved);
    registry.register(complianceWarn);
    registry.register(complianceLock);
    registry.register(piiRetentionPurge);
    registry.register(integrityTamper);
  });

  it('should register all 8 compliance and platform security handlers in the registry', () => {
    expect(registry.has('TRIG_PAYMENT_CRITICAL')).toBe(true);
    expect(registry.has('TRIG_APPEAL_WINDOW_EXPIRE')).toBe(true);
    expect(registry.has('TRIG_RESTRICTION_AUTO_LIFT')).toBe(true);
    expect(registry.has('TRIG_APPEAL_RESOLVED')).toBe(true);
    expect(registry.has('TRIG_COMPLIANCE_WARN')).toBe(true);
    expect(registry.has('TRIG_COMPLIANCE_LOCK')).toBe(true);
    expect(registry.has('TRIG_PII_RETENTION_PURGE')).toBe(true);
    expect(registry.has('TRIG_INTEGRITY_TAMPER')).toBe(true);
  });

  describe('TRIG_PAYMENT_CRITICAL', () => {
    it('should create ViolationCase proposal and require Human Gate without unilateral termination', async () => {
      const result = await paymentCritical.execute({
        executionId: 'exec-pay-crit-1',
        contract: {
          id: 'c-crit-1',
          contractNumber: 'CTR-CRIT-001',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T10:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          daysOverdue: 16,
          debtAmount: 4500000,
          invoiceId: 'INV-NOV-999',
          violationRuleId: 'rule-overdue-debt-id',
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('VIOLATION_CASE_REPORTED_AWAITING_HUMAN_GATE');
      expect(result.resultPayload.humanGateRequired).toBe(true);

      // Verify ViolationCase creation
      expect(mockTx.violationCase.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            contractId: 'c-crit-1',
            status: ViolationCaseStatus.REPORTED,
            isAutoGenerated: true,
            triggerExecutionId: 'exec-pay-crit-1',
          }),
        }),
      );

      // Verify Outbox event with humanGateRequired: true
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'contract.violation_case_created.v1',
          payload: expect.objectContaining({
            contractId: 'c-crit-1',
            humanGateRequired: true,
            debtAmount: 4500000,
            daysOverdue: 16,
          }),
        }),
      );

      // Invariant check: Contract must NOT be unilaterally updated to TERMINATED
      expect(mockTx.contract.update).not.toHaveBeenCalled();
    });
  });

  describe('TRIG_APPEAL_WINDOW_EXPIRE', () => {
    it('should NOT enforce penalty if an appeal is currently PENDING', async () => {
      mockTx.violationAppeal.findFirst.mockResolvedValue({
        id: 'appeal-1',
        status: AppealStatus.PENDING,
      });

      const result = await appealWindowExpire.execute({
        executionId: 'exec-appeal-exp-1',
        contract: { id: 'c-1', contractNumber: 'CTR-001', revision: 1 } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
        inputSnapshot: {
          violationCaseId: 'vc-1',
          penaltyAmount: 500000,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('APPEAL_PENDING_NOOP');
      expect(result.resultPayload.enforced).toBe(false);
      expect(mockOutbox.publishLocal).not.toHaveBeenCalled();
    });

    it('should enforce penalty when 7-day appeal window expired with no appeal', async () => {
      mockTx.violationAppeal.findFirst.mockResolvedValue(null);

      const result = await appealWindowExpire.execute({
        executionId: 'exec-appeal-exp-2',
        contract: {
          id: 'c-1',
          contractNumber: 'CTR-001',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
        inputSnapshot: {
          violationCaseId: 'vc-1',
          penaltyAmount: 500000,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('PENALTY_ENFORCED_NO_APPEAL');
      expect(result.resultPayload.enforced).toBe(true);

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'contract.penalty_enforced.v1',
          payload: expect.objectContaining({
            violationCaseId: 'vc-1',
            penaltyAmount: 500000,
          }),
        }),
      );
    });
  });

  describe('TRIG_RESTRICTION_AUTO_LIFT', () => {
    it('should auto-lift restriction when expiry date is reached', async () => {
      const result = await restrictionAutoLift.execute({
        executionId: 'exec-lift-1',
        contract: { id: 'c-1', contractNumber: 'CTR-001', providerId: 'p-1', revision: 1 } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T08:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          restrictionId: 'res-block-creation-1',
          providerId: 'p-1',
          scopeType: 'PLATFORM',
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('RESTRICTION_AUTO_LIFTED');
      expect(result.resultPayload.restored).toBe(true);

      expect(mockTx.restriction.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'res-block-creation-1' }),
          data: expect.objectContaining({ isDeleted: true }),
        }),
      );

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'contract.restriction_lifted.v1',
          payload: expect.objectContaining({
            providerId: 'p-1',
            restrictionId: 'res-block-creation-1',
          }),
        }),
      );
    });
  });

  describe('TRIG_APPEAL_RESOLVED', () => {
    it('should remove restrictions and issue refund event when appeal is approved', async () => {
      const result = await appealResolved.execute({
        executionId: 'exec-res-appeal-1',
        contract: {
          id: 'c-1',
          contractNumber: 'CTR-001',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T09:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          appealId: 'ap-101',
          violationCaseId: 'vc-101',
          refundPenaltyAmount: 1000000,
          resolutionNote: 'Chứng cứ bổ sung cho thấy lỗi do bất khả kháng.',
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('APPEAL_REMEDY_APPLIED');
      expect(result.resultPayload.resolved).toBe(true);

      expect(mockTx.restriction.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            violationAction: { violationCaseId: 'vc-101' },
          }),
          data: expect.objectContaining({ isDeleted: true }),
        }),
      );

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'contract.appeal_remedied.v1',
          payload: expect.objectContaining({
            appealId: 'ap-101',
            refundPenaltyAmount: 1000000,
          }),
        }),
      );
    });
  });

  describe('TRIG_COMPLIANCE_WARN', () => {
    it('should emit compliance warning 30 days before document expiration', async () => {
      const result = await complianceWarn.execute({
        executionId: 'exec-comp-warn-1',
        contract: { id: 'c-1', contractNumber: 'CTR-001', providerId: 'p-1', revision: 1 } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T08:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          documentType: 'Giấy chứng nhận PCCC',
          documentNumber: 'PCCC-HN-2024-88',
          expiresAt: '2026-12-14T08:00:00Z',
          daysRemaining: 30,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('COMPLIANCE_WARNING_ISSUED');
      expect(result.resultPayload.warned).toBe(true);

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'compliance.document_expiring.v1',
          payload: expect.objectContaining({
            documentType: 'Giấy chứng nhận PCCC',
            documentNumber: 'PCCC-HN-2024-88',
            daysRemaining: 30,
          }),
        }),
      );
    });
  });

  describe('TRIG_COMPLIANCE_LOCK', () => {
    it('should create Restriction and lock provider when document has expired', async () => {
      const result = await complianceLock.execute({
        executionId: 'exec-comp-lock-1',
        contract: { id: 'c-1', contractNumber: 'CTR-001', providerId: 'p-1', revision: 1 } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T08:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          documentType: 'Giấy phép kinh doanh dịch vụ',
          documentNumber: 'GPKD-01020304',
          providerId: 'p-1',
          violationActionId: 'act-license-expired-1',
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('COMPLIANCE_LOCK_APPLIED');
      expect(result.resultPayload.locked).toBe(true);

      expect(mockTx.restriction.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            violationActionId: 'act-license-expired-1',
            providerId: 'p-1',
            scopeType: RestrictionScopeType.PLATFORM,
          }),
        }),
      );

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'compliance.provider_locked.v1',
          payload: expect.objectContaining({
            providerId: 'p-1',
            documentType: 'Giấy phép kinh doanh dịch vụ',
          }),
        }),
      );
    });
  });

  describe('TRIG_PII_RETENTION_PURGE (Decree 13/2023/ND-CP)', () => {
    it('should STRICTLY BLOCK purge when an active LegalHold exists on the contract', async () => {
      mockTx.legalHold.findFirst.mockResolvedValue({
        id: 'hold-active-001',
        status: LegalHoldStatus.ACTIVE,
        reason: 'Tòa án yêu cầu cung cấp hồ sơ chứng cứ cho tranh chấp dân sự.',
      });

      const result = await piiRetentionPurge.execute({
        executionId: 'exec-purge-hold-1',
        contract: {
          id: 'c-hold-1',
          contractNumber: 'CTR-HOLD-001',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T08:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: { retentionMonths: 12 },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('PURGE_BLOCKED_BY_LEGAL_HOLD');
      expect(result.resultPayload.blocked).toBe(true);
      expect(result.resultPayload.legalHoldId).toBe('hold-active-001');

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'compliance.pii_purge_blocked.v1',
          payload: expect.objectContaining({
            contractId: 'c-hold-1',
            legalHoldId: 'hold-active-001',
          }),
        }),
      );
    });

    it('should successfully purge/mask PII when NO active LegalHold exists', async () => {
      mockTx.legalHold.findFirst.mockResolvedValue(null);

      const result = await piiRetentionPurge.execute({
        executionId: 'exec-purge-clean-1',
        contract: {
          id: 'c-clean-1',
          contractNumber: 'CTR-CLEAN-001',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T08:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: { retentionMonths: 12 },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('PII_DATA_PURGED');
      expect(result.resultPayload.purged).toBe(true);
      expect(result.resultPayload.masked).toBe(true);

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'compliance.pii_purged.v1',
          payload: expect.objectContaining({
            contractId: 'c-clean-1',
            retentionMonths: 12,
          }),
        }),
      );
    });
  });

  describe('TRIG_INTEGRITY_TAMPER', () => {
    const validHash = 'a665a45920422f9d417e4867efdc4fb8a04a1f3fff1fa07e998e86f7f7a27ae3';
    const tamperedHash = 'b999a45920422f9d417e4867efdc4fb8a04a1f3fff1fa07e998e86f7f7a27999';

    it('should verify clean integrity when computed PDF hash matches snapshot', async () => {
      const result = await integrityTamper.execute({
        executionId: 'exec-tamper-clean-1',
        contract: { id: 'c-1', contractNumber: 'CTR-001', revision: 1 } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
        inputSnapshot: {
          actualPdfHash: validHash,
          revisionNumber: 1,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('INTEGRITY_VERIFIED_CLEAN');
      expect(result.resultPayload.matches).toBe(true);
      expect(mockTx.contract.update).not.toHaveBeenCalled();
      expect(mockOutbox.publishLocal).not.toHaveBeenCalled();
    });

    it('should immediately FREEZE contract and emit critical alert when hash mismatch is detected', async () => {
      const result = await integrityTamper.execute({
        executionId: 'exec-tamper-bad-1',
        contract: {
          id: 'c-tampered-1',
          contractNumber: 'CTR-TAMPERED-001',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T09:30:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          actualPdfHash: tamperedHash,
          revisionNumber: 1,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('INTEGRITY_TAMPER_DETECTED_FROZEN');
      expect(result.resultPayload.matches).toBe(false);
      expect(result.resultPayload.isExecutionPaused).toBe(true);

      // Verify contract was immediately frozen
      expect(mockTx.contract.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'c-tampered-1' },
          data: expect.objectContaining({
            isExecutionPaused: true,
          }),
        }),
      );

      // Verify CRITICAL security alert event was published
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'security.integrity_tamper_detected.v1',
          payload: expect.objectContaining({
            contractId: 'c-tampered-1',
            severity: 'CRITICAL',
            actionEnforced: 'CONTRACT_EXECUTION_PAUSED',
            expectedPdfHash: validHash,
            actualPdfHash: tamperedHash,
          }),
        }),
      );
    });
  });
});

