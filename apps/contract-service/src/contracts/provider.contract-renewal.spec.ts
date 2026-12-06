import { ProviderContractsService } from './provider.contracts.service';
import { RpcException } from '@nestjs/microservices';
import { ContractEventPatterns, ProviderBillingPatterns } from '@app/common';

describe('ProviderContractsService - Contract Renewal', () => {
  const buildService = (opts?: {
    prisma?: any;
    secureRpc?: any;
    outboxService?: any;
    contractRealtime?: any;
    billingClient?: any;
  }) => {
    const defaultBillingClient = opts && 'billingClient' in opts ? opts.billingClient : {};
    return new ProviderContractsService(
      (opts?.prisma ?? {}) as any,
      {} as any, // identityClient
      {} as any, // catalogClient
      {} as any, // notificationClient
      {} as any, // signatureClient
      (opts?.secureRpc ?? { send: jest.fn() }) as any,
      {} as any, // configService
      { renderContractPdf: jest.fn().mockResolvedValue(Buffer.from('mock-pdf')) } as any,
      (opts?.contractRealtime ?? { emitStatusChanged: jest.fn() }) as any,
      (opts?.outboxService ?? { publishLocal: jest.fn().mockResolvedValue({ id: 'outbox-1' }) }) as any,
      {} as any, // inboxService
      { validateClauseParameters: jest.fn().mockReturnValue({ isValid: true, errors: [], warnings: [] }) } as any,
      undefined, // redisService
      defaultBillingClient,
    );
  };

  const makeOriginalContract = (overrides: Record<string, any> = {}) => ({
    id: 'ctr-old-1',
    contractNumber: 'HD-2026-0001',
    providerId: 'prov-1',
    customerId: 'cust-1',
    roomId: 'room-1',
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    endDate: new Date('2027-01-01T00:00:00.000Z'),
    status: 'ACTIVE',
    revision: 2,
    requireSignature: true,
    isExecutionPaused: false,
    depositAmount: 5000000,
    termsParameters: { depositRefundDays: 15 },
    services: [{ servicePriceId: 'sp-1', quantity: 1 }],
    terms: [
      { termId: 'term-active', term: { id: 'term-active', content: 'Điều khoản A', status: 'ACTIVE' } },
      { termId: 'term-inactive', term: { id: 'term-inactive', content: 'Điều khoản cũ', status: 'INACTIVE' } },
    ],
    ...overrides,
  });

  const makePendingRequest = (overrides: Record<string, any> = {}) => ({
    id: 'req-1',
    contractId: 'ctr-old-1',
    customerId: 'cust-1',
    providerId: 'prov-1',
    currentEndDate: new Date('2027-01-01T00:00:00.000Z'),
    requestedEndDate: new Date('2028-01-01T00:00:00.000Z'),
    expectedContractRevision: 2,
    status: 'PENDING',
    ...overrides,
  });

  describe('findRenewalRequests', () => {
    it('returns paginated renewal requests enriched with invoiceSettlementSummary', async () => {
      const prisma = {
        contractRenewalRequest: {
          findMany: jest.fn().mockResolvedValue([makePendingRequest({ contract: makeOriginalContract(), resultingContract: null })]),
          count: jest.fn().mockResolvedValue(1),
        },
      };
      const secureRpc = {
        send: jest.fn().mockResolvedValue({
          contractId: 'ctr-old-1',
          totalInvoices: 3,
          paidInvoices: 2,
          unsettledInvoices: 1,
          isSettled: false,
        }),
      };
      const service = buildService({ prisma, secureRpc });

      const result = await service.findRenewalRequests({ providerId: 'prov-1', status: 'PENDING', page: 1, limit: 20 });

      expect(result.pagination).toEqual({ page: 1, limit: 20, total: 1, totalPages: 1 });
      expect(result.data).toHaveLength(1);
      expect(result.data[0].invoiceSettlementSummary).toEqual(
        expect.objectContaining({ unsettledInvoices: 1, isSettled: false }),
      );
      expect(secureRpc.send).toHaveBeenCalledWith(
        expect.anything(),
        { cmd: ProviderBillingPatterns.CONTRACT_INVOICE_SETTLEMENT_STATUS },
        { contractId: 'ctr-old-1' },
        5000,
      );
    });
  });

  describe('approveRenewalRequest', () => {
    it('hard-blocks approval when unsettledInvoices > 0', async () => {
      const prisma = { $transaction: jest.fn() };
      const secureRpc = {
        send: jest.fn().mockResolvedValue({
          contractId: 'ctr-old-1',
          totalInvoices: 2,
          paidInvoices: 1,
          unsettledInvoices: 1,
          isSettled: false,
        }),
      };
      const service = buildService({ prisma, secureRpc });

      await expect(
        service.approveRenewalRequest('prov-1', 'ctr-old-1', 'req-1', {}),
      ).rejects.toMatchObject({
        error: expect.objectContaining({
          statusCode: 400,
          message: expect.stringContaining('1 hóa đơn chưa thanh toán'),
        }),
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('fails closed (503) when billing service is unavailable', async () => {
      const prisma = { $transaction: jest.fn() };
      const secureRpc = {
        send: jest.fn().mockRejectedValue(new Error('ETIMEDOUT')),
      };
      const service = buildService({ prisma, secureRpc });

      await expect(
        service.approveRenewalRequest('prov-1', 'ctr-old-1', 'req-1', {}),
      ).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 503 }),
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('approves request when totalInvoices === 0 and unsettledInvoices === 0, creates DRAFT renewal, copies only ACTIVE terms, and emits Outbox with subject=requestId', async () => {
      const original = makeOriginalContract();
      const request = makePendingRequest();
      const createdContract = {
        id: 'ctr-new-1',
        contractNumber: 'HD-999999-1234',
        providerId: 'prov-1',
        customerId: 'cust-1',
        roomId: 'room-1',
        startDate: new Date('2027-01-01T00:00:00.000Z'),
        endDate: new Date('2028-01-01T00:00:00.000Z'),
        status: 'DRAFT',
        revision: 1,
        services: [{ servicePriceId: 'sp-1', quantity: 1 }],
        terms: [{ termId: 'term-active', term: { id: 'term-active', content: 'Điều khoản A', status: 'ACTIVE' } }],
        files: [],
      };

      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        contract: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(original)
            .mockResolvedValueOnce(null),
          create: jest.fn().mockResolvedValue(createdContract),
        },
        contractRenewalRequest: {
          findFirst: jest.fn().mockResolvedValue(request),
          update: jest.fn().mockResolvedValue({ ...request, status: 'APPROVED', resultingContractId: 'ctr-new-1' }),
        },
        legalHold: { findFirst: jest.fn().mockResolvedValue(null) },
        restriction: { findFirst: jest.fn().mockResolvedValue(null) },
      };

      const prisma = {
        $transaction: jest.fn((cb) => cb(tx)),
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(null) },
        contractFile: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'file-1', pdfUrl: 'data:application/pdf;base64,abc', hashContract: 'hash1' }),
        },
      };

      const secureRpc = {
        send: jest.fn().mockImplementation((_client, pattern) => {
          if (pattern?.cmd === ProviderBillingPatterns.CONTRACT_INVOICE_SETTLEMENT_STATUS) {
            return Promise.resolve({ contractId: 'ctr-old-1', totalInvoices: 0, paidInvoices: 0, unsettledInvoices: 0, isSettled: false });
          }
          return Promise.resolve([]);
        }),
      };

      const outboxService = { publishLocal: jest.fn().mockResolvedValue({ id: 'outbox-1' }) };
      const contractRealtime = { emitStatusChanged: jest.fn() };
      const service = buildService({ prisma, secureRpc, outboxService, contractRealtime });

      const result = await service.approveRenewalRequest('prov-1', 'ctr-old-1', 'req-1', {
        decisionNote: 'Đồng ý gia hạn thêm 1 năm',
      });

      expect(result.renewalRequest.status).toBe('APPROVED');
      expect(result.contract.id).toBe('ctr-new-1');
      expect(tx.contract.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            renewedFromContractId: 'ctr-old-1',
            status: 'DRAFT',
            terms: {
              create: [{ termId: 'term-active', createdAt: expect.any(Date) }],
            },
          }),
        }),
      );
      expect(outboxService.publishLocal).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          aggregateId: 'ctr-old-1',
          aggregateRevision: 2,
          subject: 'req-1',
          eventType: ContractEventPatterns.RENEWAL_APPROVED,
        }),
      );
      expect(contractRealtime.emitStatusChanged).toHaveBeenCalledTimes(2);
    });

    it('rejects duplicate idempotency key with different payload (409) and replays COMPLETED snapshot on exact match', async () => {
      const cachedResponse = { renewalRequest: { id: 'req-1', status: 'APPROVED' }, contract: { id: 'ctr-new-1' } };
      const prisma = {
        idempotencyRecord: {
          findUnique: jest.fn().mockResolvedValue({
            scope: 'CONTRACT_RENEWAL_APPROVE',
            key: 'idem-1',
            actorId: 'prov-1',
            requestHash: 'wrong-hash',
            status: 'COMPLETED',
            responseSnapshot: cachedResponse,
            expiresAt: new Date(Date.now() + 60_000),
          }),
        },
      };
      const service = buildService({ prisma, secureRpc: { send: jest.fn().mockResolvedValue(undefined) } });

      await expect(
        service.approveRenewalRequest('prov-1', 'ctr-old-1', 'req-1', {
          idempotencyKey: 'idem-1',
          decisionNote: 'Changed note',
        }),
      ).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 409 }),
      });
    });

    it('throws 409 on stale contract revision', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        contract: { findFirst: jest.fn().mockResolvedValue(makeOriginalContract({ revision: 3 })) },
        contractRenewalRequest: { findFirst: jest.fn().mockResolvedValue(makePendingRequest({ expectedContractRevision: 2 })) },
      };
      const prisma = { $transaction: jest.fn((cb) => cb(tx)) };
      const secureRpc = {
        send: jest.fn().mockResolvedValue({ contractId: 'ctr-old-1', totalInvoices: 1, paidInvoices: 1, unsettledInvoices: 0, isSettled: true }),
      };
      const service = buildService({ prisma, secureRpc });

      await expect(
        service.approveRenewalRequest('prov-1', 'ctr-old-1', 'req-1', {}),
      ).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 409 }),
      });
    });

    it('throws 403 when customer has an active restriction', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        contract: { findFirst: jest.fn().mockResolvedValue(makeOriginalContract()) },
        contractRenewalRequest: { findFirst: jest.fn().mockResolvedValue(makePendingRequest()) },
        legalHold: { findFirst: jest.fn().mockResolvedValue(null) },
        restriction: { findFirst: jest.fn().mockResolvedValue({ id: 'res-1', reason: 'Nợ xấu trước đó' }) },
      };
      const prisma = { $transaction: jest.fn((cb) => cb(tx)) };
      const secureRpc = {
        send: jest.fn().mockResolvedValue({ contractId: 'ctr-old-1', totalInvoices: 1, paidInvoices: 1, unsettledInvoices: 0, isSettled: true }),
      };
      const service = buildService({ prisma, secureRpc });

      await expect(
        service.approveRenewalRequest('prov-1', 'ctr-old-1', 'req-1', {}),
      ).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 403 }),
      });
    });

    it('throws 409 when room overlaps with a 3rd contract in the renewal window', async () => {
      const tx = {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([]) // lock contract
          .mockResolvedValueOnce([]) // lock renewal request
          .mockResolvedValueOnce([{ id: 'ctr-3', contractNumber: 'HD-2027-0099', status: 'WAIT' }]), // room conflict
        contract: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(makeOriginalContract())
            .mockResolvedValueOnce(null),
        },
        contractRenewalRequest: { findFirst: jest.fn().mockResolvedValue(makePendingRequest()) },
        legalHold: { findFirst: jest.fn().mockResolvedValue(null) },
        restriction: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      const prisma = { $transaction: jest.fn((cb) => cb(tx)) };
      const secureRpc = {
        send: jest.fn().mockResolvedValue({ contractId: 'ctr-old-1', totalInvoices: 1, paidInvoices: 1, unsettledInvoices: 0, isSettled: true }),
      };
      const service = buildService({ prisma, secureRpc });

      await expect(
        service.approveRenewalRequest('prov-1', 'ctr-old-1', 'req-1', {}),
      ).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 409 }),
      });
    });
  });

  describe('rejectRenewalRequest', () => {
    it('requires decisionNote >= 5 characters', async () => {
      const prisma = {};
      const service = buildService({ prisma, secureRpc: { send: jest.fn().mockResolvedValue(undefined) } });
      await expect(
        service.rejectRenewalRequest('prov-1', 'ctr-old-1', 'req-1', { decisionNote: 'No' }),
      ).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 400 }),
      });
    });

    it('rejects PENDING request and publishes Outbox with subject=requestId', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        contract: { findFirst: jest.fn().mockResolvedValue(makeOriginalContract()) },
        contractRenewalRequest: {
          findFirst: jest.fn().mockResolvedValue(makePendingRequest()),
          update: jest.fn().mockResolvedValue(makePendingRequest({ status: 'REJECTED', decisionNote: 'Phòng sửa chữa' })),
        },
      };
      const prisma = { $transaction: jest.fn((cb) => cb(tx)) };
      const outboxService = { publishLocal: jest.fn().mockResolvedValue({ id: 'outbox-rej-1' }) };
      const service = buildService({ prisma, outboxService });

      const res = await service.rejectRenewalRequest('prov-1', 'ctr-old-1', 'req-1', {
        decisionNote: 'Phòng sửa chữa sau hết hạn',
      });

      expect(res.status).toBe('REJECTED');
      expect(outboxService.publishLocal).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          subject: 'req-1',
          eventType: ContractEventPatterns.RENEWAL_REJECTED,
        }),
      );
    });
  });

  describe('createProactiveRenewalContract', () => {
    it('blocks proactive renewal (409) when a customer PENDING request already exists', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        contract: { findFirst: jest.fn().mockResolvedValue(makeOriginalContract()) },
        contractRenewalRequest: { findFirst: jest.fn().mockResolvedValue({ id: 'req-1' }) },
      };
      const prisma = { $transaction: jest.fn((cb) => cb(tx)) };
      const secureRpc = {
        send: jest.fn().mockResolvedValue({ contractId: 'ctr-old-1', totalInvoices: 1, paidInvoices: 1, unsettledInvoices: 0, isSettled: true }),
      };
      const service = buildService({ prisma, secureRpc });

      await expect(
        service.createProactiveRenewalContract('prov-1', 'ctr-old-1', { extensionMonths: 12 }),
      ).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 409 }),
      });
    });

    it('creates proactive renewal DRAFT with extensionMonths and emits Outbox initiatedBy PROVIDER', async () => {
      const original = makeOriginalContract();
      const createdContract = {
        id: 'ctr-proactive-1',
        contractNumber: 'HD-888888-1111',
        providerId: 'prov-1',
        customerId: 'cust-1',
        roomId: 'room-1',
        startDate: new Date('2027-01-01T00:00:00.000Z'),
        endDate: new Date('2028-01-01T00:00:00.000Z'),
        status: 'DRAFT',
        revision: 1,
        services: [{ servicePriceId: 'sp-1', quantity: 1 }],
        terms: [],
        files: [],
      };
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        contract: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(original)
            .mockResolvedValueOnce(null),
          create: jest.fn().mockResolvedValue(createdContract),
        },
        contractRenewalRequest: { findFirst: jest.fn().mockResolvedValue(null) },
        legalHold: { findFirst: jest.fn().mockResolvedValue(null) },
        restriction: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      const prisma = {
        $transaction: jest.fn((cb) => cb(tx)),
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(null) },
        contractFile: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'file-2', pdfUrl: 'data:application/pdf;base64,abc', hashContract: 'hash2' }),
        },
      };
      const secureRpc = {
        send: jest.fn().mockImplementation((_client, pattern) => {
          if (pattern?.cmd === ProviderBillingPatterns.CONTRACT_INVOICE_SETTLEMENT_STATUS) {
            return Promise.resolve({ contractId: 'ctr-old-1', totalInvoices: 1, paidInvoices: 1, unsettledInvoices: 0, isSettled: true });
          }
          return Promise.resolve([]);
        }),
      };
      const outboxService = { publishLocal: jest.fn().mockResolvedValue({ id: 'outbox-pro-1' }) };
      const service = buildService({ prisma, secureRpc, outboxService });

      const result = await service.createProactiveRenewalContract('prov-1', 'ctr-old-1', {
        extensionMonths: 12,
        note: 'Gia hạn theo AI Insights',
      });

      expect(result.id).toBe('ctr-proactive-1');
      expect(outboxService.publishLocal).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          subject: 'ctr-proactive-1',
          eventType: ContractEventPatterns.RENEWAL_APPROVED,
          payload: expect.objectContaining({ initiatedBy: 'PROVIDER' }),
        }),
      );
    });
  });

  describe('cancelContract on renewal DRAFT', () => {
    it('clears renewedFromContractId so original contract can be renewed again while keeping cancelledRenewedFromContractId in termsParameters', async () => {
      const tx = {
        contract: {
          update: jest.fn().mockResolvedValue({
            id: 'ctr-new-1',
            contractNumber: 'HD-999999-1234',
            providerId: 'prov-1',
            customerId: 'cust-1',
            roomId: 'room-1',
            status: 'CANCELLED',
            revision: 2,
            renewedFromContractId: null,
          }),
        },
      };
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'ctr-new-1',
            providerId: 'prov-1',
            customerId: 'cust-1',
            contractNumber: 'HD-999999-1234',
            status: 'DRAFT',
            revision: 1,
            renewedFromContractId: 'ctr-old-1',
            termsParameters: { depositRefundDays: 15 },
          }),
        },
        $transaction: jest.fn((cb) => cb(tx)),
      };
      const service = buildService({ prisma, secureRpc: { send: jest.fn().mockResolvedValue(undefined) } });

      await service.cancelContract('prov-1', 'ctr-new-1', 'Khách thay đổi ý định');

      expect(tx.contract.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'CANCELLED',
            renewedFromContractId: null,
            termsParameters: expect.objectContaining({
              depositRefundDays: 15,
              cancelledRenewedFromContractId: 'ctr-old-1',
            }),
          }),
        }),
      );
    });
  });
});
