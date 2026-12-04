import { BadRequestException, NotFoundException } from '@nestjs/common';
import { TriggerExecutionStatus, Prisma } from '@prisma/client-contract';
import { TriggerExecutionLedgerService } from './trigger-execution-ledger.service';

describe('TriggerExecutionLedgerService', () => {
  let ledgerService: TriggerExecutionLedgerService;
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      contract: {
        findUnique: jest.fn(),
      },
      triggerExecution: {
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };
    ledgerService = new TriggerExecutionLedgerService(mockPrisma);
  });

  describe('buildExecutionKey', () => {
    it('should format unique execution key consistently', () => {
      const key = ledgerService.buildExecutionKey(
        'TRIG_PAYMENT_REMIND',
        'cont-uuid-1',
        '2026-11',
      );
      expect(key).toBe('TRIG_PAYMENT_REMIND_cont-uuid-1_2026-11');
    });
  });

  describe('recordOrGetExecution', () => {
    it('should create new execution record when contract is active', async () => {
      mockPrisma.contract.findUnique.mockResolvedValue({ id: 'cont-1', isExecutionPaused: false });
      mockPrisma.triggerExecution.create.mockResolvedValue({
        id: 'exec-1',
        executionKey: 'TRIG_PAYMENT_DUE_cont-1_2026-11',
        status: TriggerExecutionStatus.SCHEDULED,
      });

      const result = await ledgerService.recordOrGetExecution({
        triggerVersionId: 'ver-1',
        triggerCode: 'TRIG_PAYMENT_DUE',
        contractId: 'cont-1',
        occurrenceKey: '2026-11',
        idempotencyKey: 'idemp-1',
      });

      expect(result.isNew).toBe(true);
      expect(result.execution.status).toBe(TriggerExecutionStatus.SCHEDULED);
      expect(mockPrisma.triggerExecution.create).toHaveBeenCalled();
    });

    it('should set initial status to PAUSED_DISPUTE if contract has isExecutionPaused == true', async () => {
      mockPrisma.contract.findUnique.mockResolvedValue({ id: 'cont-paused', isExecutionPaused: true });
      mockPrisma.triggerExecution.create.mockImplementation(({ data }: any) => ({
        id: 'exec-paused',
        ...data,
      }));

      const result = await ledgerService.recordOrGetExecution({
        triggerVersionId: 'ver-1',
        triggerCode: 'TRIG_SILENT_ACCEPTANCE',
        contractId: 'cont-paused',
        occurrenceKey: 'milestone-1',
        idempotencyKey: 'idemp-2',
      });

      expect(result.isNew).toBe(true);
      expect(result.execution.status).toBe(TriggerExecutionStatus.PAUSED_DISPUTE);
    });

    it('should handle P2002 conflict and return existing record without error (Idempotency)', async () => {
      mockPrisma.contract.findUnique.mockResolvedValue({ id: 'cont-1', isExecutionPaused: false });

      const p2002Error = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed',
        { code: 'P2002', clientVersion: '5.22.0' },
      );
      mockPrisma.triggerExecution.create.mockRejectedValue(p2002Error);
      mockPrisma.triggerExecution.findUnique.mockResolvedValue({
        id: 'existing-exec-1',
        executionKey: 'TRIG_PAYMENT_DUE_cont-1_2026-11',
        status: TriggerExecutionStatus.SUCCEEDED,
      });

      const result = await ledgerService.recordOrGetExecution({
        triggerVersionId: 'ver-1',
        triggerCode: 'TRIG_PAYMENT_DUE',
        contractId: 'cont-1',
        occurrenceKey: '2026-11',
        idempotencyKey: 'idemp-1',
      });

      expect(result.isNew).toBe(false);
      expect(result.execution.id).toBe('existing-exec-1');
      expect(result.execution.status).toBe(TriggerExecutionStatus.SUCCEEDED);
    });

    it('should throw NotFoundException if contract does not exist', async () => {
      mockPrisma.contract.findUnique.mockResolvedValue(null);

      await expect(
        ledgerService.recordOrGetExecution({
          triggerVersionId: 'ver-1',
          triggerCode: 'TRIG_PAYMENT_DUE',
          contractId: 'cont-non-existent',
          occurrenceKey: '2026-11',
          idempotencyKey: 'idemp-1',
        }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('transitionStatus', () => {
    it('should allow valid transition SCHEDULED -> EVALUATING -> SUCCEEDED with executedAt timestamp', async () => {
      mockPrisma.triggerExecution.findUnique.mockResolvedValue({
        id: 'exec-1',
        status: TriggerExecutionStatus.SCHEDULED,
      });
      mockPrisma.triggerExecution.update.mockImplementation(({ data }: any) => ({
        id: 'exec-1',
        ...data,
      }));

      const evaluating = await ledgerService.transitionStatus('exec-1', TriggerExecutionStatus.EVALUATING);
      expect(evaluating.status).toBe(TriggerExecutionStatus.EVALUATING);

      mockPrisma.triggerExecution.findUnique.mockResolvedValue({
        id: 'exec-1',
        status: TriggerExecutionStatus.EVALUATING,
      });

      const succeeded = await ledgerService.transitionStatus('exec-1', TriggerExecutionStatus.SUCCEEDED, {
        resultPayload: { notified: true },
      });
      expect(succeeded.status).toBe(TriggerExecutionStatus.SUCCEEDED);
      expect(succeeded.executedAt).toBeInstanceOf(Date);
    });

    it('should reject invalid transition from terminal state SUCCEEDED', async () => {
      mockPrisma.triggerExecution.findUnique.mockResolvedValue({
        id: 'exec-1',
        status: TriggerExecutionStatus.SUCCEEDED,
      });

      await expect(
        ledgerService.transitionStatus('exec-1', TriggerExecutionStatus.SCHEDULED),
      ).rejects.toThrow(BadRequestException);
    });

    it('should calculate exponential backoff on FAILED_RETRYABLE', async () => {
      mockPrisma.triggerExecution.findUnique.mockResolvedValue({
        id: 'exec-1',
        status: TriggerExecutionStatus.EVALUATING,
        attemptCount: 0,
      });
      mockPrisma.triggerExecution.update.mockImplementation(({ data }: any) => ({
        id: 'exec-1',
        ...data,
      }));

      const retry1 = await ledgerService.transitionStatus('exec-1', TriggerExecutionStatus.FAILED_RETRYABLE);
      expect(retry1.attemptCount).toBe(1);
      expect(retry1.nextAttemptAt).toBeInstanceOf(Date);
    });

    it('should escalate to FAILED_FINAL when maxAttempts is reached', async () => {
      mockPrisma.triggerExecution.findUnique.mockResolvedValue({
        id: 'exec-1',
        status: TriggerExecutionStatus.EVALUATING,
        attemptCount: 2,
      });
      mockPrisma.triggerExecution.update.mockImplementation(({ data }: any) => ({
        id: 'exec-1',
        ...data,
      }));

      const finalFail = await ledgerService.transitionStatus('exec-1', TriggerExecutionStatus.FAILED_RETRYABLE, {
        maxAttempts: 3,
      });
      expect(finalFail.status).toBe(TriggerExecutionStatus.FAILED_FINAL);
      expect(finalFail.attemptCount).toBe(3);
    });
  });
});

