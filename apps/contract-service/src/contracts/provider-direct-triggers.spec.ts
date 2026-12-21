import { RpcException } from '@nestjs/microservices';
import { ProviderContractsService } from './provider.contracts.service';

describe('ProviderContractsService (Direct Create & Trigger History)', () => {
  const mockPrisma = {
    restriction: { findFirst: jest.fn().mockResolvedValue(null) },
    contract: {
      findFirst: jest.fn(),
      create: jest.fn(),
    },
    contractTemplate: {
      findFirst: jest.fn().mockResolvedValue({ id: 'tpl-1' }),
    },
    triggerExecution: {
      findMany: jest.fn(),
    },
    legalHold: {
      findMany: jest.fn(),
    },
    $transaction: jest.fn(),
  } as any;

  const mockIdentityClient = {} as any;
  const mockCatalogClient = {} as any;
  const mockNotificationClient = {} as any;
  const mockSignatureClient = {} as any;
  const mockSecureRpc = {
    send: jest.fn(),
  } as any;
  const mockConfig = { get: jest.fn() } as any;
  const mockPdfRenderer = {} as any;
  const mockRedis = {} as any;
  const mockOutbox = { publishLocal: jest.fn() } as any;
  const mockRealtime = { emitStatusChanged: jest.fn() } as any;
  const mockPenaltyValidator = {
    validateClauseParameters: jest.fn().mockReturnValue({ isValid: true, errors: [] }),
  } as any;

  let service: ProviderContractsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ProviderContractsService(
      mockPrisma,
      mockIdentityClient,
      mockCatalogClient,
      mockNotificationClient,
      mockSignatureClient,
      mockSecureRpc,
      mockConfig,
      mockPdfRenderer,
      mockRedis,
      mockOutbox,
      mockRealtime,
      mockPenaltyValidator,
    );
  });

  it('persists depositAmount and termsParameters when creating contract directly', async () => {
    mockSecureRpc.send
      .mockResolvedValueOnce({ id: 'cust-1', fullName: 'Test Customer' })
      .mockResolvedValueOnce([
        {
          id: 'price-1',
          service: {
            name: 'Room Rent',
            billingRule: { billingFrequency: 'RECURRING' },
            requirements: [],
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'price-1',
          service: {
            name: 'Room Rent',
            billingRule: { billingFrequency: 'RECURRING' },
            requirements: [],
          },
        },
      ]);

    mockPrisma.$transaction.mockImplementation(async (cb: any) =>
      cb({
        contract: {
          create: mockPrisma.contract.create.mockResolvedValue({
            id: 'ctr-1',
            contractNumber: 'HD-123456-7890',
            depositAmount: 3000000,
          }),
        },
      }),
    );

    const res = await service.createContract('prov-1', {
      customerId: 'cust-1',
      templateId: 'tpl-1',
      depositAmount: 3000000,
      requireSignature: true,
      termsParameters: { meterBillingDay: 20, paymentDueDays: 5 },
      services: [{ servicePriceId: 'price-1', quantity: 1 }],
    });

    expect(mockPenaltyValidator.validateClauseParameters).toHaveBeenCalled();
    expect(mockPrisma.contract.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          depositAmount: 3000000,
          termsParameters: { meterBillingDay: 20, paymentDueDays: 5 },
        }),
      }),
    );
    expect(res.id).toBe('ctr-1');
  });

  it('returns real TriggerExecution history and LegalHold rows for owned contract', async () => {
    mockPrisma.contract.findFirst.mockResolvedValueOnce({
      id: 'ctr-1',
      contractNumber: 'HD-001',
      status: 'ACTIVE',
      revision: 2,
      isExecutionPaused: true,
    });
    mockPrisma.triggerExecution.findMany.mockResolvedValueOnce([
      {
        id: 'exec-1',
        executionKey: 'TRIG_PAYMENT_SUCCESS_ctr-1',
        status: 'SUCCEEDED',
        attemptCount: 1,
        nextAttemptAt: null,
        executedAt: new Date('2026-12-01T10:00:00Z'),
        createdAt: new Date('2026-12-01T09:59:00Z'),
        resultPayload: { paid: true },
        triggerVersion: {
          version: 1,
          triggerDefinition: {
            code: 'TRIG_PAYMENT_SUCCESS',
            name: 'Kích hoạt sau thanh toán',
            triggerClass: 'BILLING',
            defaultAction: 'ACTIVATE_CONTRACT',
            riskLevel: 'LOW',
          },
        },
        contractRevision: { revisionNumber: 2 },
      },
    ]);
    mockPrisma.legalHold.findMany.mockResolvedValueOnce([
      {
        id: 'hold-1',
        violationCaseId: 'vio-1',
        reason: 'Tranh chấp tiền cọc',
        issuedBy: 'admin-1',
        status: 'ACTIVE',
        createdAt: new Date('2026-12-01T11:00:00Z'),
        releasedAt: null,
      },
    ]);

    const res = await service.findContractTriggers('prov-1', 'ctr-1');

    expect(res.isExecutionPaused).toBe(true);
    expect(res.legalHolds).toHaveLength(1);
    expect(res.executions[0]).toMatchObject({
      id: 'exec-1',
      triggerCode: 'TRIG_PAYMENT_SUCCESS',
      status: 'SUCCEEDED',
      revisionNumber: 2,
    });
  });

  it('throws 404 RpcException when contract does not belong to provider', async () => {
    mockPrisma.contract.findFirst.mockResolvedValueOnce(null);
    await expect(service.findContractTriggers('prov-1', 'missing')).rejects.toThrow(RpcException);
  });
});
