import { BillingMaintenanceWorker } from './billing-maintenance.worker';
import { BillingEventPatterns, ProviderContractPatterns } from '@app/common';

describe('BillingMaintenanceWorker', () => {
  let worker: BillingMaintenanceWorker;
  let prisma: any;
  let retentionService: any;
  let outboxService: any;
  let secureRpc: any;
  let contractClient: any;

  beforeEach(() => {
    prisma = {
      invoice: {
        findMany: jest.fn(),
        aggregate: jest.fn().mockResolvedValue({ _max: { requiredPaymentCount: 1 } }),
        count: jest.fn().mockResolvedValue(1),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn((cb) => cb(prisma)),
    };
    retentionService = {
      purgeOldRecords: jest.fn().mockResolvedValue({ purgedOutbox: 5, purgedInbox: 3 }),
    };
    outboxService = {
      publishLocal: jest.fn().mockResolvedValue(undefined),
    };
    secureRpc = {
      send: jest.fn(),
    };
    contractClient = {};

    worker = new BillingMaintenanceWorker(
      prisma,
      retentionService,
      outboxService,
      secureRpc,
      contractClient,
    );
  });

  afterEach(() => {
    worker.onModuleDestroy();
  });

  describe('checkAndPurge', () => {
    it('calls retention service purge when hour is 2 AM and not yet purged today', async () => {
      // Mock Date to 2:30 AM
      const realDate = global.Date;
      const mockNow = new Date('2026-11-07T02:30:00.000Z');
      jest.spyOn(mockNow, 'getHours').mockReturnValue(2);
      global.Date = jest.fn(() => mockNow) as any;
      global.Date.now = jest.fn(() => mockNow.getTime());

      await worker.checkAndPurge();

      expect(retentionService.purgeOldRecords).toHaveBeenCalledWith(prisma, {
        olderThanDays: 7,
        batchSize: 1000,
      });

      // Second run on same day should skip
      await worker.checkAndPurge();
      expect(retentionService.purgeOldRecords).toHaveBeenCalledTimes(1);

      global.Date = realDate;
    });

    it('skips purge when hour is not 2 AM', async () => {
      const realDate = global.Date;
      const mockNow = new Date('2026-11-07T14:30:00.000Z');
      jest.spyOn(mockNow, 'getHours').mockReturnValue(14);
      global.Date = jest.fn(() => mockNow) as any;

      await worker.checkAndPurge();

      expect(retentionService.purgeOldRecords).not.toHaveBeenCalled();
      global.Date = realDate;
    });
  });

  describe('reconcileStaleInvoices', () => {
    it('re-publishes INVOICE_PAID event when contract is still PENDING_PAYMENT after 15m', async () => {
      const staleInvoice = {
        id: 'inv-1',
        invoiceNumber: 'INV-1001',
        contractId: 'ctr-1',
        providerId: 'prv-1',
        customerId: 'cus-1',
        total: 5000000,
        revision: 1,
        updatedAt: new Date('2026-11-07T03:00:00.000Z'),
      };

      prisma.invoice.findMany
        .mockResolvedValueOnce([staleInvoice])
        .mockResolvedValueOnce([
          { payments: [{ paidAt: new Date('2026-11-07T02:15:00.000Z') }] },
        ]);
      secureRpc.send.mockResolvedValueOnce({
        id: 'ctr-1',
        contractNumber: 'HD-2026-0001',
        status: 'PENDING_PAYMENT',
        signedAt: new Date('2026-11-07T02:00:00.000Z'),
      });

      await worker.reconcileStaleInvoices();

      expect(secureRpc.send).toHaveBeenCalledWith(
        contractClient,
        { cmd: ProviderContractPatterns.FIND_ONE },
        { providerId: 'prv-1', contractId: 'ctr-1' },
        5000,
      );

      expect(outboxService.publishLocal).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          aggregateId: 'inv-1',
          aggregateRevision: 2,
          eventType: BillingEventPatterns.INVOICE_PAID,
          payload: expect.objectContaining({
            reconciled: true,
          }),
        }),
      );
    });

    it('does not re-publish when contract is already ACTIVE', async () => {
      const staleInvoice = {
        id: 'inv-2',
        contractId: 'ctr-2',
        providerId: 'prv-1',
        total: 3000000,
        revision: 1,
      };

      prisma.invoice.findMany.mockResolvedValueOnce([staleInvoice]);
      secureRpc.send.mockResolvedValueOnce({
        id: 'ctr-2',
        status: 'ACTIVE',
      });

      await worker.reconcileStaleInvoices();

      expect(outboxService.publishLocal).not.toHaveBeenCalled();
    });

    it('paginates using cursor when first batch equals BATCH_SIZE (P-7)', async () => {
      const batch1 = Array.from({ length: 50 }, (_, i) => ({
        id: `inv-batch1-${i}`,
        contractId: `ctr-batch1-${i}`,
        providerId: 'prv-1',
        total: 1000000,
        revision: 1,
        updatedAt: new Date('2026-11-07T03:00:00.000Z'),
      }));
      const batch2 = [{
        id: 'inv-batch2-0',
        contractId: 'ctr-batch2-0',
        providerId: 'prv-1',
        total: 1000000,
        revision: 1,
        updatedAt: new Date('2026-11-07T03:00:00.000Z'),
      }];

      prisma.invoice.findMany
        .mockResolvedValueOnce(batch1)
        .mockResolvedValueOnce(batch2);

      secureRpc.send.mockResolvedValue({
        id: 'ctr-active',
        status: 'ACTIVE',
      });

      await worker.reconcileStaleInvoices();

      expect(prisma.invoice.findMany).toHaveBeenCalledTimes(2);
      expect(prisma.invoice.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
        skip: 1,
        cursor: { id: 'inv-batch1-49' },
      }));
    });

    it('caches contract lookups per contractId within a single reconciliation run', async () => {
      const invoices = [
        {
          id: 'inv-dup-1',
          contractId: 'ctr-shared',
          providerId: 'prv-1',
          total: 1000000,
          revision: 1,
          updatedAt: new Date('2026-11-07T03:00:00.000Z'),
        },
        {
          id: 'inv-dup-2',
          contractId: 'ctr-shared',
          providerId: 'prv-1',
          total: 2000000,
          revision: 1,
          updatedAt: new Date('2026-11-07T03:00:00.000Z'),
        },
      ];

      prisma.invoice.findMany.mockResolvedValueOnce(invoices);
      secureRpc.send.mockResolvedValueOnce({
        id: 'ctr-shared',
        status: 'ACTIVE',
      });

      await worker.reconcileStaleInvoices();

      expect(secureRpc.send).toHaveBeenCalledTimes(1);
    });
  });

  describe('markOverdueInvoices', () => {
    it('marks invoice as OVERDUE and publishes event when past paymentDueDays from contract', async () => {
      const pastDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000); // 10 days ago
      const unpaidInvoice = {
        id: 'inv-overdue-1',
        invoiceNumber: 'INV-2026-001',
        contractId: 'ctr-1',
        providerId: 'prv-1',
        customerId: 'cus-1',
        total: 2500000,
        status: 'UNPAID',
        revision: 1,
        createdAt: pastDate,
      };

      prisma.invoice.findMany.mockResolvedValueOnce([unpaidInvoice]);
      secureRpc.send.mockResolvedValueOnce({
        id: 'ctr-1',
        termsParameters: {
          paymentDueDays: 7,
        },
      });

      await worker.markOverdueInvoices();

      expect(secureRpc.send).toHaveBeenCalledWith(
        contractClient,
        { cmd: ProviderContractPatterns.FIND_ONE },
        { providerId: 'prv-1', contractId: 'ctr-1' },
        5000,
      );

      expect(prisma.invoice.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'inv-overdue-1', status: 'UNPAID' },
          data: expect.objectContaining({
            status: 'OVERDUE',
            revision: 2,
          }),
        }),
      );

      expect(outboxService.publishLocal).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          aggregateType: 'Invoice',
          aggregateId: 'inv-overdue-1',
          aggregateRevision: 2,
          eventType: BillingEventPatterns.INVOICE_MARKED_OVERDUE,
          payload: expect.objectContaining({
            invoiceId: 'inv-overdue-1',
            invoiceNumber: 'INV-2026-001',
            paymentDueDays: 7,
            total: 2500000,
          }),
        }),
      );
    });

    it('uses fallback 5 days when contract has no termsParameters or RPC fails', async () => {
      const pastDate = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000); // 6 days ago (over 5 days)
      const unpaidInvoice = {
        id: 'inv-fallback-1',
        invoiceNumber: 'INV-2026-002',
        contractId: 'ctr-no-terms',
        providerId: 'prv-1',
        customerId: 'cus-1',
        total: 1500000,
        status: 'UNPAID',
        revision: 1,
        createdAt: pastDate,
      };

      prisma.invoice.findMany.mockResolvedValueOnce([unpaidInvoice]);
      secureRpc.send.mockRejectedValueOnce(new Error('RPC Timeout'));

      await worker.markOverdueInvoices();

      expect(prisma.invoice.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'inv-fallback-1', status: 'UNPAID' },
          data: expect.objectContaining({
            status: 'OVERDUE',
          }),
        }),
      );
    });

    it('skips outbox publish when invoice status already changed concurrently (e.g. PAID)', async () => {
      const pastDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      prisma.invoice.findMany.mockResolvedValueOnce([{
        id: 'inv-paid-race-1',
        invoiceNumber: 'INV-2026-004',
        contractId: null,
        providerId: 'prv-1',
        customerId: 'cus-1',
        total: 1000000,
        status: 'UNPAID',
        revision: 1,
        createdAt: pastDate,
      }]);
      prisma.invoice.updateMany.mockResolvedValueOnce({ count: 0 });

      await worker.markOverdueInvoices();

      expect(outboxService.publishLocal).not.toHaveBeenCalled();
    });

    it('does NOT mark invoice OVERDUE when still within payment due period', async () => {
      const recentDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000); // 2 days ago (within 5 days)
      const freshInvoice = {
        id: 'inv-fresh-1',
        invoiceNumber: 'INV-2026-003',
        contractId: 'ctr-1',
        providerId: 'prv-1',
        customerId: 'cus-1',
        total: 1000000,
        status: 'UNPAID',
        revision: 1,
        createdAt: recentDate,
      };

      prisma.invoice.findMany.mockResolvedValueOnce([freshInvoice]);
      secureRpc.send.mockResolvedValueOnce({
        id: 'ctr-1',
        termsParameters: {
          paymentDueDays: 5,
        },
      });

      await worker.markOverdueInvoices();

      expect(prisma.invoice.updateMany).not.toHaveBeenCalled();
      expect(outboxService.publishLocal).not.toHaveBeenCalled();
    });
  });

  describe('CQRS Projection reads & RefundReservation.UNKNOWN PayOS reconciliation', () => {
    it('prefers BillingContractProjection when COMPLETED instead of calling CONTRACT_SERVICE RPC', async () => {
      const pastDate = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      prisma.invoice.findMany.mockResolvedValueOnce([
        {
          id: 'inv-proj-1',
          invoiceNumber: 'INV-PROJ-01',
          contractId: 'ctr-proj-1',
          providerId: 'prv-1',
          customerId: 'cus-1',
          total: 500000,
          status: 'UNPAID',
          revision: 1,
          createdAt: pastDate,
        },
      ]);

      const mockProjection: any = {
        isProjectionReady: jest.fn().mockResolvedValue(true),
        getContractsByIdsFromProjection: jest.fn().mockResolvedValue({
          data: {
            'ctr-proj-1': {
              id: 'ctr-proj-1',
              status: 'ACTIVE',
              termsParameters: { paymentDueDays: 5 },
            },
          },
        }),
      };
      const projWorker = new BillingMaintenanceWorker(
        prisma,
        retentionService,
        outboxService,
        secureRpc,
        contractClient,
        undefined,
        mockProjection,
      );

      await projWorker.markOverdueInvoices();

      expect(mockProjection.getContractsByIdsFromProjection).toHaveBeenCalledWith('prv-1', [
        'ctr-proj-1',
      ]);
      expect(secureRpc.send).not.toHaveBeenCalled();
      expect(prisma.invoice.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'inv-proj-1', status: 'UNPAID' },
          data: expect.objectContaining({ status: 'OVERDUE' }),
        }),
      );
      projWorker.onModuleDestroy();
    });

    it('reconcileUnknownRefundReservations triggers RefundReservationService PayOS inquiry', async () => {
      const refundMock: any = {
        reconcileUnknownRefundReservationsWithPayOS: jest
          .fn()
          .mockResolvedValue({ checked: 2, committed: 1, released: 1 }),
      };
      const refundWorker = new BillingMaintenanceWorker(
        prisma,
        retentionService,
        outboxService,
        secureRpc,
        contractClient,
        undefined,
        undefined,
        refundMock,
      );

      const summary = await refundWorker.reconcileUnknownRefundReservations();
      expect(summary).toEqual({ checked: 2, committed: 1, released: 1 });
      expect(refundMock.reconcileUnknownRefundReservationsWithPayOS).toHaveBeenCalledTimes(1);
      refundWorker.onModuleDestroy();
    });
  });
});

