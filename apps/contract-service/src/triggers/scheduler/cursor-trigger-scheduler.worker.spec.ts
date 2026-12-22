import { Test, TestingModule } from '@nestjs/testing';
import { CursorTriggerSchedulerWorker } from './cursor-trigger-scheduler.worker';
import { PrismaService } from '../../prisma/prisma.service';
import { ClauseTriggerEvaluatorService } from '../evaluator/clause-trigger-evaluator.service';
import { PenaltyCapValidatorService } from '../validators/penalty-cap-validator.service';
import { TriggerExecutionLedgerService } from '../ledger/trigger-execution-ledger.service';
import { OutboxService } from '@app/common/reliability/outbox.service';
import { DisputeFreezeService } from '../dispute/dispute-freeze.service';
import { TriggerExecutionStatus, TriggerRiskLevel } from '@prisma/client-contract';
import { BusinessHoursFilter } from './business-hours.filter';

describe('CursorTriggerSchedulerWorker', () => {
  let worker: CursorTriggerSchedulerWorker;
  let mockPrisma: any;
  let mockEvaluator: any;
  let mockPenaltyValidator: any;
  let mockLedger: any;
  let mockOutbox: any;
  let mockDisputeFreeze: any;

  beforeEach(async () => {
    mockPrisma = {
      triggerExecution: {
        findMany: jest.fn(),
        update: jest.fn(),
      },
      violationRule: {
        findFirst: jest.fn().mockResolvedValue({ id: 'rule-auto-1' }),
        create: jest.fn().mockResolvedValue({ id: 'rule-auto-1' }),
      },
      violationCase: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
      },
      contract: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn(async (cb) => cb(mockPrisma)),
    };

    mockEvaluator = {
      evaluate: jest.fn(),
    };

    mockPenaltyValidator = {
      validatePenalty: jest.fn(),
    };

    mockLedger = {
      transitionStatus: jest.fn().mockResolvedValue(true),
    };

    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue(true),
    };

    mockDisputeFreeze = {
      freezeContractTriggers: jest.fn().mockResolvedValue({ frozenExecutionsCount: 1 }),
      unfreezeContractTriggers: jest.fn().mockResolvedValue({ resumedExecutionsCount: 1 }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CursorTriggerSchedulerWorker,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ClauseTriggerEvaluatorService, useValue: mockEvaluator },
        { provide: PenaltyCapValidatorService, useValue: mockPenaltyValidator },
        { provide: TriggerExecutionLedgerService, useValue: mockLedger },
        { provide: OutboxService, useValue: mockOutbox },
        { provide: DisputeFreezeService, useValue: mockDisputeFreeze },
      ],
    }).compile();

    worker = module.get<CursorTriggerSchedulerWorker>(CursorTriggerSchedulerWorker);
  });

  describe('processPendingBatch', () => {
    it('should return empty result if no scheduled executions found', async () => {
      mockPrisma.triggerExecution.findMany.mockResolvedValue([]);
      const result = await worker.processPendingBatch(50);
      expect(result.processed).toBe(0);
      expect(result.succeeded).toBe(0);
    });

    it('should transition to PAUSED_DISPUTE if contract is execution paused', async () => {
      const mockExecution = {
        id: 'exec-1',
        contractId: 'cont-1',
        attemptCount: 0,
        contract: { id: 'cont-1', isExecutionPaused: true, revision: 1 },
        triggerVersion: {
          triggerDefinition: { code: 'TRIG_PAYMENT_REMIND', riskLevel: TriggerRiskLevel.LOW },
          conditionAst: {},
        },
      };

      mockPrisma.triggerExecution.findMany.mockResolvedValue([mockExecution]);

      const result = await worker.processPendingBatch(50);

      expect(result.processed).toBe(1);
      expect(result.paused).toBe(1);
      expect(mockLedger.transitionStatus).toHaveBeenCalledWith(
        'exec-1',
        TriggerExecutionStatus.PAUSED_DISPUTE,
        expect.objectContaining({
          errorMessage: expect.stringContaining('tranh chấp'),
        }),
      );
    });

    it('should defer execution if outside business hours for low-risk non-bypass triggers', async () => {
      jest.spyOn(BusinessHoursFilter, 'isWithinBusinessHours').mockReturnValue(false);

      const mockExecution = {
        id: 'exec-2',
        contractId: 'cont-2',
        attemptCount: 0,
        inputSnapshot: { bypassBusinessHours: false },
        contract: { id: 'cont-2', isExecutionPaused: false, revision: 1 },
        triggerVersion: {
          triggerDefinition: { code: 'TRIG_METER_WINDOW_OPEN', riskLevel: TriggerRiskLevel.LOW },
          conditionAst: {},
        },
      };

      mockPrisma.triggerExecution.findMany.mockResolvedValue([mockExecution]);
      mockPrisma.triggerExecution.update.mockResolvedValue({});

      const result = await worker.processPendingBatch(50);

      expect(result.processed).toBe(1);
      expect(result.deferred).toBe(1);
      expect(mockPrisma.triggerExecution.update).toHaveBeenCalledWith({
        where: { id: 'exec-2' },
        data: { nextAttemptAt: expect.any(Date) },
      });
    });

    it('should execute safe action and transition to SUCCEEDED when rule matches', async () => {
      jest.spyOn(BusinessHoursFilter, 'isWithinBusinessHours').mockReturnValue(true);

      const mockExecution = {
        id: 'exec-3',
        contractId: 'cont-3',
        attemptCount: 0,
        inputSnapshot: {},
        contract: { id: 'cont-3', isExecutionPaused: false, revision: 1, status: 'ACTIVE', providerId: 'prov-1' },
        triggerVersion: {
          triggerDefinition: { code: 'TRIG_APPOINTMENT_REMIND', name: 'Nhắc hẹn', riskLevel: TriggerRiskLevel.LOW },
          conditionAst: { '==': [1, 1] },
          actionConfig: { type: 'NOTIFICATION' },
        },
      };

      mockPrisma.triggerExecution.findMany.mockResolvedValue([mockExecution]);
      mockEvaluator.evaluate.mockReturnValue(true);

      const result = await worker.processPendingBatch(50);

      expect(result.processed).toBe(1);
      expect(result.succeeded).toBe(1);
      expect(mockLedger.transitionStatus).toHaveBeenCalledWith(
        'exec-3',
        TriggerExecutionStatus.SUCCEEDED,
        expect.objectContaining({
          resultPayload: expect.objectContaining({ executed: true, matched: true }),
        }),
        mockPrisma,
      );
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          eventType: 'trigger.executed_safe.v1',
          aggregateId: 'cont-3',
        }),
      );
    });

    it('should create ViolationCase and transition to AWAITING_APPROVAL for HIGH risk triggers', async () => {
      jest.spyOn(BusinessHoursFilter, 'isWithinBusinessHours').mockReturnValue(true);

      const mockExecution = {
        id: 'exec-4',
        contractId: 'cont-4',
        attemptCount: 0,
        inputSnapshot: {},
        contract: { id: 'cont-4', isExecutionPaused: false, revision: 1, status: 'ACTIVE', providerId: 'prov-2' },
        triggerVersion: {
          triggerDefinition: {
            code: 'TRIG_PAYMENT_CRITICAL',
            name: 'Nợ cước nghiêm trọng',
            riskLevel: TriggerRiskLevel.HIGH,
          },
          conditionAst: { '>': [15, 10] },
        },
      };

      mockPrisma.triggerExecution.findMany.mockResolvedValue([mockExecution]);
      mockEvaluator.evaluate.mockReturnValue(true);
      mockPrisma.violationCase.create.mockResolvedValue({});

      const result = await worker.processPendingBatch(50);

      expect(result.processed).toBe(1);
      expect(result.awaitingApproval).toBe(1);
      expect(mockLedger.transitionStatus).toHaveBeenCalledWith(
        'exec-4',
        TriggerExecutionStatus.AWAITING_APPROVAL,
        expect.objectContaining({
          resultPayload: expect.objectContaining({ requiresApproval: true }),
        }),
        mockPrisma,
      );
      expect(mockPrisma.violationCase.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          contractId: 'cont-4',
          triggerExecutionId: 'exec-4',
          isAutoGenerated: true,
          status: 'REPORTED',
        }),
      });
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          eventType: 'trigger.awaiting_approval.v1',
          aggregateId: 'cont-4',
        }),
      );
    });

    it('should retry with FAILED_RETRYABLE if evaluation throws', async () => {
      jest.spyOn(BusinessHoursFilter, 'isWithinBusinessHours').mockReturnValue(true);

      const mockExecution = {
        id: 'exec-5',
        contractId: 'cont-5',
        attemptCount: 1,
        inputSnapshot: {},
        contract: { id: 'cont-5', isExecutionPaused: false, revision: 1 },
        triggerVersion: {
          triggerDefinition: { code: 'TRIG_TEST', riskLevel: TriggerRiskLevel.LOW },
          conditionAst: {},
        },
      };

      mockPrisma.triggerExecution.findMany.mockResolvedValue([mockExecution]);
      mockEvaluator.evaluate.mockImplementation(() => {
        throw new Error('Sandbox Timeout 50ms exceeded');
      });

      const result = await worker.processPendingBatch(50);

      expect(result.processed).toBe(1);
      expect(result.failed).toBe(1);
      expect(mockLedger.transitionStatus).toHaveBeenCalledWith(
        'exec-5',
        TriggerExecutionStatus.FAILED_RETRYABLE,
        expect.objectContaining({
          errorMessage: 'Sandbox Timeout 50ms exceeded',
          maxAttempts: 3,
        }),
      );
    });
  });

  describe('observeUnpausedDisputes', () => {
    it('should find unpaused reported violation cases and freeze contract triggers', async () => {
      mockPrisma.violationCase.findMany.mockResolvedValue([
        {
          id: 'case-99',
          contractId: 'cont-99',
          description: 'Khách khiếu nại phòng hỏng khóa',
        },
      ]);

      const count = await worker.observeUnpausedDisputes();

      expect(count).toBe(1);
      expect(mockDisputeFreeze.freezeContractTriggers).toHaveBeenCalledWith(
        'cont-99',
        expect.stringContaining('Khách khiếu nại phòng hỏng khóa'),
        'case-99',
        'COMPLIANCE',
      );
    });

    it('should return 0 if no unpaused violation cases found', async () => {
      mockPrisma.violationCase.findMany.mockResolvedValue([]);
      const count = await worker.observeUnpausedDisputes();
      expect(count).toBe(0);
      expect(mockDisputeFreeze.freezeContractTriggers).not.toHaveBeenCalled();
    });
  });

  describe('observeResolvedDisputes', () => {
    it('should find paused contracts with 0 reported violations and unfreeze them', async () => {
      mockPrisma.contract.findMany.mockResolvedValue([
        { id: 'cont-resolved-1' },
      ]);

      const count = await worker.observeResolvedDisputes();

      expect(count).toBe(1);
      expect(mockDisputeFreeze.unfreezeContractTriggers).toHaveBeenCalledWith(
        'cont-resolved-1',
        'AUTOMATED_OBSERVER',
        expect.stringContaining('giải tỏa phong tỏa'),
        'COMPLIANCE',
      );
    });

    it('should return 0 if no paused contracts without open disputes found', async () => {
      mockPrisma.contract.findMany.mockResolvedValue([]);
      const count = await worker.observeResolvedDisputes();
      expect(count).toBe(0);
      expect(mockDisputeFreeze.unfreezeContractTriggers).not.toHaveBeenCalled();
    });
  });

  describe('real ClauseTriggerEvaluatorService triggerCode context', () => {
    it('evaluates seeded conditionAst { "==": [{ "var": "triggerCode" }, code] } as true', async () => {
      jest.spyOn(BusinessHoursFilter, 'isWithinBusinessHours').mockReturnValue(true);
      const realEvaluator = new ClauseTriggerEvaluatorService();
      const realWorker = new CursorTriggerSchedulerWorker(
        mockPrisma,
        realEvaluator,
        mockPenaltyValidator,
        mockLedger,
        mockOutbox,
        mockDisputeFreeze,
      );

      mockPrisma.triggerExecution.findMany.mockResolvedValue([
        {
          id: 'exec-real-ast',
          contractId: 'cont-real',
          attemptCount: 0,
          inputSnapshot: {},
          contract: {
            id: 'cont-real',
            contractNumber: 'HD-REAL',
            isExecutionPaused: false,
            revision: 1,
            status: 'ACTIVE',
            providerId: 'prov-1',
            customerId: 'cust-1',
          },
          triggerVersion: {
            triggerDefinition: {
              code: 'TRIG_PAYMENT_REMIND',
              name: 'Nhắc thanh toán',
              riskLevel: TriggerRiskLevel.LOW,
            },
            conditionAst: { '==': [{ var: 'triggerCode' }, 'TRIG_PAYMENT_REMIND'] },
            actionConfig: { action: 'SEND_PAYMENT_REMINDER' },
          },
        },
      ]);

      const res = await realWorker.processPendingBatch(10);
      expect(res.succeeded).toBe(1);
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          eventType: 'trigger.executed_safe.v1',
          payload: expect.objectContaining({ triggerCode: 'TRIG_PAYMENT_REMIND' }),
        }),
      );
    });
  });
});
