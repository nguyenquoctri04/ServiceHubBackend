import { CatalogPatterns, NotificationPatterns, ProviderIdentityPatterns } from '@app/common';
import { ProviderContractsService } from './provider.contracts.service';
import { RpcException } from '@nestjs/microservices';

describe('ProviderContractsService', () => {
  const createService = (prisma: any, secureRpc: any = { send: jest.fn() }, outboxService: any = { publishLocal: jest.fn() }) =>
    new ProviderContractsService(
      prisma as any,
      {} as any, // identityClient
      {} as any, // catalogClient
      {} as any, // notificationClient
      {} as any, // signatureClient
      secureRpc as any, // secureRpc
      {} as any, // configService
      { renderContractPdf: jest.fn() } as any, // pdfRenderer
      { emitStatusChanged: jest.fn() } as any, // contractRealtime
      outboxService as any, // outboxService
      {} as any, // inboxService
      { validateClauseParameters: jest.fn().mockReturnValue({ isValid: true, errors: [], warnings: [] }) } as any, // penaltyCapValidator
    );

  describe('findContracts', () => {
    it('returns a page of contracts without cross-service enrichment (now handled by BFF)', async () => {
      const prisma = {
        contract: {
          findMany: jest.fn().mockResolvedValue([{
            id: 'contract-1', providerId: 'provider-1', customerId: 'customer-1', roomId: 'room-1',
            services: [{ id: 'contract-service-1', servicePriceId: 'price-1', quantity: 1 }],
            terms: [{ term: { id: 'term-1', content: 'Điều khoản kiểm thử', status: 'ACTIVE' } }],
          }]),
        },
      };
      const secureRpc = {
        send: jest.fn().mockResolvedValue(null),
      };
      const service = createService(prisma, secureRpc);

      await expect(service.findContracts({ providerId: 'provider-1', page: 1, limit: 10 })).resolves.toEqual([
        expect.objectContaining({
          id: 'contract-1',
          providerId: 'provider-1',
        }),
      ]);

      expect(prisma.contract.findMany).toHaveBeenCalledWith(expect.objectContaining({
        include: expect.objectContaining({ services: true }),
      }));
    });
  });

  describe('hasRoomReferences', () => {
    it('reports room references only inside the active provider workspace', async () => {
      const prisma = { contract: { count: jest.fn().mockResolvedValue(1) } };
      const service = createService(prisma);

      await expect(service.hasRoomReferences('provider-1', 'room-1')).resolves.toEqual({ hasReferences: true });
      expect(prisma.contract.count).toHaveBeenCalledWith({
        where: { providerId: 'provider-1', roomId: 'room-1', status: { in: ['DRAFT', 'PENDING_SIGNATURE', 'PENDING_PAYMENT', 'WAIT', 'ACTIVE'] } },
      });
    });
  });

  describe('cancelContract', () => {
    it('requires a reason and notifies the customer when a provider declines a contract', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({ id: 'contract-1', providerId: 'provider-1', customerId: 'customer-1', contractNumber: 'YCDV-001', status: 'DRAFT', revision: 1 }),
          update: jest.fn().mockResolvedValue({ id: 'contract-1', customerId: 'customer-1', contractNumber: 'YCDV-001', status: 'CANCELLED', revision: 2 }),
        },
        $transaction: jest.fn().mockImplementation((cb) => cb({
          contract: {
            update: jest.fn().mockResolvedValue({ id: 'contract-1', customerId: 'customer-1', contractNumber: 'YCDV-001', status: 'CANCELLED', revision: 2 }),
          },
        })),
      };
      const secureRpc = { send: jest.fn().mockResolvedValue(undefined) };
      const service = createService(prisma, secureRpc);

      await expect(service.cancelContract('provider-1', 'contract-1', '')).rejects.toMatchObject({ message: expect.stringContaining('lý do') });

      await expect(service.cancelContract('provider-1', 'contract-1', 'Không còn năng lực cung cấp dịch vụ.')).resolves.toMatchObject({ id: 'contract-1', status: 'CANCELLED' });
      expect(secureRpc.send).toHaveBeenCalledWith(expect.anything(), { cmd: NotificationPatterns.CREATE_IN_APP }, expect.objectContaining({
        userId: 'customer-1',
        providerId: 'provider-1',
        content: expect.stringContaining('Không còn năng lực cung cấp dịch vụ.'),
      }));
    });
  });

  describe('updateContract room conflict check', () => {
    it('blocks updating when room is already assigned to another active or pending contract', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn()
            // 1st call: find existing contract
            .mockResolvedValueOnce({ id: 'contract-1', providerId: 'provider-1', status: 'DRAFT', services: [], terms: [], files: [] })
            // 2nd call: check conflicting contract
            .mockResolvedValueOnce({ id: 'contract-2', contractNumber: 'HD-2026-0002', status: 'ACTIVE' }),
        },
      };
      const secureRpc = {
        send: jest.fn().mockResolvedValue([{ id: 'room-1' }]), // catalog room check passes
      };
      const service = createService(prisma, secureRpc);

      await expect(
        service.updateContract('provider-1', 'contract-1', { roomId: 'room-1' }),
      ).rejects.toThrow(RpcException);
    });
  });

  describe('createContract room conflict check', () => {
    it('blocks creation when room is already assigned to an active or pending contract', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({ id: 'contract-existing', contractNumber: 'HD-2026-0005', status: 'ACTIVE' }),
        },
      };
      const secureRpc = {
        send: jest.fn()
          .mockResolvedValueOnce({ id: 'customer-1' }) // checkCustomer
          .mockResolvedValueOnce([{ id: 'room-1' }]), // catalog room check
      };
      const service = createService(prisma, secureRpc);

      await expect(
        service.createContract('provider-1', { customerId: 'customer-1', roomId: 'room-1', services: [] }),
      ).rejects.toThrow(RpcException);
    });

    it('blocks creation when provider has an active restriction', async () => {
      const prisma = {
        restriction: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'rest-active-1',
            providerId: 'provider-1',
            reason: 'Giấy tờ tuân thủ pháp lý đã hết hạn',
            scopeType: 'PROVIDER',
          }),
        },
      };
      const service = createService(prisma);

      await expect(
        service.createContract('provider-1', { customerId: 'customer-1', services: [] }),
      ).rejects.toThrow(RpcException);
    });

    it('blocks sending a contract when provider has an active restriction', async () => {
      const prisma = {
        restriction: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'rest-active-2',
            providerId: 'provider-1',
            reason: 'Giấy phép kinh doanh đã hết hạn',
            scopeType: 'PROVIDER',
          }),
        },
      };
      const service = createService(prisma);

      await expect(
        service.sendContract('provider-1', 'contract-1'),
      ).rejects.toThrow(RpcException);
    });

    it('filters provider restriction check by customerId: null so provider-to-customer bans do not lock out the provider', async () => {
      const prisma = {
        restriction: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
        contract: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
      };
      const service = createService(prisma);

      await expect(service.sendContract('provider-1', 'missing-contract')).rejects.toThrow(RpcException);
      expect(prisma.restriction.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            providerId: 'provider-1',
            customerId: null,
          }),
        }),
      );
    });
  });

  describe('expirePendingSignatureContracts (P-1)', () => {
    it('auto-cancels contracts older than 48h in PENDING_SIGNATURE, publishes Outbox and emits socket', async () => {
      const expiredContract = {
        id: 'contract-expired-1',
        contractNumber: 'HD-2026-0099',
        providerId: 'provider-1',
        customerId: 'customer-1',
        roomId: 'room-1',
        revision: 1,
      };

      const tx = {
        contract: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };

      const prisma = {
        contract: {
          findMany: jest.fn().mockResolvedValue([expiredContract]),
        },
        $transaction: jest.fn((cb) => cb(tx)),
      };

      const outboxService = { publishLocal: jest.fn().mockResolvedValue(undefined) };
      const contractRealtime = { emitStatusChanged: jest.fn() };

      const service = new ProviderContractsService(
        prisma as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { send: jest.fn() } as any,
        {} as any,
        { renderContractPdf: jest.fn() } as any,
        contractRealtime as any,
        outboxService as any,
        {} as any,
        { validateClauseParameters: jest.fn().mockReturnValue({ isValid: true, errors: [], warnings: [] }) } as any,
      );

      const count = await service.expirePendingSignatureContracts();

      expect(count).toBe(1);
      expect(prisma.contract.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: 'PENDING_SIGNATURE' }),
        }),
      );
      expect(tx.contract.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'contract-expired-1', status: 'PENDING_SIGNATURE' },
          data: expect.objectContaining({ status: 'CANCELLED', revision: 2 }),
        }),
      );
      expect(outboxService.publishLocal).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          aggregateId: 'contract-expired-1',
          aggregateRevision: 2,
          eventType: 'contract.cancelled.v1',
          payload: expect.objectContaining({
            contractId: 'contract-expired-1',
            reason: 'EXPIRED_48H_NO_SIGNATURE',
            source: 'cron',
          }),
        }),
      );
      expect(contractRealtime.emitStatusChanged).toHaveBeenCalledWith({
        contractId: 'contract-expired-1',
        status: 'CANCELLED',
        recipientUserIds: ['provider-1', 'customer-1'],
      });
    });

    it('returns 0 when no expired contracts exist', async () => {
      const prisma = {
        contract: {
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      const service = createService(prisma);

      const count = await service.expirePendingSignatureContracts();
      expect(count).toBe(0);
    });
  });

  describe('updateContract pessimistic row lock (P-3)', () => {
    it('blocks updating when tx.$queryRaw detects a locked conflicting contract in transaction', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([
          { id: 'contract-2', contractNumber: 'HD-2026-0002', status: 'ACTIVE' },
        ]),
        contract: {
          update: jest.fn(),
        },
      };

      const prisma = {
        contract: {
          findFirst: jest.fn()
            .mockResolvedValueOnce({
              id: 'contract-1',
              providerId: 'provider-1',
              contractNumber: 'HD-2026-0001',
              status: 'DRAFT',
              services: [],
              terms: [],
              files: [],
            }) // existing
            .mockResolvedValueOnce(null), // precheck passes
        },
        $transaction: jest.fn((cb) => cb(tx)),
      };

      const secureRpc = {
        send: jest.fn().mockResolvedValue([{ id: 'room-1' }]),
      };

      const service = createService(prisma, secureRpc);

      await expect(
        service.updateContract('provider-1', 'contract-1', { roomId: 'room-1' }),
      ).rejects.toThrow(RpcException);

      expect(tx.$queryRaw).toHaveBeenCalled();
      expect(tx.contract.update).not.toHaveBeenCalled();
    });
  });

  describe('updateContract with depositAmount and termsParameters', () => {
    it('saves depositAmount and termsParameters and passes deposit to PDF renderer', async () => {
      const tx = {
        contract: {
          update: jest.fn().mockResolvedValue({
            id: 'contract-1',
            providerId: 'provider-1',
            contractNumber: 'HD-2026-0001',
            depositAmount: 5000000,
            termsParameters: { silentAcceptanceHours: 24 },
            services: [{ servicePriceId: 'sp-1', quantity: 1 }],
            terms: [],
            files: [],
          }),
        },
      };

      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'contract-1',
            providerId: 'provider-1',
            contractNumber: 'HD-2026-0001',
            status: 'DRAFT',
            services: [],
            terms: [],
            files: [],
          }),
        },
        $transaction: jest.fn((cb) => cb(tx)),
      };

      const pdfRenderer = {
        renderContractPdf: jest.fn().mockResolvedValue(Buffer.from('mock pdf')),
      };

      const service = new ProviderContractsService(
        prisma as any,
        {} as any,
        { send: jest.fn().mockResolvedValue([]) } as any,
        {} as any,
        {} as any,
        { send: jest.fn().mockResolvedValue([{ id: 'sp-1', service: { billingRule: { billingFrequency: 'RECURRING' } } }]) } as any,
        {} as any,
        pdfRenderer as any,
        { emitStatusChanged: jest.fn() } as any,
        { publishLocal: jest.fn() } as any,
        {} as any,
        { validateClauseParameters: jest.fn().mockReturnValue({ isValid: true, errors: [], warnings: [] }) } as any,
      );

      const result = await service.updateContract('provider-1', 'contract-1', {
        depositAmount: 5000000,
        termsParameters: { silentAcceptanceHours: 24 },
        services: [{ servicePriceId: 'sp-1', quantity: 1 }],
      });

      expect(tx.contract.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            depositAmount: 5000000,
            termsParameters: { silentAcceptanceHours: 24 },
          }),
        }),
      );
      expect(result.hasChanges).toBe(true);
    });

    it('rejects update if penaltyCapValidator reports illegal parameter', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'contract-1',
            providerId: 'provider-1',
            contractNumber: 'HD-2026-0001',
            status: 'DRAFT',
            services: [],
            terms: [],
            files: [],
          }),
        },
      };

      const penaltyCapValidator = {
        validateClauseParameters: jest.fn().mockReturnValue({
          isValid: false,
          errors: ['Tiền đặt cọc vượt quá 3 tháng tiền thuê theo quy định.'],
          warnings: [],
        }),
      };

      const service = new ProviderContractsService(
        prisma as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { send: jest.fn() } as any,
        {} as any,
        { renderContractPdf: jest.fn() } as any,
        {} as any,
        {} as any,
        {} as any,
        penaltyCapValidator as any,
      );

      await expect(
        service.updateContract('provider-1', 'contract-1', {
          depositAmount: 50000000,
        }),
      ).rejects.toThrow(RpcException);
    });
  });

  describe('updateContract room active & property-manager validation', () => {
    it('requires roomId when providerType is PROPERTY_MANAGER', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'contract-1',
            providerId: 'provider-1',
            contractNumber: 'CTR-001',
            status: 'DRAFT',
            roomId: null,
            services: [],
            terms: [],
            files: [],
          }),
        },
      };
      const service = createService(prisma);

      await expect(
        service.updateContract('provider-1', 'contract-1', { services: [{ servicePriceId: 'sp-1', quantity: 1 }] }, 'PROPERTY_MANAGER'),
      ).rejects.toThrow(RpcException);
    });

    it('rejects room in MAINTENANCE or under INACTIVE floor/block/property', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'contract-1',
            providerId: 'provider-1',
            contractNumber: 'CTR-001',
            status: 'DRAFT',
            roomId: null,
            services: [],
            terms: [],
            files: [],
          }),
        },
      };
      const secureRpc = {
        send: jest.fn().mockResolvedValue([{
          id: 'room-1',
          status: 'MAINTENANCE',
          floorStatus: 'ACTIVE',
          blockStatus: 'ACTIVE',
          propertyStatus: 'ACTIVE',
        }]),
      };
      const service = createService(prisma, secureRpc);

      await expect(
        service.updateContract('provider-1', 'contract-1', { roomId: 'room-1' }, 'PROPERTY_MANAGER'),
      ).rejects.toThrow(RpcException);
    });
  });

  describe('findOccupiedRoomIds', () => {
    it('queries occupied roomIds across ACTIVE, DRAFT, PENDING_PAYMENT, PENDING_SIGNATURE, WAIT excluding current contract', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({ renewedFromContractId: null }),
          findMany: jest.fn().mockResolvedValue([{ roomId: 'room-2' }]),
        },
      };
      const service = createService(prisma);

      const occupied = await service.findOccupiedRoomIds('provider-1', ['room-1', 'room-2'], 'contract-1');

      expect(occupied).toEqual(['room-2']);
      expect(prisma.contract.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            providerId: 'provider-1',
            roomId: { in: ['room-1', 'room-2'] },
            id: { notIn: ['contract-1'] },
            status: {
              in: ['ACTIVE', 'DRAFT', 'PENDING_PAYMENT', 'PENDING_SIGNATURE', 'WAIT'],
            },
          }),
        }),
      );
    });
  });

  describe('findActiveContractsByRoomIds', () => {
    it('queries only ACTIVE by default and includes pending statuses when includePending is true', async () => {
      const prisma = {
        contract: {
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      const service = createService(prisma);

      await service.findActiveContractsByRoomIds('provider-1', ['room-1']);
      expect(prisma.contract.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { in: ['ACTIVE'] },
          }),
        }),
      );

      await service.findActiveContractsByRoomIds('provider-1', ['room-1'], true);
      expect(prisma.contract.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { in: ['ACTIVE', 'DRAFT', 'PENDING_PAYMENT', 'PENDING_SIGNATURE', 'WAIT'] },
          }),
        }),
      );
    });
  });

  describe('sendContract, findSigningFile and createSigningFile resilience', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
      global.fetch = originalFetch;
      jest.restoreAllMocks();
    });

    const createFullService = (prisma: any, secureRpc: any, pdfBuffer = Buffer.from('mock-pdf-bytes')) =>
      new ProviderContractsService(
        prisma as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        secureRpc as any,
        { get: jest.fn().mockReturnValue(undefined) } as any,
        { renderContractPdf: jest.fn().mockResolvedValue(pdfBuffer) } as any,
        { emitStatusChanged: jest.fn() } as any,
        { publishLocal: jest.fn().mockResolvedValue(undefined) } as any,
        {} as any,
        { validateClauseParameters: jest.fn().mockReturnValue({ isValid: true, errors: [], warnings: [] }) } as any,
      );

    const buildFullContract = (overrides: Record<string, any> = {}) => ({
      id: 'contract-1',
      contractNumber: 'HD-2026-0001',
      providerId: 'provider-1',
      customerId: 'customer-1',
      roomId: null,
      status: 'DRAFT',
      requireSignature: false,
      revision: 1,
      startDate: new Date('2026-12-20T00:00:00.000Z'),
      endDate: null,
      createdAt: new Date('2026-12-16T00:00:00.000Z'),
      updatedAt: new Date('2026-12-16T00:00:00.000Z'),
      signedAt: null,
      services: [{ servicePriceId: 'sp-1', quantity: 1 }],
      terms: [{ termId: 't-1', term: { id: 't-1', content: 'Điều khoản A' } }],
      files: [],
      ...overrides,
    });

    it('sendContract creates a signing file without crashing when no ContractFile exists yet', async () => {
      const fullContract = buildFullContract();
      const tx = {
        contract: {
          update: jest.fn().mockResolvedValue({ ...fullContract, status: 'PENDING_SIGNATURE', revision: 2 }),
        },
      };
      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(fullContract) },
        contractService: { count: jest.fn().mockResolvedValue(1) },
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(null) },
        contractFile: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({
            id: 'file-new',
            contractId: 'contract-1',
            pdfUrl: 'data:application/pdf;base64,bW9jay1wZGYtYnl0ZXM=',
            hashContract: 'hash-new',
          }),
        },
        $transaction: jest.fn((cb) => cb(tx)),
      };
      const secureRpc = { send: jest.fn().mockResolvedValue([]) };
      const service = createFullService(prisma, secureRpc);

      const res = await service.sendContract('provider-1', 'contract-1');

      expect(res.status).toBe('PENDING_SIGNATURE');
      expect(prisma.contractFile.create).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['legacy storage.servicehub.vn URL', { id: 'file-1', pdfUrl: 'https://storage.servicehub.vn/c1.pdf', hashContract: 'old-hash' }],
      ['missing hashContract (null)', { id: 'file-1', pdfUrl: 'data:application/pdf;base64,AAAA', hashContract: null }],
      ['empty pdfUrl', { id: 'file-1', pdfUrl: '', hashContract: 'old-hash' }],
    ])('sendContract regenerates signing file when existing file has %s', async (_label, brokenFile) => {
      const fullContract = buildFullContract({ files: [brokenFile] });
      const tx = {
        contract: {
          update: jest.fn().mockResolvedValue({ ...fullContract, status: 'PENDING_SIGNATURE', revision: 2 }),
        },
      };
      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(fullContract) },
        contractService: { count: jest.fn().mockResolvedValue(1) },
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(null) },
        contractFile: {
          findFirst: jest.fn().mockResolvedValue(brokenFile),
          update: jest.fn().mockResolvedValue({
            id: 'file-1',
            pdfUrl: 'data:application/pdf;base64,bW9jay1wZGYtYnl0ZXM=',
            hashContract: 'regenerated-hash',
          }),
        },
        $transaction: jest.fn((cb) => cb(tx)),
      };
      const secureRpc = { send: jest.fn().mockResolvedValue([]) };
      const service = createFullService(prisma, secureRpc);

      await service.sendContract('provider-1', 'contract-1');

      expect(prisma.contractFile.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'file-1' },
          data: expect.objectContaining({
            pdfUrl: expect.stringContaining('data:application/pdf;base64,'),
            hashContract: expect.any(String),
          }),
        }),
      );
    });

    it('sendContract preserves accessible Cloudinary file and existing provider signature', async () => {
      const validCloudinaryFile = {
        id: 'file-cloud-ok',
        pdfUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/contract.pdf',
        hashContract: 'existing-valid-hash',
      };
      global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 } as any);

      const fullContract = buildFullContract({ requireSignature: true, files: [validCloudinaryFile] });
      const tx = {
        contract: {
          update: jest.fn().mockResolvedValue({ ...fullContract, status: 'PENDING_SIGNATURE', revision: 2 }),
        },
      };
      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(fullContract) },
        contractService: { count: jest.fn().mockResolvedValue(1) },
        contractFile: {
          findFirst: jest.fn().mockResolvedValue(validCloudinaryFile),
          update: jest.fn(),
        },
        $transaction: jest.fn((cb) => cb(tx)),
      };
      const secureRpc = {
        send: jest.fn().mockResolvedValue({ providerSigned: true }),
      };
      const service = createFullService(prisma, secureRpc);

      const res = await service.sendContract('provider-1', 'contract-1');

      expect(res.status).toBe('PENDING_SIGNATURE');
      expect(prisma.contractFile.update).not.toHaveBeenCalled();
    });

    it('sendContract regenerates restricted (401) Cloudinary URL instead of letting customer fail with 503', async () => {
      const restrictedFile = {
        id: 'file-cloud-401',
        pdfUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/restricted.pdf',
        hashContract: 'stale-hash',
      };
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 401 } as any);

      const fullContract = buildFullContract({ requireSignature: true, files: [restrictedFile] });
      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(fullContract) },
        contractService: { count: jest.fn().mockResolvedValue(1) },
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(null) },
        contractFile: {
          findFirst: jest.fn().mockResolvedValue(restrictedFile),
          update: jest.fn().mockResolvedValue({
            id: 'file-cloud-401',
            pdfUrl: 'data:application/pdf;base64,bW9jay1wZGYtYnl0ZXM=',
            hashContract: 'new-hash',
          }),
        },
      };
      const secureRpc = {
        send: jest.fn().mockImplementation((_client, pattern) => {
          if (pattern?.cmd === 'customer.contracts.verify') {
            return Promise.resolve({ providerSigned: false });
          }
          return Promise.resolve([]);
        }),
      };
      const service = createFullService(prisma, secureRpc);

      await expect(service.sendContract('provider-1', 'contract-1')).rejects.toThrow(RpcException);
      expect(prisma.contractFile.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'file-cloud-401' },
          data: expect.objectContaining({
            pdfUrl: expect.stringContaining('data:application/pdf;base64,'),
          }),
        }),
      );
    });

    it('findSigningFile regenerates file when pdfUrl is storage.servicehub.vn or hashContract is null', async () => {
      const fullContract = buildFullContract();
      const brokenFile = { id: 'file-broken', pdfUrl: 'https://storage.servicehub.vn/old.pdf', hashContract: null };
      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(fullContract) },
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(null) },
        contractFile: {
          findFirst: jest.fn().mockResolvedValue(brokenFile),
          update: jest.fn().mockResolvedValue({
            id: 'file-broken',
            pdfUrl: 'data:application/pdf;base64,bW9jay1wZGYtYnl0ZXM=',
            hashContract: 'new-hash',
          }),
        },
      };
      const service = createFullService(prisma, { send: jest.fn().mockResolvedValue([]) });

      const result = await service.findSigningFile('provider-1', 'contract-1');

      expect(result.hashContract).toBe('new-hash');
      expect(prisma.contractFile.update).toHaveBeenCalledTimes(1);
    });

    it('createSigningFile guards against existingContract missing services or terms.term', async () => {
      const fullContract = buildFullContract();
      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(fullContract) },
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(null) },
        contractFile: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'file-1', pdfUrl: 'data:application/pdf;base64,AAAA', hashContract: 'h1' }),
        },
      };
      const service = createFullService(prisma, { send: jest.fn().mockResolvedValue([]) });

      // Truyền object thiếu services và thiếu term nested bên trong terms
      const created = await (service as any).createSigningFile('provider-1', 'contract-1', {
        id: 'contract-1',
        providerId: 'provider-1',
        contractNumber: 'HD-2026-0001',
        terms: [{ termId: 't-1' }],
      });

      expect(created.id).toBe('file-1');
      expect(prisma.contract.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'contract-1', providerId: 'provider-1' },
          include: expect.objectContaining({
            services: true,
            terms: { include: { term: true } },
          }),
        }),
      );
    });

    it('updateContract queries files ordered deterministically and invalidates stale hashContract if PDF generation fails', async () => {
      const existing = buildFullContract({
        depositAmount: 1000000,
        files: [{ id: 'file-stale', pdfUrl: 'data:application/pdf;base64,AAAA', hashContract: 'old-hash' }],
      });
      const updatedContract = buildFullContract({ depositAmount: 2000000, files: existing.files });
      const tx = {
        contract: {
          update: jest.fn().mockResolvedValue(updatedContract),
        },
      };
      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(existing) },
        contractFile: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        $transaction: jest.fn((cb) => cb(tx)),
      };
      const failingRenderer = {
        renderContractPdf: jest.fn().mockRejectedValue(new Error('PDF engine error')),
      };
      const service = new ProviderContractsService(
        prisma as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { send: jest.fn().mockResolvedValue([{ id: 'sp-1', service: { billingRule: { billingFrequency: 'RECURRING' } } }]) } as any,
        { get: jest.fn() } as any,
        failingRenderer as any,
        { emitStatusChanged: jest.fn() } as any,
        { publishLocal: jest.fn() } as any,
        {} as any,
        { validateClauseParameters: jest.fn().mockReturnValue({ isValid: true, errors: [], warnings: [] }) } as any,
      );

      const res = await service.updateContract('provider-1', 'contract-1', { depositAmount: 2000000 });

      expect(res.hasChanges).toBe(true);
      expect(prisma.contract.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            files: { orderBy: { id: 'desc' }, take: 1 },
          }),
        }),
      );
      expect(prisma.contractFile.updateMany).toHaveBeenCalledWith({
        where: { contractId: 'contract-1' },
        data: { hashContract: null },
      });
    });
  });

  describe('term validation and template overlap prevention', () => {
    const sampleTemplate = {
      id: 'tpl-1',
      providerId: null,
      name: 'Mẫu thuê nhà ở',
      content: {
        sections: [
          {
            title: 'ĐIỀU 1. BẢO VỆ DỮ LIỆU CÁ NHÂN',
            content: 'Thông tin cá nhân được bảo mật tuyệt đối theo Nghị định 13/2023/NĐ-CP.',
          },
        ],
      },
    };

    it('createContract rejects duplicate termIds, inactive terms, and terms overlapping with service template', async () => {
      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(null) },
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(sampleTemplate) },
        term: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'term-overlap',
              content: 'Điều 8 (Bảo vệ dữ liệu cá nhân theo Nghị định 13/2023/NĐ-CP): Cam kết bảo mật dữ liệu cá nhân.',
            },
          ]),
        },
      };
      const secureRpc = {
        send: jest.fn().mockImplementation((_client, pattern) => {
          if (pattern?.cmd === ProviderIdentityPatterns.GET_CUSTOMER_BY_ID) {
            return Promise.resolve({ id: 'customer-1' });
          }
          if (pattern?.cmd === CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER) {
            return Promise.resolve([
              {
                id: 'sp-1',
                price: 3000000,
                service: { id: 'svc-1', name: 'Thuê phòng', serviceType: 'NORMAL', contractTemplateId: 'tpl-1', requirements: [] },
              },
            ]);
          }
          return Promise.resolve({ id: 'customer-1' });
        }),
      };
      const service = createService(prisma, secureRpc);

      await expect(
        service.createContract('provider-1', {
          customerId: 'customer-1',
          services: [{ servicePriceId: 'sp-1', quantity: 1 }],
          termIds: ['term-1', 'term-1'],
        }),
      ).rejects.toMatchObject({ message: 'Điều khoản hợp đồng không hợp lệ.' });

      await expect(
        service.createContract('provider-1', {
          customerId: 'customer-1',
          services: [{ servicePriceId: 'sp-1', quantity: 1 }],
          termIds: ['term-overlap'],
        }),
      ).rejects.toMatchObject({ message: expect.stringContaining('đã có trong mẫu hợp đồng') });

      prisma.term.findMany.mockResolvedValueOnce([]);
      await expect(
        service.createContract('provider-1', {
          customerId: 'customer-1',
          services: [{ servicePriceId: 'sp-1', quantity: 1 }],
          termIds: ['term-inactive'],
        }),
      ).rejects.toMatchObject({ message: 'Có điều khoản không còn hiệu lực.' });
    });

    it('updateContract rejects terms overlapping with existing services template even when dto.services is omitted', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'contract-1',
            providerId: 'provider-1',
            contractNumber: 'HD-2026-0001',
            status: 'DRAFT',
            services: [{ servicePriceId: 'sp-1', quantity: 1 }],
            terms: [],
            files: [],
          }),
        },
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(sampleTemplate) },
        term: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'term-overlap',
              content: 'Điều 8 (Bảo vệ dữ liệu cá nhân): Cam kết bảo mật dữ liệu cá nhân theo NĐ 13.',
            },
          ]),
        },
      };
      const secureRpc = {
        send: jest.fn().mockResolvedValue([
          {
            id: 'sp-1',
            price: 3000000,
            service: { id: 'svc-1', name: 'Thuê phòng', serviceType: 'NORMAL', contractTemplateId: 'tpl-1', requirements: [] },
          },
        ]),
      };
      const service = createService(prisma, secureRpc);

      await expect(
        service.updateContract('provider-1', 'contract-1', {
          termIds: ['term-overlap'],
        }),
      ).rejects.toMatchObject({ message: expect.stringContaining('đã có trong mẫu hợp đồng') });
    });

    it('updateContract rejects two different termIds with identical normalized content', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'contract-1',
            providerId: 'provider-1',
            contractNumber: 'HD-2026-0001',
            status: 'DRAFT',
            services: [{ servicePriceId: 'sp-1', quantity: 1 }],
            terms: [],
            files: [],
          }),
        },
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(null) },
        term: {
          findMany: jest.fn().mockResolvedValue([
            { id: 'term-a', content: 'Điều 1 (Quy định thú cưng): Không nuôi chó mèo.' },
            { id: 'term-b', content: 'Điều 5 (Quy định thú cưng): Không nuôi chó mèo.' },
          ]),
        },
      };
      const secureRpc = { send: jest.fn().mockResolvedValue([]) };
      const service = createService(prisma, secureRpc);

      await expect(
        service.updateContract('provider-1', 'contract-1', {
          termIds: ['term-a', 'term-b'],
        }),
      ).rejects.toMatchObject({ message: expect.stringContaining('nội dung bị trùng lặp') });
    });

    it('updateContract auto-prunes legacy overlapping terms when switching to a service with a matching template', async () => {
      const existing = {
        id: 'contract-1',
        providerId: 'provider-1',
        contractNumber: 'HD-2026-0001',
        status: 'DRAFT',
        services: [{ servicePriceId: 'sp-old', quantity: 1 }],
        terms: [
          {
            termId: 'term-overlap',
            term: { id: 'term-overlap', content: 'Điều 8 (Bảo vệ dữ liệu cá nhân): Bảo mật thông tin.' },
          },
          {
            termId: 'term-extra',
            term: { id: 'term-extra', content: 'Điều 9 (Sự kiện bất khả kháng): Tạm hoãn khi có thiên tai.' },
          },
        ],
        files: [],
      };
      const tx = {
        contract: {
          update: jest.fn().mockResolvedValue({
            ...existing,
            services: [{ servicePriceId: 'sp-new', quantity: 1 }],
            terms: [{ termId: 'term-extra', term: existing.terms[1].term }],
          }),
        },
      };
      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(existing) },
        contractTemplate: {
          findFirst: jest.fn().mockResolvedValue(sampleTemplate),
          findUnique: jest.fn().mockResolvedValue(sampleTemplate),
        },
        contractFile: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'file-1', pdfUrl: 'data:application/pdf;base64,AA==', hashContract: 'h' }),
        },
        $transaction: jest.fn((cb) => cb(tx)),
      };
      const secureRpc = {
        send: jest.fn().mockImplementation((_client, pattern) => {
          if (pattern?.cmd === CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER) {
            return Promise.resolve([
              {
                id: 'sp-new',
                price: 3000000,
                service: { id: 'svc-new', name: 'Thuê phòng chuẩn', serviceType: 'NORMAL', contractTemplateId: 'tpl-1', requirements: [] },
              },
            ]);
          }
          return Promise.resolve([]);
        }),
      };
      const service = createService(prisma, secureRpc);

      const res = await service.updateContract('provider-1', 'contract-1', {
        services: [{ servicePriceId: 'sp-new', quantity: 1 }],
      });

      expect(res.hasChanges).toBe(true);
      expect(tx.contract.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            terms: {
              deleteMany: {},
              create: [{ termId: 'term-extra', createdAt: expect.any(Date) }],
            },
          }),
        }),
      );
    });

    it('sorts contract terms deterministically across REST detail and PDF renderer input', async () => {
      const unorderedContract = {
        id: 'contract-1',
        providerId: 'provider-1',
        customerId: 'customer-1',
        roomId: null,
        contractNumber: 'HD-2026-0001',
        status: 'DRAFT',
        requireSignature: false,
        startDate: new Date('2026-12-20T00:00:00.000Z'),
        endDate: null,
        createdAt: new Date('2026-12-16T00:00:00.000Z'),
        updatedAt: new Date('2026-12-16T00:00:00.000Z'),
        signedAt: null,
        services: [{ servicePriceId: 'sp-1', quantity: 1 }],
        terms: [
          {
            termId: 'term-b',
            createdAt: new Date('2026-12-16T00:00:02.000Z'),
            term: { id: 'term-b', content: 'Điều 2 (Điều khoản B): Nội dung B' },
          },
          {
            termId: 'term-a',
            createdAt: new Date('2026-12-16T00:00:01.000Z'),
            term: { id: 'term-a', content: 'Điều 1 (Điều khoản A): Nội dung A' },
          },
        ],
        files: [],
      };
      const pdfRenderer = {
        renderContractPdf: jest.fn().mockResolvedValue(Buffer.from('mock-pdf')),
      };
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue(unorderedContract),
        },
        contractTemplate: { findFirst: jest.fn().mockResolvedValue(null) },
        contractFile: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({
            id: 'file-1',
            contractId: 'contract-1',
            pdfUrl: 'data:application/pdf;base64,bW9jay1wZGY=',
            hashContract: 'hash-1',
          }),
        },
      };
      const secureRpc = { send: jest.fn().mockResolvedValue([]) };
      const service = new ProviderContractsService(
        prisma as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        secureRpc as any,
        { get: jest.fn().mockReturnValue(undefined) } as any,
        pdfRenderer as any,
        { emitStatusChanged: jest.fn() } as any,
        { publishLocal: jest.fn() } as any,
        {} as any,
        { validateClauseParameters: jest.fn().mockReturnValue({ isValid: true, errors: [], warnings: [] }) } as any,
      );

      const detail = await service.findOneContract('provider-1', 'contract-1');
      expect(detail.terms?.map((t: any) => t.id)).toEqual(['term-a', 'term-b']);

      await service.findSigningFile('provider-1', 'contract-1');
      expect(pdfRenderer.renderContractPdf).toHaveBeenCalledWith(
        expect.objectContaining({
          terms: [
            { id: 'term-a', content: 'Điều 1 (Điều khoản A): Nội dung A' },
            { id: 'term-b', content: 'Điều 2 (Điều khoản B): Nội dung B' },
          ],
        }),
      );
    });
  });

  describe('roomTypeId and propertyId consistency on lodging contract completion', () => {
    it('rejects updateContract when roomTypeId mismatches service roomTypeId', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'contract-1',
            providerId: 'provider-1',
            contractNumber: 'CTR-001',
            status: 'DRAFT',
            roomId: null,
            services: [],
            terms: [],
            files: [],
          }),
        },
      };
      const secureRpc = {
        send: jest.fn().mockImplementation((_client, pattern) => {
          if (pattern?.cmd === CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER) {
            return Promise.resolve([{
              id: 'room-1',
              status: 'ACTIVE',
              roomTypeId: 'rt-standard',
              propertyId: 'prop-1',
              floorStatus: 'ACTIVE',
              blockStatus: 'ACTIVE',
              propertyStatus: 'ACTIVE',
            }]);
          }
          if (pattern?.cmd === CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER) {
            return Promise.resolve([{
              id: 'sp-1',
              price: 3500000,
              service: {
                id: 'svc-1',
                name: 'Phòng Deluxe',
                roomTypeId: 'rt-deluxe',
                roomType: { id: 'rt-deluxe', typeName: 'Deluxe', propertyId: 'prop-1' },
                requirements: [],
              },
            }]);
          }
          return Promise.resolve([]);
        }),
      };
      const service = createService(prisma, secureRpc);

      await expect(
        service.updateContract(
          'provider-1',
          'contract-1',
          { roomId: 'room-1', services: [{ servicePriceId: 'sp-1', quantity: 1 }] },
          'PROPERTY_MANAGER',
        ),
      ).rejects.toThrow(RpcException);
    });

    it('rejects updateContract when propertyId mismatches service roomType propertyId', async () => {
      const prisma = {
        contract: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'contract-1',
            providerId: 'provider-1',
            contractNumber: 'CTR-001',
            status: 'DRAFT',
            roomId: null,
            services: [],
            terms: [],
            files: [],
          }),
        },
      };
      const secureRpc = {
        send: jest.fn().mockImplementation((_client, pattern) => {
          if (pattern?.cmd === CatalogPatterns.ROOMS_FIND_BY_IDS_FOR_PROVIDER) {
            return Promise.resolve([{
              id: 'room-1',
              status: 'ACTIVE',
              roomTypeId: 'rt-deluxe',
              propertyId: 'prop-other',
              floorStatus: 'ACTIVE',
              blockStatus: 'ACTIVE',
              propertyStatus: 'ACTIVE',
            }]);
          }
          if (pattern?.cmd === CatalogPatterns.SERVICES_PRICES_FIND_FOR_PROVIDER) {
            return Promise.resolve([{
              id: 'sp-1',
              price: 3500000,
              service: {
                id: 'svc-1',
                name: 'Phòng Deluxe',
                roomTypeId: 'rt-deluxe',
                roomType: { id: 'rt-deluxe', typeName: 'Deluxe', propertyId: 'prop-1' },
                requirements: [],
              },
            }]);
          }
          return Promise.resolve([]);
        }),
      };
      const service = createService(prisma, secureRpc);

      await expect(
        service.updateContract(
          'provider-1',
          'contract-1',
          { roomId: 'room-1', services: [{ servicePriceId: 'sp-1', quantity: 1 }] },
          'PROPERTY_MANAGER',
        ),
      ).rejects.toThrow(RpcException);
    });
  });

  describe('handleInvoicePaidEvent renewal signature gate', () => {
    it('blocks renewal contract starting today when signatures are incomplete instead of launching ContractRenewalFinalizationSaga', async () => {
      const todayIso = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());

      const prisma: any = {
        sagaInstance: {},
        outboxMessage: {},
        contract: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'ctr-ren-1',
            providerId: 'prov-1',
            customerId: 'cust-1',
            status: 'PENDING_PAYMENT',
            requireSignature: true,
            startDate: new Date(`${todayIso}T00:00:00.000Z`),
            revision: 3,
            renewedFromContractId: 'ctr-old-1',
            files: [{ id: 'file-1' }],
          }),
          updateMany: jest.fn(),
        },
        $transaction: jest.fn((cb: any) => cb(prisma)),
      };
      const secureRpc = {
        send: jest.fn().mockResolvedValue({ providerSigned: true, customerSigned: false }),
      };
      const outboxService = { publishLocal: jest.fn().mockResolvedValue({ id: 'out-1' }) };
      const inboxService = {
        claim: jest.fn().mockResolvedValue(true),
        markProcessed: jest.fn().mockResolvedValue(undefined),
        markFailed: jest.fn().mockResolvedValue(undefined),
      };
      const sagaOrchestrator = {
        startContractRenewalFinalizationSaga: jest.fn(),
      };

      const service = new ProviderContractsService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        secureRpc as any,
        {} as any,
        { renderContractPdf: jest.fn() } as any,
        { emitStatusChanged: jest.fn() } as any,
        outboxService as any,
        inboxService as any,
        { validateClauseParameters: jest.fn().mockReturnValue({ isValid: true, errors: [], warnings: [] }) } as any,
        undefined,
        undefined,
        undefined,
        sagaOrchestrator as any,
      );

      await service.handleInvoicePaidEvent({
        id: 'evt-paid-ren-1',
        specVersion: '1.0',
        eventType: 'billing.invoice_paid.v1',
        source: 'servicehub.billing',
        aggregateType: 'Invoice',
        aggregateId: 'inv-ren-1',
        aggregateRevision: 2,
        subject: 'inv-ren-1',
        orderingKey: 'ctr-ren-1',
        occurredAt: new Date().toISOString(),
        payload: {
          contractId: 'ctr-ren-1',
          invoiceId: 'inv-ren-1',
          requiredPaymentsComplete: true,
        },
      });

      expect(sagaOrchestrator.startContractRenewalFinalizationSaga).not.toHaveBeenCalled();
      expect(prisma.contract.updateMany).not.toHaveBeenCalled();
      expect(outboxService.publishLocal).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({
          eventType: 'contract.activation_failed.v1',
          aggregateId: 'ctr-ren-1',
        }),
      );
      expect(inboxService.markProcessed).toHaveBeenCalled();
    });
  });
});