import { TriggerExecutionStatus, ViolationCaseStatus } from '@prisma/client-contract';
import { TriggerEventsService } from '../consumers/trigger-events.service';
import { CursorTriggerSchedulerWorker } from './cursor-trigger-scheduler.worker';

describe('High-Risk Gates: TRIG_INTEGRITY_TAMPER & TRIG_PII_RETENTION_PURGE', () => {
  describe('TriggerEventsService.resolveIntegrityTamper & checkPiiPurgeSafety', () => {
    let service: TriggerEventsService;
    let mockPrisma: any;
    let mockLedger: any;
    let mockOutbox: any;
    let mockDisputeFreeze: any;

    beforeEach(() => {
      mockPrisma = {
        $transaction: jest.fn(async (fn) => fn(mockPrisma)),
        contract: {
          findUnique: jest.fn(),
          count: jest.fn(),
          update: jest.fn(),
        },
        legalHold: { count: jest.fn() },
        violationCase: { count: jest.fn() },
        triggerExecution: { findUnique: jest.fn(), findFirst: jest.fn() },
      };
      mockLedger = {
        transitionStatus: jest.fn().mockResolvedValue({}),
      };
      mockOutbox = {
        publishLocal: jest.fn().mockResolvedValue({}),
      };
      mockDisputeFreeze = {
        unfreezeContractTriggers: jest.fn().mockResolvedValue({ resumedExecutionsCount: 1 }),
      };

      service = new TriggerEventsService(
        mockPrisma,
        {} as any,
        mockOutbox,
        mockDisputeFreeze,
        mockLedger,
      );
    });

    it('checkPiiPurgeSafety returns BLOCKED when active LegalHold or open ViolationCase or other ACTIVE contracts exist', async () => {
      mockPrisma.contract.findUnique.mockResolvedValue({
        id: 'c-1',
        customerId: 'cust-1',
        status: 'EXPIRED',
      });
      mockPrisma.legalHold.count.mockResolvedValueOnce(1);
      mockPrisma.violationCase.count.mockResolvedValueOnce(0);
      mockPrisma.contract.count.mockResolvedValueOnce(0);

      const resHold = await service.checkPiiPurgeSafety({ contractId: 'c-1' });
      expect(resHold.safeToPurge).toBe(false);
      expect(resHold.reason).toBe('ACTIVE_LEGAL_HOLD');

      mockPrisma.legalHold.count.mockResolvedValueOnce(0);
      mockPrisma.violationCase.count.mockResolvedValueOnce(0);
      mockPrisma.contract.count.mockResolvedValueOnce(1);

      const resOther = await service.checkPiiPurgeSafety({ contractId: 'c-1' });
      expect(resOther.safeToPurge).toBe(false);
      expect(resOther.reason).toBe('CUSTOMER_HAS_OTHER_ACTIVE_CONTRACTS');

      mockPrisma.legalHold.count.mockResolvedValueOnce(0);
      mockPrisma.violationCase.count.mockResolvedValueOnce(0);
      mockPrisma.contract.count.mockResolvedValueOnce(0);

      const resOk = await service.checkPiiPurgeSafety({ contractId: 'c-1' });
      expect(resOk.safeToPurge).toBe(true);
      expect(resOk.customerId).toBe('cust-1');
    });

    it('resolveIntegrityTamper supports Admin UNFREEZE after manual audit', async () => {
      mockPrisma.triggerExecution.findUnique.mockResolvedValue({
        id: 'exec-tamper-1',
        contractId: 'c-1',
        status: TriggerExecutionStatus.AWAITING_APPROVAL,
        resultPayload: { matches: false },
      });

      const res = await service.resolveIntegrityTamper({
        contractId: 'c-1',
        executionId: 'exec-tamper-1',
        adminUserId: 'admin-1',
        resolution: 'UNFREEZE',
        reason: 'PDF re-signed and verified',
      });

      expect(res.resolved).toBe(true);
      expect(res.resolution).toBe('UNFREEZE');
      expect(mockLedger.transitionStatus).toHaveBeenCalledWith(
        'exec-tamper-1',
        TriggerExecutionStatus.SUCCEEDED,
        expect.anything(),
      );
      expect(mockDisputeFreeze.unfreezeContractTriggers).toHaveBeenCalledWith(
        'c-1',
        'admin-1',
        'PDF re-signed and verified',
        'ADMIN',
        'exec-tamper-1',
      );
    });
  });

  describe('CursorTriggerSchedulerWorker Phương án A execution flow', () => {
    it('moves TRIG_INTEGRITY_TAMPER to AWAITING_APPROVAL (ADMIN_SECURITY_UNLOCK) without creating Customer ViolationCase when tamper detected', async () => {
      const mockPrisma: any = {
        $transaction: jest.fn(async (fn) => fn(mockPrisma)),
        violationCase: { findFirst: jest.fn(), create: jest.fn() },
        violationRule: { findFirst: jest.fn(), create: jest.fn() },
        triggerExecution: { findMany: jest.fn() },
      };
      const mockLedger: any = {
        transitionStatus: jest.fn().mockResolvedValue({}),
      };
      const mockRegistry: any = {
        get: jest.fn().mockReturnValue({
          triggerCode: 'TRIG_INTEGRITY_TAMPER',
          execute: jest.fn().mockResolvedValue({
            success: true,
            actionTaken: 'INTEGRITY_TAMPER_DETECTED_FROZEN',
            resultPayload: { matches: false, isExecutionPaused: true },
          }),
        }),
      };
      const mockOutbox: any = { publishLocal: jest.fn().mockResolvedValue({}) };

      const mockEvaluator: any = { evaluate: jest.fn().mockReturnValue(true) };
      const mockPenaltyValidator: any = {};
      const mockDisputeFreeze: any = {};

      const worker = new CursorTriggerSchedulerWorker(
        mockPrisma,
        mockEvaluator,
        mockPenaltyValidator,
        mockLedger,
        mockOutbox,
        mockDisputeFreeze,
        mockRegistry,
      );
      mockPrisma.triggerExecution.findMany.mockResolvedValueOnce([
        {
          id: 'exec-tamper-1',
          contractId: 'c-1',
          attempts: 0,
          maxAttempts: 3,
          inputSnapshot: { revisionNumber: 1, expectedPdfHash: 'aaa', actualPdfHash: 'bbb', bypassBusinessHours: true },
          contract: { id: 'c-1', contractNumber: 'HD-1', revision: 1, providerId: 'p-1', customerId: 'u-1', status: 'ACTIVE', isExecutionPaused: false },
          triggerVersion: { conditionAst: {}, triggerDefinition: { code: 'TRIG_INTEGRITY_TAMPER', riskLevel: 'HIGH' } },
        },
      ]);

      await worker.processPendingBatch(10);

      expect(mockPrisma.violationCase.create).not.toHaveBeenCalled();
      expect(mockLedger.transitionStatus).toHaveBeenCalledWith(
        'exec-tamper-1',
        TriggerExecutionStatus.AWAITING_APPROVAL,
        expect.objectContaining({
          resultPayload: expect.objectContaining({ humanGateType: 'ADMIN_SECURITY_UNLOCK' }),
        }),
        expect.anything(),
      );
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ eventType: 'trigger.awaiting_approval.v1' }),
      );
    });

    it('blocks TRIG_PII_RETENTION_PURGE if open ViolationCase (REPORTED) exists on contract', async () => {
      const mockHandler = { triggerCode: 'TRIG_PII_RETENTION_PURGE', execute: jest.fn() };
      const mockPrisma: any = {
        $transaction: jest.fn(async (fn) => fn(mockPrisma)),
        violationCase: { findFirst: jest.fn().mockResolvedValue({ id: 'vc-open-1', status: ViolationCaseStatus.REPORTED }) },
        triggerExecution: { findMany: jest.fn() },
      };
      const mockLedger: any = { transitionStatus: jest.fn().mockResolvedValue({}) };
      const mockRegistry: any = { get: jest.fn().mockReturnValue(mockHandler) };
      const mockOutbox: any = { publishLocal: jest.fn().mockResolvedValue({}) };

      const mockEvaluator: any = { evaluate: jest.fn().mockReturnValue(true) };
      const mockPenaltyValidator: any = {};
      const mockDisputeFreeze: any = {};

      const worker = new CursorTriggerSchedulerWorker(
        mockPrisma,
        mockEvaluator,
        mockPenaltyValidator,
        mockLedger,
        mockOutbox,
        mockDisputeFreeze,
        mockRegistry,
      );
      mockPrisma.triggerExecution.findMany.mockResolvedValueOnce([
        {
          id: 'exec-pii-1',
          contractId: 'c-1',
          attempts: 0,
          maxAttempts: 3,
          inputSnapshot: { retentionMonths: 12, bypassBusinessHours: true },
          contract: { id: 'c-1', contractNumber: 'HD-1', revision: 1, status: 'TERMINATED', isExecutionPaused: false },
          triggerVersion: { conditionAst: {}, triggerDefinition: { code: 'TRIG_PII_RETENTION_PURGE', riskLevel: 'HIGH' } },
        },
      ]);

      await worker.processPendingBatch(10);

      expect(mockHandler.execute).not.toHaveBeenCalled();
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ eventType: 'compliance.pii_purge_blocked.v1' }),
      );
    });
  });
});
