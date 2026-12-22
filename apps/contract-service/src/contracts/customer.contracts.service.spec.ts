// @ts-nocheck
import { Test } from '@nestjs/testing';
import { CustomerContractsService } from './customer.contracts.service';
import { PrismaService } from '../prisma/prisma.service';
import { SecureRpcService, OutboxService, ContractEventPatterns, DomainIdempotencyService } from '@app/common';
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
        {
          provide: DomainIdempotencyService,
          useValue: {
            replayExisting: jest.fn().mockResolvedValue(null),
            executeShortAtomicTx: jest.fn(async ({ handler }: any) => handler(prisma)),
          },
        },
      ],
    }).compile();
    service = module.get(CustomerContractsService);
  });

  describe('Option 3: Event-Driven Lifecycle on Customer Approval', () => {
    it('does not emit Outbox event and transitions to PENDING_PAYMENT when services require payment', async () => {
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

    it('emits contract.activated.v1 into Outbox on activateContractAfterPrepayment when required payments complete before deadline', async () => {
      const now = new Date();
      const mockContract = {
        id: 'contract-postpay-1',
        contractNumber: 'HD-POSTPAY-001',
        customerId: 'customer-1',
        providerId: 'provider-1',
        roomId: 'room-101',
        status: 'PENDING_PAYMENT',
        requireSignature: false,
        startDate: new Date(now.getTime() - 60_000),
        signedAt: now,
        revision: 1,
        renewedFromContractId: null,
      };
      prisma.contract.findUnique.mockResolvedValue(mockContract);
      secureRpc.send.mockResolvedValueOnce({
        complete: true,
        completeBeforeDeadline: true,
        invoiceCount: 1,
        expectedCount: 1,
      });

      const result = await service.activateContractAfterPrepayment('contract-postpay-1');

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

  it('schedules TRIG_LATE_CANCELLATION in local TX when customer cancels standalone service late', async () => {
    const startSoon = new Date(Date.now() + 30 * 60 * 1000);
    prisma.contract.findFirst = jest.fn().mockResolvedValue({
      id: 'contract-late-1',
      status: 'WAIT',
      providerId: 'provider-1',
      roomId: null,
      startDate: startSoon,
      isExecutionPaused: false,
      termsParameters: { cancellationFreeHours: 2 },
      revision: 1,
      contractNumber: 'HD-LATE-001',
    });
    prisma.triggerDefinition = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'td-late-1',
        code: 'TRIG_LATE_CANCELLATION',
        versions: [{ id: 'tv-late-1', version: 1, status: 'EFFECTIVE' }],
      }),
    };
    prisma.triggerExecution = { upsert: jest.fn().mockResolvedValue({ id: 'exec-late-1' }) };

    await service.cancelService('customer-1', 'contract-late-1', 'idem-late-1');

    expect(prisma.triggerExecution.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { executionKey: 'TRIG_LATE_CANCELLATION_contract-late-1' },
        create: expect.objectContaining({
          contractId: 'contract-late-1',
          triggerVersionId: 'tv-late-1',
          status: 'SCHEDULED',
        }),
      }),
    );
    expect(outboxService.publishLocal).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        eventType: ContractEventPatterns.CANCELLED,
        aggregateId: 'contract-late-1',
      }),
    );
  });

  it('returns documentRevision from getContractFileHashForSigning so edits sync cleanly with SigningActivationSaga', async () => {
    const { createHash } = require('node:crypto');
    const pdfContent = Buffer.from('%PDF-1.4\ntest-contract\n', 'utf8');
    const expectedHash = createHash('sha256').update(pdfContent).digest('hex');
    const dataUri = `data:application/pdf;base64,${pdfContent.toString('base64')}`;

    prisma.contractFile.findUnique = jest.fn().mockResolvedValue({
      id: 'file-rev-3',
      contractId: 'contract-1',
      revision: 3,
      hashContract: expectedHash,
      pdfUrl: dataUri,
      contract: {
        id: 'contract-1',
        providerId: 'provider-1',
        customerId: 'customer-1',
      },
    });
    secureRpc.send.mockResolvedValue([{ id: 'provider-1', identityId: 'ident-prov-1' }]);

    const res = await service.getContractFileHashForSigning('file-rev-3', 'customer-1');
    expect(res.documentRevision).toBe(3);
    expect(res.hashContract).toBe(expectedHash);
    expect(res.providerIdentityId).toBe('ident-prov-1');
  });

  it('enrichContracts handles ContractFileSignatureProjection rows without createdAt without throwing RangeError', async () => {
    const now = new Date('2026-12-23T05:00:00.000Z');
    (service as any).projectionService = {
      isProjectionReady: jest.fn().mockResolvedValue(true),
      getCatalogPricesFromProjection: jest.fn().mockResolvedValue({
        data: [
          {
            id: 'sp-1',
            serviceId: 'svc-1',
            providerId: 'prov-1',
            serviceName: 'Dọn phòng',
            serviceType: 'NORMAL',
            serviceStatus: 'ACTIVE',
            price: 150000,
            unit: 'Lần',
            effectiveFrom: now,
            effectiveTo: null,
            tiersJson: [],
            billingRuleJson: { billingFrequency: 'ONE_TIME' },
            requirementsJson: [],
            roomTypeId: null,
            contractTemplateId: null,
            requiresPrepayment: true,
            requiresContract: true,
            categoryName: 'Vệ sinh',
            thumbnailUrl: 'https://cdn.example.com/svc.jpg',
          },
        ],
      }),
      getProvidersByIdsFromProjection: jest.fn().mockResolvedValue([
        {
          id: 'prov-1',
          identityId: 'ident-prov-1',
          providerName: 'Provider A',
          status: 'ACTIVE',
          businessType: 'COMPANY',
          providerType: 'SERVICE',
          companyName: 'Provider Co',
          taxCode: '0123456789',
          address: '123 Street',
          phone: '0900000000',
          representativeName: 'Rep A',
          logoUrl: null,
        },
      ]),
      getSignaturesByContractFileIdsFromProjection: jest.fn().mockResolvedValue([
        {
          id: 'sig-proj-1',
          contractFileId: 'file-1',
          contractId: 'contract-1',
          documentRevision: 1,
          hashContract: 'hash-abc',
          signerIdentityId: 'ident-prov-1',
          signerRole: 'PROVIDER',
          keyFingerprint: 'fp-123',
          verificationStatus: 'VERIFIED',
          signedAt: now,
          verifiedAt: now,
          sourceRevision: BigInt(1),
          sourceUpdatedAt: now,
          lastEventId: 'evt-1',
          syncedAt: now,
          isDeleted: false,
        },
      ]),
    };

    secureRpc.send.mockResolvedValueOnce([]);
    prisma.$transaction = jest.fn((arg) =>
      Array.isArray(arg) ? Promise.all(arg) : arg(prisma),
    );
    prisma.contract.count = jest.fn().mockResolvedValue(1);
    prisma.contract.findMany = jest.fn().mockResolvedValue([
      {
        id: 'contract-1',
        contractNumber: 'HD-SIG-001',
        providerId: 'prov-1',
        roomId: null,
        customerId: 'customer-1',
        startDate: now,
        endDate: null,
        status: 'PENDING_SIGNATURE',
        requireSignature: true,
        signedAt: null,
        createdAt: now,
        updatedAt: now,
        services: [
          {
            id: 'cs-1',
            contractId: 'contract-1',
            servicePriceId: 'sp-1',
            quantity: 1,
            createdAt: now,
          },
        ],
        billingPeriods: [],
        files: [
          {
            id: 'file-1',
            contractId: 'contract-1',
            pdfUrl: 'https://cdn.example.com/contract.pdf',
            hashContract: 'hash-abc',
          },
        ],
        terms: [],
        violationCases: [],
        renewalRequests: [],
      },
    ]);

    const result = await service.getUsedServices('customer-1', { page: 1, pageSize: 10 });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].signatures).toEqual([
      expect.objectContaining({
        id: 'sig-proj-1',
        contractFileId: 'file-1',
        gnupgKeyId: 'fp-123',
        signatureHash: 'hash-abc',
        signerRole: 'PROVIDER',
        signedAt: now.toISOString(),
        createdAt: now.toISOString(),
      }),
    ]);
    expect(result.data[0].service?.images?.[0]?.imageUrl).toBe('https://cdn.example.com/svc.jpg');
  });
});