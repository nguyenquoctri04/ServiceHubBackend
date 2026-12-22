import { Test, TestingModule } from '@nestjs/testing';
import { DisputeFreezeService } from './dispute-freeze.service';
import { PrismaService } from '../../prisma/prisma.service';
import { OutboxService } from '@app/common/reliability/outbox.service';
import { TriggerExecutionStatus } from '@prisma/client-contract';

describe('DisputeFreezeService', () => {
  let service: DisputeFreezeService;
  let mockPrisma: any;
  let mockOutbox: any;

  beforeEach(async () => {
    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue(true),
    };

    mockPrisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      contract: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      contractFreezeReason: {
        upsert: jest.fn().mockResolvedValue({ id: 'cfr-1' }),
        findMany: jest.fn().mockResolvedValue([{ id: 'cfr-1', reasonId: 'disp-case-99' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn().mockResolvedValue(0),
      },
      triggerExecution: {
        updateMany: jest.fn(),
      },
      $transaction: jest.fn(async (cb) => cb(mockPrisma)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DisputeFreezeService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: OutboxService, useValue: mockOutbox },
      ],
    }).compile();

    service = module.get<DisputeFreezeService>(DisputeFreezeService);
  });

  describe('isContractFrozen', () => {
    it('should return true if contract isExecutionPaused is true', async () => {
      mockPrisma.contract.findUnique.mockResolvedValue({ isExecutionPaused: true });
      const result = await service.isContractFrozen('cont-1');
      expect(result).toBe(true);
      expect(mockPrisma.contract.findUnique).toHaveBeenCalledWith({
        where: { id: 'cont-1' },
        select: { isExecutionPaused: true },
      });
    });

    it('should return false if contract isExecutionPaused is false or null', async () => {
      mockPrisma.contract.findUnique.mockResolvedValue({ isExecutionPaused: false });
      const result = await service.isContractFrozen('cont-2');
      expect(result).toBe(false);
    });
  });

  describe('freezeContractTriggers', () => {
    it('should pause contract and transition SCHEDULED/EVALUATING triggers to PAUSED_DISPUTE', async () => {
      mockPrisma.contract.update.mockResolvedValue({ id: 'cont-123', revision: 2 });
      mockPrisma.triggerExecution.updateMany.mockResolvedValue({ count: 4 });

      const result = await service.freezeContractTriggers(
        'cont-123',
        'Khách khiếu nại chất lượng dịch vụ',
        'disp-case-99',
      );

      expect(result).toEqual({
        contractId: 'cont-123',
        isPaused: true,
        frozenExecutionsCount: 4,
        reason: 'Khách khiếu nại chất lượng dịch vụ',
      });

      expect(mockPrisma.contract.update).toHaveBeenCalledWith({
        where: { id: 'cont-123' },
        data: { isExecutionPaused: true, revision: { increment: 1 } },
        select: { id: true, revision: true },
      });

      expect(mockPrisma.triggerExecution.updateMany).toHaveBeenCalledWith({
        where: {
          contractId: 'cont-123',
          status: {
            in: [TriggerExecutionStatus.SCHEDULED, TriggerExecutionStatus.EVALUATING],
          },
        },
        data: {
          status: TriggerExecutionStatus.PAUSED_DISPUTE,
          resultPayload: expect.objectContaining({
            disputeFreeze: expect.objectContaining({
              reason: 'Khách khiếu nại chất lượng dịch vụ',
              disputeRefId: 'disp-case-99',
            }),
          }),
        },
      });

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          aggregateType: 'Contract',
          aggregateId: 'cont-123',
          eventType: 'contract.triggers_frozen.v1',
          payload: expect.objectContaining({
            contractId: 'cont-123',
            reason: 'Khách khiếu nại chất lượng dịch vụ',
            disputeRefId: 'disp-case-99',
            frozenCount: 4,
          }),
        }),
      );
    });
  });

  describe('unfreezeContractTriggers', () => {
    it('should unfreeze contract and resume PAUSED_DISPUTE triggers back to SCHEDULED', async () => {
      mockPrisma.contract.update.mockResolvedValue({ id: 'cont-123', revision: 3 });
      mockPrisma.triggerExecution.updateMany.mockResolvedValue({ count: 4 });

      const result = await service.unfreezeContractTriggers(
        'cont-123',
        'admin@servicehub.vn',
        'Tranh chấp đã được hòa giải thỏa đáng',
      );

      expect(result).toEqual({
        contractId: 'cont-123',
        isPaused: false,
        resumedExecutionsCount: 4,
        resumedBy: 'admin@servicehub.vn',
      });

      expect(mockPrisma.contract.update).toHaveBeenCalledWith({
        where: { id: 'cont-123' },
        data: { isExecutionPaused: false, revision: { increment: 1 } },
        select: { id: true, revision: true },
      });

      expect(mockPrisma.triggerExecution.updateMany).toHaveBeenCalledWith({
        where: {
          contractId: 'cont-123',
          status: TriggerExecutionStatus.PAUSED_DISPUTE,
        },
        data: {
          status: TriggerExecutionStatus.SCHEDULED,
          nextAttemptAt: expect.any(Date),
          resultPayload: expect.objectContaining({
            disputeResume: expect.objectContaining({
              resumedBy: 'admin@servicehub.vn',
            }),
          }),
        },
      });

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          aggregateType: 'Contract',
          aggregateId: 'cont-123',
          eventType: 'contract.triggers_resumed.v1',
          payload: expect.objectContaining({
            contractId: 'cont-123',
            resumedBy: 'admin@servicehub.vn',
            resumedCount: 4,
          }),
        }),
      );
    });
  });
});
