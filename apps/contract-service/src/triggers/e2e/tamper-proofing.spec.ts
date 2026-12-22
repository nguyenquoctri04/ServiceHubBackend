import { Test, TestingModule } from '@nestjs/testing';
import { IntegrityTamperHandler } from '../handlers/compliance-security/integrity-tamper.handler';
import { DisputeFreezeService } from '../dispute/dispute-freeze.service';
import { PrismaService } from '../../prisma/prisma.service';
import { OutboxService } from '@app/common/reliability/outbox.service';
import { TriggerExecutionStatus } from '@prisma/client-contract';

describe('Phase 7.1: Tamper-Proofing & Integrity Verification Test Suite', () => {
  let handler: IntegrityTamperHandler;
  let disputeFreezeService: DisputeFreezeService;
  let mockPrisma: any;
  let mockOutbox: any;

  const originalHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const tamperedHash = 'f4c1d55309fc2d250bfcf5d9007fc03538bf52f5750ca45db506002c8963c966';

  beforeEach(async () => {
    mockPrisma = {
      $transaction: jest.fn((cb) => cb(mockPrisma)),
      $queryRaw: jest.fn().mockResolvedValue([]),
      contract: {
        findUnique: jest.fn().mockImplementation(({ where }) => {
          return Promise.resolve({
            id: where.id,
            contractNumber: 'HD-2026-TEST-001',
            providerId: 'provider-123',
            customerId: 'customer-456',
            revision: 1,
            isExecutionPaused: false,
          });
        }),
        update: jest.fn().mockResolvedValue({ id: 'c-1', isExecutionPaused: true }),
      },
      contractFreezeReason: {
        upsert: jest.fn().mockResolvedValue({ id: 'cfr-tamper-1' }),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        count: jest.fn().mockResolvedValue(0),
      },
      contractRevision: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'rev-1',
          contractId: 'c-1',
          revisionNumber: 1,
          renderedPdfHash: originalHash,
        }),
      },
      triggerExecution: {
        updateMany: jest.fn().mockResolvedValue({ count: 5 }),
      },
      contractClauseTrigger: {
        updateMany: jest.fn().mockResolvedValue({ count: 3 }),
      },
    };

    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        IntegrityTamperHandler,
        DisputeFreezeService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: OutboxService, useValue: mockOutbox },
      ],
    }).compile();

    handler = module.get(IntegrityTamperHandler);
    disputeFreezeService = module.get(DisputeFreezeService);
  });

  describe('Scenario 1: Clean contract with unaltered PDF hash', () => {
    it('should verify integrity successfully when actual hash matches renderedPdfHash', async () => {
      const result = await handler.execute({
        contract: {
          id: 'c-1',
          contractNumber: 'HD-2026-TEST-001',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        tx: mockPrisma,
        now: new Date('2026-11-14T00:00:00Z'),
        outboxService: mockOutbox,
        executionId: 'exec-1',
        triggerVersion: {} as any,
        inputSnapshot: {
          actualPdfHash: originalHash,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('INTEGRITY_VERIFIED_CLEAN');
      expect(result.resultPayload.matches).toBe(true);
      expect(mockPrisma.contract.update).not.toHaveBeenCalled();
      expect(mockOutbox.publishLocal).not.toHaveBeenCalled();
    });
  });

  describe('Scenario 2: Tampered PDF detection (1-byte modification / Hash mismatch)', () => {
    it('should immediately freeze contract and publish critical security alert', async () => {
      const now = new Date('2026-11-14T03:00:00Z');
      const result = await handler.execute({
        contract: {
          id: 'c-1',
          contractNumber: 'HD-2026-TAMPER-001',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        tx: mockPrisma,
        now,
        outboxService: mockOutbox,
        executionId: 'exec-tamper-99',
        triggerVersion: {} as any,
        inputSnapshot: {
          actualPdfHash: tamperedHash,
        },
      });

      // 1. Verify handler result
      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('INTEGRITY_TAMPER_DETECTED_FROZEN');
      expect(result.resultPayload.matches).toBe(false);
      expect(result.resultPayload.isExecutionPaused).toBe(true);
      expect(result.resultPayload.securityAlertTriggered).toBe(true);

      // 2. Verify contract isExecutionPaused set to true in database
      expect(mockPrisma.contract.update).toHaveBeenCalledWith({
        where: { id: 'c-1' },
        data: {
          isExecutionPaused: true,
          revision: { increment: 1 },
          updatedAt: now,
        },
      });

      // 3. Verify critical event published to Transactional Outbox
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          aggregateType: 'Contract',
          aggregateId: 'c-1',
          eventType: 'security.integrity_tamper_detected.v1',
          payload: expect.objectContaining({
            contractId: 'c-1',
            contractNumber: 'HD-2026-TAMPER-001',
            expectedPdfHash: originalHash,
            actualPdfHash: tamperedHash,
            severity: 'CRITICAL',
            actionEnforced: 'CONTRACT_EXECUTION_PAUSED',
          }),
        }),
      );
    });
  });

  describe('Scenario 3: DisputeFreezeService Integration', () => {
    it('should freeze all active triggers and transition them to PAUSED_DISPUTE on tamper event', async () => {
      const freezeResult = await disputeFreezeService.freezeContractTriggers(
        'c-1',
        'CẢNH BÁO AN NINH: Phát hiện sai lệch mã băm PDF SHA-256',
      );

      expect(freezeResult.contractId).toBe('c-1');
      expect(freezeResult.frozenExecutionsCount).toBe(5);

      // Verify executions updated to PAUSED_DISPUTE
      expect(mockPrisma.triggerExecution.updateMany).toHaveBeenCalledWith({
        where: {
          contractId: 'c-1',
          status: { in: [TriggerExecutionStatus.SCHEDULED, TriggerExecutionStatus.EVALUATING] },
        },
        data: {
          status: TriggerExecutionStatus.PAUSED_DISPUTE,
          resultPayload: expect.objectContaining({
            disputeFreeze: expect.objectContaining({
              reason: expect.stringContaining('CẢNH BÁO AN NINH'),
            }),
          }),
        },
      });
    });

    it('should confirm contract is frozen and prevent trigger evaluations', async () => {
      mockPrisma.contract.findUnique.mockResolvedValueOnce({
        id: 'c-1',
        isExecutionPaused: true,
      });

      const isFrozen = await disputeFreezeService.isContractFrozen('c-1');
      expect(isFrozen).toBe(true);
    });
  });
});
