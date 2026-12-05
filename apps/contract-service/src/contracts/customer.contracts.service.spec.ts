// @ts-nocheck
import { Test } from '@nestjs/testing';
import { CustomerContractsService } from './customer.contracts.service';
import { PrismaService } from '../prisma/prisma.service';
import { SecureRpcService, OutboxService, ContractEventPatterns } from '@app/common';
import { ContractRealtimeService } from './contract-realtime.service';

describe('CustomerContractsService', () => {
  let service: CustomerContractsService;
  let secureRpc: { send: jest.Mock };
  let prisma: any;
  let outboxService: { publishLocal: jest.Mock };

  beforeEach(async () => {
    prisma = {
      $transaction: jest.fn((callback) => callback(prisma)),
      contract: {
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      contractFile: {
        findFirst: jest.fn(),
      },
    };
    outboxService = { publishLocal: jest.fn().mockResolvedValue(true) };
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
        { provide: ContractRealtimeService, useValue: { emitStatusChanged: jest.fn() } },
        { provide: OutboxService, useValue: outboxService },
      ],
    }).compile();
    service = module.get(CustomerContractsService);
  });

  describe('Option 3: Event-Driven Lifecycle on Customer Approval', () => {
    it('does not emit Outbox event and transitions to PENDING_PAYMENT when prepayment is required', async () => {
      const mockContract = {
        id: 'contract-prepay-1',
        contractNumber: 'HD-PREPAY-001',
        customerId: 'customer-1',
        providerId: 'provider-1',
        status: 'PENDING_SIGNATURE',
        requireSignature: false,
        services: [{ servicePriceId: 'sp-1', quantity: 2 }],
      };
      prisma.contract.findUnique.mockResolvedValue(mockContract);
      // Mock catalog responses for getServiceBillingFrequency and priceDetail, and billing response
      secureRpc.send
        .mockResolvedValueOnce([{ service: { billingRule: { billingFrequency: 'ONE_TIME' } } }])
        .mockResolvedValueOnce([{ unit: 'tháng', price: 100000 }])
        .mockResolvedValueOnce({ id: 'inv-1', status: 'UNPAID' });

      const result = await (service as any).transitionAfterCustomerApproval('contract-prepay-1');

      expect(result.status).toBe('PENDING_PAYMENT');
      expect(outboxService.publishLocal).not.toHaveBeenCalled();
    });

    it('emits contract.activated.v1 into Outbox when no prepayment is required and transitions to ACTIVE', async () => {
      const mockContract = {
        id: 'contract-postpay-1',
        contractNumber: 'HD-POSTPAY-001',
        customerId: 'customer-1',
        providerId: 'provider-1',
        roomId: 'room-101',
        status: 'PENDING_SIGNATURE',
        requireSignature: false,
        services: [{ servicePriceId: 'sp-2', quantity: 1 }],
      };
      prisma.contract.findUnique.mockResolvedValue(mockContract);
      // Mock catalog responses: postpay (MONTHLY)
      secureRpc.send
        .mockResolvedValueOnce([{ service: { billingRule: { billingFrequency: 'MONTHLY' } } }])
        .mockResolvedValueOnce([{ unit: 'tháng', price: 50000 }]);

      const result = await (service as any).transitionAfterCustomerApproval('contract-postpay-1');

      expect(result.status).toBe('ACTIVE');
      expect(outboxService.publishLocal).toHaveBeenCalledTimes(1);
      expect(outboxService.publishLocal).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({
          eventType: ContractEventPatterns.ACTIVATED,
          payload: expect.objectContaining({
            contractId: 'contract-postpay-1',
            contractNumber: 'HD-POSTPAY-001',
            status: 'ACTIVE',
            roomId: 'room-101',
          }),
        }),
      );
    });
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
});