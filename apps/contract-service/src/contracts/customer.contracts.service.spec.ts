// @ts-nocheck
import { Test } from '@nestjs/testing';
import { CustomerContractsService } from './customer.contracts.service';
import { PrismaService } from '../prisma/prisma.service';
import { SecureRpcService } from '@app/common';

describe('CustomerContractsService', () => {
  let service: CustomerContractsService;
  let secureRpc: { send: jest.Mock };
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      $transaction: jest.fn((callback) => callback(prisma)),
      contract: { create: jest.fn().mockResolvedValue({ id: 'contract-1', contractNumber: 'CTR-TEST', status: 'DRAFT' }) },
      contractService: { create: jest.fn().mockResolvedValue({ id: 'contract-service-1' }) },
      restriction: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    secureRpc = { send: jest.fn() };
    const module = await Test.createTestingModule({
      providers: [
        CustomerContractsService,
        { provide: PrismaService, useValue: prisma },
        { provide: SecureRpcService, useValue: secureRpc },
        { provide: 'IDENTITY_SERVICE', useValue: {} },
        { provide: 'CATALOG_SERVICE', useValue: {} },
        { provide: 'NOTIFICATION_SERVICE', useValue: {} },
        { provide: 'SIGNATURE_SERVICE', useValue: {} },
        { provide: 'BILLING_SERVICE', useValue: {} },
      ],
    }).compile();
    service = module.get(CustomerContractsService);
  });

  it('rejects a booking when the customer has not completed eKYC', async () => {
    secureRpc.send.mockResolvedValueOnce({ identity: { isEkycVerified: false } });

    await expect(service.createServiceBooking({
      customerId: 'customer-1',
      providerId: 'provider-1',
      servicePriceId: 'price-1',
      quantity: 1,
    })).rejects.toThrow();

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('creates a draft contract with a CTR number when all checks pass', async () => {
    secureRpc.send
      .mockResolvedValueOnce({ identity: { isEkycVerified: true } })
      .mockResolvedValueOnce({ providerId: 'provider-1', serviceId: 'service-1', serviceName: 'Dọn phòng' })
      .mockResolvedValueOnce([{ identityId: 'identity-1' }]);

    await expect(service.createServiceBooking({
      customerId: 'customer-1',
      providerId: 'provider-1',
      servicePriceId: 'price-1',
      quantity: 2,
      requireSignature: true,
    })).resolves.toBe(true);

    expect(prisma.contract.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        customerId: 'customer-1',
        providerId: 'provider-1',
        status: 'DRAFT',
        requireSignature: true,
      }),
    }));
    expect(prisma.contractService.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ servicePriceId: 'price-1', quantity: 2 }),
    }));
  });
});
