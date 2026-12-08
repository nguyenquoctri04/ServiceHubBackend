import { NotificationPatterns } from '@app/common';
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
        { send: jest.fn().mockResolvedValue([]) } as any,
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
});