import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { IdentitiesService } from './identities.service';

describe('IdentitiesService — admin user management', () => {
  let service: IdentitiesService;
  let prisma: {
    identity: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      update: jest.Mock;
    };
  };

  beforeEach(() => {
    prisma = {
      identity: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
      },
    };
    service = new IdentitiesService(
      prisma as any,
      { emit: jest.fn() } as any,
      { send: jest.fn().mockResolvedValue({}) } as any,
    );
  });

  describe('adminFindAll — filter assembly', () => {
    it('maps SUSPENDED to DB INACTIVE and applies role/eKYC/search filters', async () => {
      prisma.identity.count.mockResolvedValue(0);
      prisma.identity.findMany.mockResolvedValue([]);

      await service.adminFindAll({
        role: 'CUSTOMER',
        status: 'SUSPENDED',
        isEkycVerified: 'true',
        search: 'test@mail.com',
        page: 2,
        limit: 10,
      });

      const where = prisma.identity.count.mock.calls[0][0].where;
      expect(where.status).toBe('INACTIVE');
      expect(where.role).toEqual({
        name: { in: ['CUSTOMER', 'CUSTOMER'] },
      });
      expect(where.isEkycVerified).toBe(true);
      expect(where.email).toEqual({
        contains: 'test@mail.com',
        mode: 'insensitive',
      });
      // pagination: skip = (2-1)*10
      expect(prisma.identity.findMany.mock.calls[0][0].skip).toBe(10);
      expect(prisma.identity.findMany.mock.calls[0][0].take).toBe(10);
    });

    it('ignores an unrecognized status value instead of mapping it to ACTIVE', async () => {
      prisma.identity.count.mockResolvedValue(0);
      prisma.identity.findMany.mockResolvedValue([]);

      await service.adminFindAll({ status: 'INACTIVE' });

      const where = prisma.identity.count.mock.calls[0][0].where;
      expect(where.status).toBeUndefined();
    });

    it('maps DB INACTIVE rows back to admin SUSPENDED in the response', async () => {
      prisma.identity.count.mockResolvedValue(1);
      prisma.identity.findMany.mockResolvedValue([
        {
          id: 'u1',
          email: 'a@b.c',
          phone: null,
          status: 'INACTIVE',
          isEkycVerified: false,
          createdAt: new Date(),
          role: { name: 'CUSTOMER' },
          verifications: [],
          providers: [],
        },
      ]);

      const res = await service.adminFindAll({});

      expect(res.items[0].status).toBe('SUSPENDED');
      expect(res.totalPages).toBe(1);
    });
  });

  describe('adminUpdateStatus — status round-trip + guards', () => {
    it('maps ACTIVE/SUSPENDED both ways and returns previousStatus', async () => {
      prisma.identity.findUnique.mockResolvedValue({
        id: 'u1',
        status: 'INACTIVE',
        role: { name: 'CUSTOMER' },
      });
      prisma.identity.update.mockResolvedValue({
        id: 'u1',
        email: 'a@b.c',
        status: 'ACTIVE',
        isEkycVerified: true,
      });

      const res = await service.adminUpdateStatus('u1', 'ACTIVE');

      expect(prisma.identity.update).toHaveBeenCalledWith({
        where: { id: 'u1' },
        data: expect.objectContaining({ status: 'ACTIVE' }),
      });
      expect(res.status).toBe('ACTIVE');
      expect(res.previousStatus).toBe('SUSPENDED');
    });

    it('suspends by writing INACTIVE to the DB', async () => {
      prisma.identity.findUnique.mockResolvedValue({
        id: 'u1',
        status: 'ACTIVE',
        role: { name: 'PROVIDER' },
      });
      prisma.identity.update.mockResolvedValue({
        id: 'u1',
        status: 'INACTIVE',
      });

      const res = await service.adminUpdateStatus('u1', 'SUSPENDED');

      expect(prisma.identity.update).toHaveBeenCalledWith({
        where: { id: 'u1' },
        data: expect.objectContaining({ status: 'INACTIVE' }),
      });
      expect(res.status).toBe('SUSPENDED');
      expect(res.previousStatus).toBe('ACTIVE');
    });

    it('rejects a target whose role is ADMIN', async () => {
      prisma.identity.findUnique.mockResolvedValue({
        id: 'u2',
        status: 'ACTIVE',
        role: { name: 'ADMIN' },
      });

      await expect(
        service.adminUpdateStatus('u2', 'SUSPENDED', 'admin-1'),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.identity.update).not.toHaveBeenCalled();
    });

    it('rejects the acting admin locking their own account', async () => {
      prisma.identity.findUnique.mockResolvedValue({
        id: 'admin-1',
        status: 'ACTIVE',
        role: { name: 'ADMIN' },
      });

      await expect(
        service.adminUpdateStatus('admin-1', 'SUSPENDED', 'admin-1'),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.identity.update).not.toHaveBeenCalled();
    });

    it('throws NotFound for a missing identity', async () => {
      prisma.identity.findUnique.mockResolvedValue(null);
      await expect(
        service.adminUpdateStatus('missing', 'SUSPENDED'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('adminFindOne — payload shape', () => {
    it('flattens role to its name and maps status, without leaking the role object', async () => {
      prisma.identity.findUnique.mockResolvedValue({
        id: 'u1',
        email: 'a@b.c',
        status: 'INACTIVE',
        passwordHash: 'secret',
        role: { name: 'CUSTOMER' },
        verifications: [],
        providers: [],
      });

      const res = await service.adminFindOne('u1');

      expect(res.role).toBe('CUSTOMER');
      expect(typeof res.role).toBe('string');
      expect(res.status).toBe('SUSPENDED');
      expect((res as any).passwordHash).toBeUndefined();
    });
  });
});
