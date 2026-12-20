import { ReliabilityRetentionService } from './retention.service';

describe('ReliabilityRetentionService', () => {
  let service: ReliabilityRetentionService;

  beforeEach(() => {
    service = new ReliabilityRetentionService();
  });

  it('purges only PUBLISHED/EXPIRED outbox messages (using publishedAt/occurredAt) and PROCESSED inbox messages (using composite PK)', async () => {
    const prisma = {
      outboxMessage: {
        findMany: jest.fn().mockResolvedValue([{ id: 'out-1' }, { id: 'out-2' }]),
        deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      inboxMessage: {
        findMany: jest.fn().mockResolvedValue([{ consumerName: 'c-1', eventId: 'evt-1' }]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    const result = await service.purgeOldRecords(prisma, { olderThanDays: 7, batchSize: 500 });

    expect(prisma.outboxMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: { in: ['PUBLISHED', 'EXPIRED'] },
        OR: expect.any(Array),
      }),
      select: { id: true },
      take: 500,
    }));
    expect(prisma.outboxMessage.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['out-1', 'out-2'] },
        status: { in: ['PUBLISHED', 'EXPIRED'] },
      },
    });

    expect(prisma.inboxMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: 'PROCESSED',
        OR: expect.any(Array),
      }),
      take: 500,
    }));
    expect(prisma.inboxMessage.deleteMany).toHaveBeenCalledWith({
      where: {
        status: 'PROCESSED',
        OR: [{ consumerName: 'c-1', eventId: 'evt-1' }],
      },
    });

    expect(result).toEqual({ purgedOutbox: 2, purgedInbox: 1 });
  });

  it('supports $executeRaw fast-path on real PostgreSQL prisma client without querying createdAt or id', async () => {
    const prisma = {
      outboxMessage: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
      },
      inboxMessage: {},
      $executeRaw: jest.fn().mockResolvedValue(3),
    };

    const result = await service.purgeOldRecords(prisma, { olderThanDays: 7, batchSize: 200 });

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ purgedOutbox: 0, purgedInbox: 3 });
  });

  it('handles empty results gracefully without calling deleteMany', async () => {
    const prisma = {
      outboxMessage: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
      },
      inboxMessage: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
      },
    };

    const result = await service.purgeOldRecords(prisma);

    expect(prisma.outboxMessage.deleteMany).not.toHaveBeenCalled();
    expect(prisma.inboxMessage.deleteMany).not.toHaveBeenCalled();
    expect(result).toEqual({ purgedOutbox: 0, purgedInbox: 0 });
  });

  it('protects IdempotencyRecord linked to non-terminal RequestJob via NOT EXISTS guard (D-14)', async () => {
    const prisma = {
      idempotencyRecord: { deleteMany: jest.fn() },
      requestJob: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $executeRaw: jest.fn().mockResolvedValue(1),
    };

    await service.purgeOldRecords(prisma, { batchSize: 100 });

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const sqlCall = (prisma.$executeRaw as jest.Mock).mock.calls[0][0].join(' ');
    expect(sqlCall).toContain("AND j.status IN ('ACCEPTED', 'PROCESSING', 'UNKNOWN')");
    expect(prisma.idempotencyRecord.deleteMany).not.toHaveBeenCalled();
  });
});

