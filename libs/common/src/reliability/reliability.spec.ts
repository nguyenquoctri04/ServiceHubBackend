import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { OutboxService } from './outbox.service';
import { InboxService } from './inbox.service';
import { OutboxPollerService } from './outbox-poller.service';
import { SERVICE_IDENTITY } from '../security/secure-rpc.service';
import { ClientProxy } from '@nestjs/microservices';
import { of } from 'rxjs';

describe('Saga & Transactional Outbox Reliability Infrastructure', () => {
  let outboxService: OutboxService;
  let inboxService: InboxService;
  let pollerService: OutboxPollerService;
  let mockBrokerClient: any;

  const mockConfigService = {
    get: jest.fn((key: string) => {
      if (key === 'OUTBOX_HMAC_SECRET' || key === 'HMAC_SECRET') {
        return 'test-secret-key-12345';
      }
      return null;
    }),
  };

  beforeEach(async () => {
    mockBrokerClient = {
      emit: jest.fn().mockReturnValue(of(true)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OutboxService,
        InboxService,
        OutboxPollerService,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: SERVICE_IDENTITY, useValue: { name: 'contract-service', secret: 'test-secret-key-12345' } },
      ],
    }).compile();

    outboxService = module.get<OutboxService>(OutboxService);
    inboxService = module.get<InboxService>(InboxService);
    pollerService = module.get<OutboxPollerService>(OutboxPollerService);
  });

  describe('1. OutboxService (Digital Signature & Tamper Detection)', () => {
    it('phải tạo chữ ký số HMAC-SHA256 nhất quán cho cùng một payload và metadata', () => {
      const now = new Date('2026-10-29T00:00:00.000Z');
      const sig1 = outboxService.computeSignature('contract.activated.v1', 'agg-1', 1, 'hash123', now);
      const sig2 = outboxService.computeSignature('contract.activated.v1', 'agg-1', 1, 'hash123', now);
      expect(sig1).toBeDefined();
      expect(sig1).toEqual(sig2);
    });

    it('phải phát hiện chữ ký hợp lệ khi bản ghi không bị thay đổi', () => {
      const now = new Date();
      const payload = { amount: 1500000, contractId: 'ctr-1' };
      const payloadHash = require('crypto').createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const signature = outboxService.computeSignature('billing.invoice_paid.v1', 'inv-1', 1, payloadHash, now);

      const validRow: any = {
        eventType: 'billing.invoice_paid.v1',
        aggregateId: 'inv-1',
        aggregateRevision: 1,
        payload,
        rowSignature: signature,
        occurredAt: now,
      };

      expect(outboxService.verifySignature(validRow)).toBe(true);
    });

    it('phải phát hiện bản ghi bị can thiệp trái phép (Insider Threat / Tampering) khi payload bị sửa lén trong DB', () => {
      const now = new Date();
      const originalPayload = { amount: 1500000, contractId: 'ctr-1' };
      const payloadHash = require('crypto').createHash('sha256').update(JSON.stringify(originalPayload)).digest('hex');
      const signature = outboxService.computeSignature('billing.invoice_paid.v1', 'inv-1', 1, payloadHash, now);

      // Kẻ tấn công sửa amount từ 1.500.000 thành 500.000 trong DB
      const tamperedRow: any = {
        eventType: 'billing.invoice_paid.v1',
        aggregateId: 'inv-1',
        aggregateRevision: 1,
        payload: { amount: 500000, contractId: 'ctr-1' },
        rowSignature: signature,
        occurredAt: now,
      };

      expect(outboxService.verifySignature(tamperedRow)).toBe(false);
    });

    it('publishLocal phải lưu bản ghi với trạng thái PENDING và tự sinh orderingKey từ aggregateId nếu thiếu', async () => {
      const mockTx = {
        outboxMessage: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'out-1', ...data })),
        },
      };

      const result = await outboxService.publishLocal(mockTx, {
        eventType: 'contract.sent_for_signing.v1',
        aggregateType: 'Contract',
        aggregateId: 'ctr-100',
        aggregateRevision: 1,
        payload: { title: 'Hợp đồng thuê phòng' },
      });

      expect(mockTx.outboxMessage.create).toHaveBeenCalled();
      const createCall = mockTx.outboxMessage.create.mock.calls[0][0].data;
      expect(createCall.status).toBe('PENDING');
      expect(createCall.orderingKey).toBe('ctr-100');
      expect(createCall.rowSignature).toBeDefined();
    });
  });

  describe('2. InboxService (Deduplication & Idempotency)', () => {
    it('lần đầu nhận event phải claim thành công (trả về true)', async () => {
      const mockPrisma = {
        inboxMessage: {
          create: jest.fn().mockResolvedValue({ id: 'inbox-1' }),
        },
      };

      const result = await inboxService.claim(mockPrisma, {
        consumerName: 'contract-invoice-paid-consumer',
        eventId: 'evt-unique-1',
        eventType: 'billing.invoice_paid.v1',
        producer: 'billing-service',
      });

      expect(result).toBe(true);
      expect(mockPrisma.inboxMessage.create).toHaveBeenCalled();
    });

    it('khi broker gửi trùng lặp cùng một eventId, phải chặn lại (trả về false do vi phạm P2002)', async () => {
      const mockPrisma = {
        inboxMessage: {
          create: jest.fn().mockRejectedValue({ code: 'P2002', message: 'Unique constraint failed' }),
        },
      };

      const result = await inboxService.claim(mockPrisma, {
        consumerName: 'contract-invoice-paid-consumer',
        eventId: 'evt-duplicate-1',
        eventType: 'billing.invoice_paid.v1',
        producer: 'billing-service',
      });

      expect(result).toBe(false);
    });

    it('markProcessed phải cập nhật trạng thái PROCESSED', async () => {
      const mockPrisma = {
        inboxMessage: {
          update: jest.fn().mockResolvedValue({ status: 'PROCESSED' }),
        },
      };

      await inboxService.markProcessed(mockPrisma, 'consumer-1', 'evt-1');
      expect(mockPrisma.inboxMessage.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'PROCESSED' }),
        })
      );
    });

    it('markFailed phải cập nhật trạng thái FAILED', async () => {
      const mockPrisma = {
        inboxMessage: {
          update: jest.fn().mockResolvedValue({ status: 'FAILED' }),
        },
      };

      await inboxService.markFailed(mockPrisma, 'consumer-1', 'evt-1');
      expect(mockPrisma.inboxMessage.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'FAILED' }),
        })
      );
    });
  });

  describe('3. OutboxPollerService (Worker Polling & Backoff)', () => {
    it('khi bản ghi hợp lệ, phải phát tán qua ClientProxy và đánh dấu PUBLISHED', async () => {
      const now = new Date();
      const payload = { test: true };
      const payloadHash = require('crypto').createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const signature = outboxService.computeSignature('test.event.v1', 'agg-1', 1, payloadHash, now);

      const pendingRow = {
        id: 'out-valid-1',
        messageKind: 'EVENT',
        messageType: 'test.event.v1',
        source: 'billing-service',
        subject: 'agg-1',
        orderingKey: 'agg-1',
        aggregateType: 'Invoice',
        aggregateId: 'agg-1',
        aggregateRevision: 1,
        payload,
        rowSignature: signature,
        occurredAt: now,
        publishAttemptCount: 0,
      };

      const mockPrisma = {
        $transaction: jest.fn((cb) => cb(mockPrisma)),
        $queryRaw: jest.fn().mockResolvedValue([pendingRow]),
        outboxMessage: {
          update: jest.fn().mockResolvedValue({}),
        },
      };

      await pollerService.processPendingMessages(mockPrisma, mockBrokerClient as ClientProxy);

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);

      expect(mockBrokerClient.emit).toHaveBeenCalledWith(
        'test.event.v1',
        expect.objectContaining({
          id: 'out-valid-1',
          eventType: 'test.event.v1',
          aggregateId: 'agg-1',
        })
      );

      expect(mockPrisma.outboxMessage.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'out-valid-1' },
          data: expect.objectContaining({ status: 'PUBLISHED' }),
        })
      );
    });

    it('khi bản ghi có chữ ký sai (bị can thiệp), KHÔNG được phát tán và phải gán nhãn QUARANTINED (TAMPERED)', async () => {
      const tamperedRow = {
        id: 'out-tampered-1',
        messageKind: 'EVENT',
        messageType: 'test.event.v1',
        source: 'billing-service',
        subject: 'agg-1',
        orderingKey: 'agg-1',
        aggregateType: 'Invoice',
        aggregateId: 'agg-1',
        aggregateRevision: 1,
        payload: { fakeMoney: 999999999 },
        rowSignature: 'invalid-fake-signature',
        occurredAt: new Date(),
        publishAttemptCount: 0,
      };

      const mockPrisma = {
        $queryRaw: jest.fn().mockResolvedValue([tamperedRow]),
        outboxMessage: {
          update: jest.fn().mockResolvedValue({}),
        },
      };

      await pollerService.processPendingMessages(mockPrisma, mockBrokerClient as ClientProxy);

      // Tuyệt đối không được emit ra broker
      expect(mockBrokerClient.emit).not.toHaveBeenCalled();

      // Đánh dấu QUARANTINED với quarantineReason = 'TAMPERED'
      expect(mockPrisma.outboxMessage.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'out-tampered-1' },
          data: expect.objectContaining({ status: 'QUARANTINED', quarantineReason: 'TAMPERED' }),
        })
      );
    });

    it('khi clientProxy.emit trả về Promise rejected, phải bắt lỗi, tăng publishAttemptCount và chuyển RETRY_WAIT', async () => {
      const now = new Date();
      const payload = { test: 'async-fail' };
      const payloadHash = require('crypto').createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const signature = outboxService.computeSignature('test.event.v1', 'agg-2', 1, payloadHash, now);

      const pendingRow = {
        id: 'out-fail-1',
        messageKind: 'EVENT',
        messageType: 'test.event.v1',
        source: 'billing-service',
        subject: 'agg-2',
        orderingKey: 'agg-2',
        aggregateType: 'Invoice',
        aggregateId: 'agg-2',
        aggregateRevision: 1,
        payload,
        rowSignature: signature,
        occurredAt: now,
        publishAttemptCount: 0,
      };

      const asyncFailingBroker = {
        emit: jest.fn().mockRejectedValue(new Error('Broker channel closed')),
      };

      const mockPrisma: any = {
        $transaction: jest.fn((cb) => cb(mockPrisma)),
        $queryRaw: jest.fn().mockResolvedValue([pendingRow]),
        outboxMessage: {
          update: jest.fn().mockResolvedValue({}),
        },
      };

      const processed = await pollerService.processPendingMessages(mockPrisma, asyncFailingBroker as any);

      expect(processed).toBe(0);
      expect(mockPrisma.outboxMessage.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'out-fail-1' },
          data: expect.objectContaining({
            status: 'RETRY_WAIT',
            publishAttemptCount: 1,
            lastErrorMessage: 'Broker channel closed',
          }),
        }),
      );
    });

    it('bỏ qua mở $transaction khi outbox rỗng (idle poll) và dùng timeout mở rộng khi có bản ghi', async () => {
      const idlePrisma: any = {
        $executeRaw: jest.fn(),
        $transaction: jest.fn(),
        outboxMessage: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
      };

      const idleCount = await pollerService.processPendingMessages(idlePrisma, mockBrokerClient as ClientProxy);
      expect(idleCount).toBe(0);
      expect(idlePrisma.outboxMessage.findFirst).toHaveBeenCalledTimes(2);
      expect(idlePrisma.$transaction).not.toHaveBeenCalled();

      const activePrisma: any = {
        $executeRaw: jest.fn(),
        $transaction: jest.fn(async () => []),
        outboxMessage: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ id: 'out-pending-1' }),
        },
      };

      await pollerService.processPendingMessages(activePrisma, mockBrokerClient as ClientProxy);
      expect(activePrisma.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ maxWait: 10_000, timeout: 15_000 }),
      );
    });
  });
});
