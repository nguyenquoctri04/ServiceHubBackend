import { Test, TestingModule } from '@nestjs/testing';
import { ContractActivateHandler } from '../handlers/lifecycle/contract-activate.handler';
import { MeterWindowOpenHandler } from '../handlers/metering-billing/meter-window-open.handler';
import { PaymentCriticalHandler } from '../handlers/compliance-security/payment-critical.handler';
import { PiiRetentionPurgeHandler } from '../handlers/compliance-security/pii-retention-purge.handler';
import { ViolationsService } from '../../violations/violations.service';
import { PrismaService } from '../../prisma/prisma.service';
import { OutboxService } from '@app/common/reliability/outbox.service';
import { SecureRpcService } from '@app/common';
import {
  ContractStatus,
  ViolationCaseStatus,
  ViolationActionType,
  LegalHoldStatus,
} from '@prisma/client-contract';

describe('Phase 7.4: Full End-to-End Contract & Clause Lifecycle Verification Suite', () => {
  let contractActivateHandler: ContractActivateHandler;
  let meterWindowOpenHandler: MeterWindowOpenHandler;
  let paymentCriticalHandler: PaymentCriticalHandler;
  let piiRetentionPurgeHandler: PiiRetentionPurgeHandler;
  let violationsService: ViolationsService;

  let mockPrisma: any;
  let mockOutbox: any;

  // In-memory simulated state
  let simulatedContract: any;
  let simulatedViolationCase: any = null;
  let simulatedLegalHold: any = null;

  beforeEach(async () => {
    simulatedContract = {
      id: 'contract-lifecycle-001',
      contractNumber: 'HD-2026-E2E-LIFECYCLE',
      providerId: 'provider-user-001',
      customerId: 'customer-user-002',
      status: ContractStatus.PENDING_SIGNATURE,
      revision: 1,
      isExecutionPaused: false,
      startDate: new Date('2026-01-01T00:00:00Z'),
      endDate: new Date('2026-12-31T23:59:59Z'),
      customerCcd: '079123456789',
      customerCcdFrontUrl: 'https://storage.servicehub.vn/cccd/front_079123456789.jpg',
      customerCcdBackUrl: 'https://storage.servicehub.vn/cccd/back_079123456789.jpg',
      anonymizedAt: null,
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    };

    simulatedViolationCase = null;
    simulatedLegalHold = null;

    mockPrisma = {
      $transaction: jest.fn((cb) => cb(mockPrisma)),
      contract: {
        findUnique: jest.fn().mockImplementation(({ where }) => {
          if (where.id === simulatedContract.id) return Promise.resolve({ ...simulatedContract });
          return Promise.resolve(null);
        }),
        update: jest.fn().mockImplementation(({ where, data }) => {
          if (where.id === simulatedContract.id) {
            Object.assign(simulatedContract, data);
            return Promise.resolve({ ...simulatedContract });
          }
          return Promise.resolve({ id: where.id, ...data });
        }),
      },
      contractRevision: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'rev-001',
          renderedPdfHash: 'hash-original-2026',
        }),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'rev-001',
          contractId: 'contract-lifecycle-001',
          revisionNumber: 1,
        }),
      },
      contractFile: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'file-001',
          hashContract: 'hash-orig-123',
          pdfUrl: 'https://storage.servicehub.vn/contracts/pdf-001.pdf',
        }),
      },
      violationCase: {
        findFirst: jest.fn().mockImplementation(() => {
          if (!simulatedViolationCase) return Promise.resolve(null);
          return Promise.resolve({
            ...simulatedViolationCase,
            contract: { ...simulatedContract },
          });
        }),
        findUnique: jest.fn().mockImplementation(({ where }) => {
          if (simulatedViolationCase && simulatedViolationCase.id === where.id) {
            return Promise.resolve({
              ...simulatedViolationCase,
              contract: { ...simulatedContract },
            });
          }
          return Promise.resolve(null);
        }),
        create: jest.fn().mockImplementation(({ data }) => {
          simulatedViolationCase = {
            id: 'violation-case-auto-001',
            ...data,
            contractId: simulatedContract.id,
            contract: { ...simulatedContract },
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          return Promise.resolve(simulatedViolationCase);
        }),
        update: jest.fn().mockImplementation(({ where, data }) => {
          if (simulatedViolationCase && simulatedViolationCase.id === where.id) {
            Object.assign(simulatedViolationCase, data);
            return Promise.resolve({
              ...simulatedViolationCase,
              contract: { ...simulatedContract },
            });
          }
          return Promise.resolve(null);
        }),
      },
      violationAction: {
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'action-1', ...data })),
      },
      violationRule: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'rule-customer-payment-critical',
          code: 'RULE_CRITICAL_NON_PAYMENT',
          name: 'Vi phạm quá hạn thanh toán 15 ngày',
          isActive: true,
        }),
      },
      legalHold: {
        findFirst: jest.fn().mockImplementation(() => Promise.resolve(simulatedLegalHold)),
      },
      customerIdentity: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ContractActivateHandler,
        MeterWindowOpenHandler,
        PaymentCriticalHandler,
        PiiRetentionPurgeHandler,
        ViolationsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: OutboxService, useValue: mockOutbox },
        { provide: 'NOTIFICATION_SERVICE', useValue: { emit: jest.fn(), send: jest.fn() } },
        { provide: SecureRpcService, useValue: { send: jest.fn().mockResolvedValue({ success: true }) } },
      ],
    }).compile();

    contractActivateHandler = module.get(ContractActivateHandler);
    meterWindowOpenHandler = module.get(MeterWindowOpenHandler);
    paymentCriticalHandler = module.get(PaymentCriticalHandler);
    piiRetentionPurgeHandler = module.get(PiiRetentionPurgeHandler);
    violationsService = module.get(ViolationsService);
  });

  it('Step 1: Sign with WYSIWE -> ContractActivateHandler activates contract to ACTIVE', async () => {
    expect(simulatedContract.status).toBe(ContractStatus.PENDING_SIGNATURE);

    const activateResult = await contractActivateHandler.execute({
      contract: simulatedContract,
      tx: mockPrisma,
      now: new Date('2026-01-02T10:00:00Z'),
      outboxService: mockOutbox,
      executionId: 'exec-activate-001',
      triggerVersion: {} as any,
      inputSnapshot: {},
    });

    expect(activateResult.success).toBe(true);
    expect(activateResult.actionTaken).toBe('ACTIVATED_CONTRACT');
    expect(simulatedContract.status).toBe(ContractStatus.ACTIVE);
    expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
      mockPrisma,
      expect.objectContaining({
        eventType: 'contract.activated.v1',
      }),
    );
  });

  it('Step 2: Meter reading window opens -> MeterWindowOpenHandler issues scheduled reminder', async () => {
    simulatedContract.status = ContractStatus.ACTIVE;

    const meterResult = await meterWindowOpenHandler.execute({
      contract: simulatedContract,
      tx: mockPrisma,
      now: new Date('2026-01-25T00:00:00Z'),
      outboxService: mockOutbox,
      executionId: 'exec-meter-001',
      triggerVersion: {} as any,
      inputSnapshot: {},
    });

    expect(meterResult.success).toBe(true);
    expect(meterResult.actionTaken).toBe('METER_WINDOW_OPENED');
    expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
      mockPrisma,
      expect.objectContaining({
        eventType: 'metering.window_opened.v1',
      }),
    );
  });

  it('Step 3: 15-day overdue debt -> PaymentCriticalHandler automatically creates ViolationCase with 3-day Cure Period', async () => {
    simulatedContract.status = ContractStatus.ACTIVE;

    const criticalDebtResult = await paymentCriticalHandler.execute({
      contract: simulatedContract,
      tx: mockPrisma,
      now: new Date('2026-02-15T00:00:00Z'),
      outboxService: mockOutbox,
      executionId: 'exec-payment-critical-001',
      triggerVersion: {} as any,
      inputSnapshot: {
        overdueDays: 16,
        overdueAmount: 5000000,
        curePeriodDays: 3,
      },
    });

    expect(criticalDebtResult.success).toBe(true);
    expect(criticalDebtResult.actionTaken).toBe('VIOLATION_CASE_REPORTED_AWAITING_HUMAN_GATE');
    expect(simulatedViolationCase).toBeDefined();
    expect(simulatedViolationCase.status).toBe(ViolationCaseStatus.REPORTED);
    expect(simulatedViolationCase.isAutoGenerated).toBe(true);
    expect(simulatedViolationCase.triggerExecutionId).toBe('exec-payment-critical-001');

    // Verify 3-day Cure Period deadline dispatched in outbox payload
    expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
      mockPrisma,
      expect.objectContaining({
        eventType: 'contract.violation_case_created.v1',
        payload: expect.objectContaining({
          curePeriodDays: 3,
          humanGateRequired: true,
        }),
      }),
    );
  });

  it('Step 4: Hard Invariant Guard: Robot/SYSTEM actor is strictly FORBIDDEN from terminating contract', async () => {
    simulatedContract.status = ContractStatus.ACTIVE;
    simulatedViolationCase = {
      id: 'violation-case-auto-001',
      providerId: 'provider-user-001',
      contractId: simulatedContract.id,
      status: 'REPORTED',
      reportedBy: 'provider-user-001',
      isAutoGenerated: true,
      description: 'Auto violation',
      createdAt: new Date(),
      contract: { ...simulatedContract },
    };

    // Attempting resolution as SYSTEM
    await expect(
      violationsService.handleAction({
        providerId: 'provider-user-001',
        violationCaseId: 'violation-case-auto-001',
        actionType: ViolationActionType.TERMINATE_CONTRACT,
        description: 'Robot auto-termination attempt',
        performedBy: 'SYSTEM',
        resolveViolation: true,
      }),
    ).rejects.toThrow();

    // Ensure contract is NOT terminated by robot
    expect(simulatedContract.status).not.toBe(ContractStatus.TERMINATED);
  });

  it('Step 5: Human Gate: Provider (human user) reviews and approves contract termination', async () => {
    simulatedContract.status = ContractStatus.ACTIVE;
    simulatedViolationCase = {
      id: 'violation-case-auto-001',
      providerId: 'provider-user-001',
      contractId: simulatedContract.id,
      status: 'REPORTED',
      reportedBy: 'provider-user-001',
      isAutoGenerated: true,
      description: 'Auto violation',
      createdAt: new Date(),
      contract: { ...simulatedContract },
    };

    const resolveResult = await violationsService.handleAction({
      providerId: 'provider-user-001',
      violationCaseId: 'violation-case-auto-001',
      actionType: ViolationActionType.TERMINATE_CONTRACT,
      description: 'Provider xác nhận khách không khắc phục cước sau 15 ngày nợ + 3 ngày ân hạn.',
      performedBy: 'provider-user-001',
      resolveViolation: true,
    });

    expect(resolveResult.action.actionType).toBe(ViolationActionType.TERMINATE_CONTRACT);
    expect(simulatedViolationCase.status).toBe(ViolationCaseStatus.RESOLVED);

    // Verify contract has transitioned to TERMINATED
    expect(simulatedContract.status).toBe(ContractStatus.TERMINATED);
  });

  describe('Step 6: CCCD Retention Purge after 12 months (ND 13/2023/ND-CP)', () => {
    it('Case A: Active Legal Hold prevents CCCD deletion to preserve evidence', async () => {
      // Contract terminated > 12 months ago
      simulatedContract.status = ContractStatus.TERMINATED;
      simulatedContract.updatedAt = new Date('2025-01-01T00:00:00Z');

      // Active legal hold
      simulatedLegalHold = {
        id: 'lh-dispute-001',
        contractId: simulatedContract.id,
        status: LegalHoldStatus.ACTIVE,
        reason: 'Tòa án yêu cầu cung cấp hồ sơ tranh chấp',
      };

      const purgeResult = await piiRetentionPurgeHandler.execute({
        contract: simulatedContract,
        tx: mockPrisma,
        now: new Date('2026-11-14T00:00:00Z'),
        outboxService: mockOutbox,
        executionId: 'exec-purge-001',
        triggerVersion: {} as any,
        inputSnapshot: {},
      });

      expect(purgeResult.success).toBe(true);
      expect(purgeResult.actionTaken).toBe('PURGE_BLOCKED_BY_LEGAL_HOLD');
      expect(purgeResult.resultPayload.blocked).toBe(true);
      // Data remains intact
      expect(simulatedContract.customerCcd).toBe('079123456789');
    });

    it('Case B: Once Legal Hold is released, CCCD data is securely purged', async () => {
      // Contract terminated > 12 months ago
      simulatedContract.status = ContractStatus.TERMINATED;
      simulatedContract.updatedAt = new Date('2025-01-01T00:00:00Z');

      // No active legal hold
      simulatedLegalHold = null;

      const purgeResult = await piiRetentionPurgeHandler.execute({
        contract: simulatedContract,
        tx: mockPrisma,
        now: new Date('2026-11-14T00:00:00Z'),
        outboxService: mockOutbox,
        executionId: 'exec-purge-002',
        triggerVersion: {} as any,
        inputSnapshot: {},
      });

      expect(purgeResult.success).toBe(true);
      expect(purgeResult.actionTaken).toBe('PII_DATA_PURGED');
      expect(purgeResult.resultPayload.purged).toBe(true);

      // Verify privacy compliance event published
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          eventType: 'compliance.pii_purged.v1',
          payload: expect.objectContaining({
            contractId: simulatedContract.id,
            retentionMonths: 12,
          }),
        }),
      );
    });
  });
});
