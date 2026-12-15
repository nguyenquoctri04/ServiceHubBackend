import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { RedisService } from '@app/common';
import { CustomerIdentitiesService } from './customer.identities.service';
import { PrismaService } from '../prisma/prisma.service';

describe('CustomerIdentitiesService — PROVIDER as CUSTOMER access', () => {
  const prisma = {
    identity: { findUnique: jest.fn(), update: jest.fn() },
    bank: { findUnique: jest.fn(), findFirst: jest.fn() },
  } as unknown as jest.Mocked<PrismaService>;
  const configService = { get: jest.fn() } as unknown as ConfigService;
  const redisService = { get: jest.fn(), set: jest.fn(), del: jest.fn() } as unknown as RedisService;

  let service: CustomerIdentitiesService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new CustomerIdentitiesService(prisma, configService, redisService);
  });

  it('allows an ACTIVE PROVIDER identity to fetch customer refund account', async () => {
    (prisma.identity.findUnique as jest.Mock).mockResolvedValue({
      id: 'ident-prov-1',
      status: 'ACTIVE',
      bin: '970436',
      nameBank: 'Vietcombank',
      numberCard: '0123456789',
      role: { name: 'PROVIDER' },
    });

    await expect(service.getCustomerRefundPayoutProfile('ident-prov-1')).resolves.toEqual({
      customerId: 'ident-prov-1',
      bin: '970436',
      accountNumber: '0123456789',
      bankName: 'Vietcombank',
    });
  });

  it('rejects an ADMIN or INACTIVE identity on customer refund account lookup', async () => {
    (prisma.identity.findUnique as jest.Mock).mockResolvedValue({
      id: 'ident-admin',
      status: 'ACTIVE',
      role: { name: 'ADMIN' },
    });
    await expect(service.getCustomerRefundPayoutProfile('ident-admin')).rejects.toBeInstanceOf(RpcException);

    (prisma.identity.findUnique as jest.Mock).mockResolvedValue({
      id: 'ident-inactive',
      status: 'INACTIVE',
      role: { name: 'PROVIDER' },
    });
    await expect(service.getCustomerRefundPayoutProfile('ident-inactive')).rejects.toBeInstanceOf(RpcException);
  });
});
