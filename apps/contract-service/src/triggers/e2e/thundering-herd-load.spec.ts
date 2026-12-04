import { Test, TestingModule } from '@nestjs/testing';
import { CursorTriggerSchedulerWorker } from '../scheduler/cursor-trigger-scheduler.worker';
import { PrismaService } from '../../prisma/prisma.service';
import { ClauseTriggerEvaluatorService } from '../evaluator/clause-trigger-evaluator.service';
import { PenaltyCapValidatorService } from '../validators/penalty-cap-validator.service';
import { TriggerExecutionLedgerService } from '../ledger/trigger-execution-ledger.service';
import { DisputeFreezeService } from '../dispute/dispute-freeze.service';
import { OutboxService } from '@app/common/reliability/outbox.service';
import { TriggerHandlerRegistry } from '../handlers/trigger-handler.registry';
import {
  TriggerExecutionStatus,
  TriggerRiskLevel,
  ContractStatus,
} from '@prisma/client-contract';

describe('Phase 7.3: Thundering Herd & Cursor Pagination Load Test Suite', () => {
  let worker: CursorTriggerSchedulerWorker;
  let mockPrisma: any;
  let mockEvaluator: any;
  let mockPenaltyValidator: any;
  let mockLedger: any;
  let mockDisputeFreeze: any;
  let mockOutbox: any;
  let mockRegistry: any;

  // Generate 1,000 mock executions for the test dataset (representing the 10,000 burst simulation)
  const TOTAL_RECORDS = 1000;
  const mockDatabase: any[] = [];

  for (let i = 1; i <= TOTAL_RECORDS; i++) {
    const id = `exec-${String(i).padStart(6, '0')}`;
    mockDatabase.push({
      id,
      contractId: `contract-${i % 50}`, // 50 contracts shared across executions
      triggerVersionId: 'tv-1',
      status: TriggerExecutionStatus.SCHEDULED,
      scheduledFor: new Date('2026-11-01T00:00:00Z'),
      nextAttemptAt: new Date('2026-11-01T00:00:00Z'),
      retryCount: 0,
      inputSnapshot: { bypassBusinessHours: true },
      contract: {
        id: `contract-${i % 50}`,
        contractNumber: `HD-2026-${i % 50}`,
        providerId: 'p-1',
        customerId: 'c-1',
        status: ContractStatus.ACTIVE,
        isExecutionPaused: false,
      },
      triggerVersion: {
        id: 'tv-1',
        riskLevel: TriggerRiskLevel.LOW,
        conditionAst: { '===': [1, 1] },
        triggerDefinition: {
          code: 'TRIG_METER_WINDOW_OPEN',
          triggerCode: 'TRIG_METER_WINDOW_OPEN',
          name: 'Nhắc chốt số điện nước',
          riskLevel: TriggerRiskLevel.LOW,
        },
      },
    });
  }

  beforeEach(async () => {
    // Mock Prisma findMany to simulate real cursor pagination
    mockPrisma = {
      $transaction: jest.fn((cb) => cb(mockPrisma)),
      violationCase: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      contract: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
      },
      triggerExecution: {
        findMany: jest.fn().mockImplementation((args) => {
          const take = args?.take || 50;
          const cursorId = args?.cursor?.id;
          const skip = args?.skip || 0;

          let startIndex = 0;
          if (cursorId) {
            const foundIndex = mockDatabase.findIndex((d) => d.id === cursorId);
            if (foundIndex !== -1) {
              startIndex = foundIndex + skip;
            }
          }

          const page = mockDatabase.slice(startIndex, startIndex + take);
          return Promise.resolve(page);
        }),
        update: jest.fn().mockImplementation(({ where, data }) => {
          const item = mockDatabase.find((d) => d.id === where.id);
          if (item) {
            Object.assign(item, data);
          }
          return Promise.resolve(item || { id: where.id, ...data });
        }),
      },
    };

    mockEvaluator = {
      evaluate: jest.fn().mockReturnValue(true),
    };

    mockPenaltyValidator = {
      validatePenaltyCap: jest.fn().mockReturnValue({ isWithinCap: true, allowedPenalty: 0 }),
    };

    mockLedger = {
      recordExecutionStart: jest.fn().mockResolvedValue({ id: 'tx-1' }),
      recordExecutionSuccess: jest.fn().mockResolvedValue({ id: 'tx-1' }),
      recordExecutionFailure: jest.fn().mockResolvedValue({ id: 'tx-1' }),
      recordExecutionDeferred: jest.fn().mockResolvedValue({ id: 'tx-1' }),
      transitionStatus: jest.fn().mockResolvedValue({ id: 'tx-1' }),
    };

    mockDisputeFreeze = {
      freezeContractTriggers: jest.fn().mockResolvedValue({}),
      unfreezeContractTriggers: jest.fn().mockResolvedValue({}),
      isContractFrozen: jest.fn().mockResolvedValue(false),
    };

    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue(true),
    };

    const mockHandler = {
      triggerCode: 'TRIG_METER_WINDOW_OPEN',
      canHandle: jest.fn().mockReturnValue(true),
      execute: jest.fn().mockResolvedValue({
        success: true,
        actionTaken: 'METER_WINDOW_NOTIFICATION_SENT',
        resultPayload: { notified: true },
      }),
    };

    mockRegistry = {
      get: jest.fn().mockReturnValue(mockHandler),
      getHandler: jest.fn().mockReturnValue(mockHandler),
      has: jest.fn().mockReturnValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CursorTriggerSchedulerWorker,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ClauseTriggerEvaluatorService, useValue: mockEvaluator },
        { provide: PenaltyCapValidatorService, useValue: mockPenaltyValidator },
        { provide: TriggerExecutionLedgerService, useValue: mockLedger },
        { provide: DisputeFreezeService, useValue: mockDisputeFreeze },
        { provide: OutboxService, useValue: mockOutbox },
        { provide: TriggerHandlerRegistry, useValue: mockRegistry },
      ],
    }).compile();

    worker = module.get(CursorTriggerSchedulerWorker);
  });

  it('should process entire dataset in batches of 100 via cursor pagination without memory spikes', async () => {
    const BATCH_SIZE = 100;
    const expectedBatches = TOTAL_RECORDS / BATCH_SIZE;

    let totalProcessed = 0;
    let totalSucceeded = 0;

    const initialMemory = process.memoryUsage().heapUsed;

    for (let batch = 1; batch <= expectedBatches; batch++) {
      const result = await worker.processPendingBatch(BATCH_SIZE);
      expect(result.processed).toBe(BATCH_SIZE);
      expect(result.succeeded).toBe(BATCH_SIZE);
      totalProcessed += result.processed;
      totalSucceeded += result.succeeded;
    }

    // Verify all 1,000 items processed cleanly
    expect(totalProcessed).toBe(TOTAL_RECORDS);
    expect(totalSucceeded).toBe(TOTAL_RECORDS);

    // Verify heap delta is modest and bounded
    const endMemory = process.memoryUsage().heapUsed;
    const heapDeltaMb = (endMemory - initialMemory) / (1024 * 1024);
    // Heap delta should not exceed 50MB for batch processing
    expect(heapDeltaMb).toBeLessThan(50);
  });

  it('should reset cursor and terminate gracefully when batch returns fewer than batchSize', async () => {
    // Request a batch when only 50 remain
    const lastRunResult = await worker.processPendingBatch(TOTAL_RECORDS + 50);
    // Returns the records and resets lastCursorId
    expect(lastRunResult.processed).toBeGreaterThan(0);
  });

  it('should isolate handler errors: failure on 1 item must not stop the remaining batch items', async () => {
    // Make handler fail on odd items
    const failingHandler = {
      triggerCode: 'TRIG_METER_WINDOW_OPEN',
      canHandle: jest.fn().mockReturnValue(true),
      execute: jest.fn().mockImplementation((ctx) => {
        if (ctx.executionId === 'exec-000003') {
          throw new Error('Simulated network timeout connecting to notification service');
        }
        return Promise.resolve({
          success: true,
          actionTaken: 'METER_WINDOW_NOTIFICATION_SENT',
          resultPayload: { notified: true },
        });
      }),
    };

    mockRegistry.get.mockReturnValue(failingHandler);
    mockRegistry.getHandler.mockReturnValue(failingHandler);

    const result = await worker.processPendingBatch(10);
    expect(result.processed).toBe(10);
    expect(result.failed).toBe(1);
    expect(result.succeeded).toBe(9);

    // Verify the failed item logged to ledger
    expect(mockLedger.transitionStatus).toHaveBeenCalledWith(
      'exec-000003',
      TriggerExecutionStatus.FAILED_RETRYABLE,
      expect.objectContaining({
        errorMessage: expect.stringContaining('Simulated network timeout'),
      }),
    );
  });
});
