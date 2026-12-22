import { BillingEventPatterns, ContractEventPatterns } from '@app/common';
import { BillingDomainEventsConsumer } from './billing-domain-events.consumer';
import { InvoicesService } from './invoices.service';
import { RecurringInvoiceWorker } from './recurring-invoice.worker';
import { CustomerPaymentsService } from '../payments/customer.payments.service';
import { PayoutsService } from '../payouts/payouts.service';

describe('Billing Financial & Payment Audit Fixes', () => {
  describe('CustomerPaymentsService.markInvoicePaidInTransaction', () => {
    it('does not crash when ONE_TIME contract has endDate = null and schedules payout from paidAt', async () => {
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        payment: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'pay-open-1',
            invoiceId: 'inv-open-1',
            paymentLinkId: 'link-open-1',
            paidAt: null,
            invoice: {
              id: 'inv-open-1',
              invoiceNumber: 'HDTT-202612-00010',
              contractId: 'ctr-open-1',
              customerId: 'cust-1',
              providerId: 'prov-1',
              billingPeriodId: null,
              purpose: 'CONTRACT_PREPAYMENT',
              status: 'UNPAID',
              revision: 1,
              total: 500_000,
            },
          }),
          update: jest.fn().mockResolvedValue({}),
        },
        invoice: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          aggregate: jest.fn().mockResolvedValue({ _max: { requiredPaymentCount: 1 } }),
          count: jest.fn().mockResolvedValue(1),
          findMany: jest.fn().mockResolvedValue([
            { payments: [{ paidAt: new Date('2026-12-22T08:00:00.000Z') }] },
          ]),
        },
        ledger: {
          upsert: jest.fn().mockResolvedValue({}),
        },
        settlementPlan: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'sp-open-1' }),
        },
      };

      const prisma: any = {
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      const outboxService: any = { publishLocal: jest.fn().mockResolvedValue({ id: 'ob-1' }) };
      const service = new CustomerPaymentsService(
        prisma,
        {} as any,
        {} as any,
        outboxService,
        {} as any,
        {} as any,
        {} as any,
        { send: jest.fn() } as any,
      );
      service.onModuleDestroy();

      const paidAt = new Date('2026-12-22T08:00:00.000Z');
      const transitioned = await service.markInvoicePaidInTransaction(
        tx,
        'inv-open-1',
        'link-open-1',
        paidAt,
        500_000,
        {
          id: 'ctr-open-1',
          service: { billingRule: { billingFrequency: 'ONE_TIME' } },
          contract: { startDate: '2026-12-22', endDate: null },
        },
      );

      expect(transitioned).toBe(true);
      expect(tx.invoice.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: { not: 'CANCELLED' } }),
        }),
      );
      expect(tx.settlementPlan.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            invoiceId: 'inv-open-1',
            paymentKind: 'ONE_TIME',
            contractEndAt: null,
          }),
        }),
      );
    });
  });

  describe('PayoutsService.finalizeContractRenewal', () => {
    it('ignores soft-voided CANCELLED invoices on previousContractId so renewal activates cleanly', async () => {
      const prisma: any = {
        invoice: {
          findMany: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
        },
      };
      const service = new PayoutsService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { send: jest.fn() } as any,
      );

      const res = await service.finalizeContractRenewal({
        renewalContractId: 'ctr-new',
        previousContractId: 'ctr-old',
      });

      expect(res).toEqual({ canActivate: true, cancelled: false });
      expect(prisma.invoice.count).toHaveBeenCalledWith({
        where: {
          contractId: 'ctr-old',
          status: { notIn: ['PAID', 'CANCELLED'] },
        },
      });
    });

    it('skips creating platform PayOS refund ledger when paid renewal upfront invoice was collected via CASH', async () => {
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        invoice: {
          count: jest.fn().mockResolvedValue(1),
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'inv-cash-1',
              customerId: 'cust-1',
              providerId: 'prov-1',
              purpose: 'CONTRACT_PREPAYMENT',
              settlementPlan: null,
              payments: [{ paymentMethod: 'CASH' }],
            },
          ]),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        ledger: {
          findUnique: jest.fn().mockResolvedValue(null),
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn(),
        },
        settlementPlan: {
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
      };
      const prisma: any = {
        invoice: {
          findMany: jest.fn().mockResolvedValue([
            { id: 'inv-cash-1', status: 'PAID', purpose: 'CONTRACT_PREPAYMENT', customerId: 'cust-1' },
          ]),
          count: jest.fn().mockResolvedValue(1),
        },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      const secureRpc = { send: jest.fn().mockResolvedValue({ bin: null, accountNumber: null }) };
      const service = new PayoutsService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        secureRpc as any,
      );

      const res = await service.finalizeContractRenewal({
        renewalContractId: 'ctr-new',
        previousContractId: 'ctr-old',
      });

      expect(res.canActivate).toBe(false);
      expect(res.cancelled).toBe(true);
      expect(tx.ledger.create).not.toHaveBeenCalled();
    });
  });

  describe('InvoicesService', () => {
    it('excludes CANCELLED invoices when checking contract invoice settlement status', async () => {
      const prisma: any = {
        invoice: {
          count: jest
            .fn()
            .mockResolvedValueOnce(2) // total non-cancelled
            .mockResolvedValueOnce(2) // paid
            .mockResolvedValueOnce(0), // unpaid/overdue
        },
      };
      const service = new InvoicesService(
        prisma,
        { publishLocal: jest.fn() } as any,
        { claim: jest.fn(), markProcessed: jest.fn(), markFailed: jest.fn() } as any,
      );

      const status = await service.getContractInvoiceSettlementStatus('ctr-1');
      expect(status.isSettled).toBe(true);
      expect(prisma.invoice.count).toHaveBeenNthCalledWith(1, {
        where: { contractId: 'ctr-1', status: { not: 'CANCELLED' } },
      });
    });

    it('skips creating PayOS refund ledger on contract cancellation when upfront invoice was paid via CASH', async () => {
      const tx: any = {
        invoice: {
          findMany: jest
            .fn()
            .mockResolvedValueOnce([]) // unpaid to void
            .mockResolvedValueOnce([
              {
                id: 'inv-upfront-cash',
                providerId: 'prov-1',
                customerId: 'cust-1',
                purpose: 'CONTRACT_PREPAYMENT',
                payments: [{ paymentMethod: 'CASH' }],
              },
            ]),
        },
        ledger: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn(),
        },
      };
      const prisma: any = {
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      const inboxService = {
        claim: jest.fn().mockResolvedValue(true),
        markProcessed: jest.fn().mockResolvedValue(undefined),
        markFailed: jest.fn().mockResolvedValue(undefined),
      };
      const service = new InvoicesService(
        prisma,
        { publishLocal: jest.fn() } as any,
        inboxService as any,
      );

      await service.handleContractCancelledEvent({
        id: 'evt-cancel-1',
        specVersion: '1.0',
        eventType: ContractEventPatterns.CANCELLED,
        source: 'servicehub.contract',
        aggregateType: 'Contract',
        aggregateId: 'ctr-1',
        aggregateRevision: 2,
        subject: 'ctr-1',
        orderingKey: 'ctr-1',
        occurredAt: new Date().toISOString(),
        payload: { contractId: 'ctr-1', cancellationInitiator: 'CUSTOMER' },
      });

      expect(tx.ledger.create).not.toHaveBeenCalled();
      expect(inboxService.markProcessed).toHaveBeenCalled();
    });
  });

  describe('BillingDomainEventsConsumer', () => {
    it('does not write phantom SUCCEEDED INCOME or REFUND ledgers on escrow/warranty release notifications', async () => {
      const prisma: any = {
        ledger: { create: jest.fn() },
      };
      const inboxService = {
        claim: jest.fn().mockResolvedValue(true),
        markProcessed: jest.fn().mockResolvedValue(undefined),
        markFailed: jest.fn().mockResolvedValue(undefined),
      };
      const consumer = new BillingDomainEventsConsumer(
        prisma,
        inboxService as any,
        { publishLocal: jest.fn() } as any,
      );

      await consumer.handleEscrowOrWarrantyRelease({
        id: 'evt-war-1',
        specVersion: '1.0',
        eventType: BillingEventPatterns.WARRANTY_DEPOSIT_RELEASED,
        source: 'servicehub.contract',
        aggregateType: 'Contract',
        aggregateId: 'ctr-1',
        aggregateRevision: 3,
        subject: 'ctr-1',
        orderingKey: 'ctr-1',
        occurredAt: new Date().toISOString(),
        payload: {
          contractId: 'ctr-1',
          providerId: 'prov-1',
          retainedDepositAmount: 1_000_000,
        },
      });

      expect(prisma.ledger.create).not.toHaveBeenCalled();
      expect(inboxService.markProcessed).toHaveBeenCalled();
    });

    it('creates one idempotent deposit refund ledger for DEPOSIT_REFUND_REQUESTED and skips if CONTRACT_SETTLEMENT exists', async () => {
      const prisma: any = {
        invoice: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(null) // no CONTRACT_SETTLEMENT
            .mockResolvedValueOnce({ id: 'inv-dep-1', providerId: 'prov-1', customerId: 'cust-1' }) // paid CONTRACT_DEPOSIT
            .mockResolvedValueOnce({ id: 'inv-set-1' }), // 2nd call has CONTRACT_SETTLEMENT
        },
        ledger: {
          findFirst: jest.fn().mockResolvedValue(null),
          aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 2_000_000 } }),
          upsert: jest.fn().mockResolvedValue({ id: 'ref-1' }),
        },
      };
      const inboxService = {
        claim: jest.fn().mockResolvedValue(true),
        markProcessed: jest.fn().mockResolvedValue(undefined),
        markFailed: jest.fn().mockResolvedValue(undefined),
      };
      const consumer = new BillingDomainEventsConsumer(
        prisma,
        inboxService as any,
        { publishLocal: jest.fn() } as any,
      );

      await consumer.handleDepositRefundRequested({
        id: 'evt-dep-ref-1',
        specVersion: '1.0',
        eventType: BillingEventPatterns.DEPOSIT_REFUND_REQUESTED,
        source: 'servicehub.contract',
        aggregateType: 'Contract',
        aggregateId: 'ctr-1',
        aggregateRevision: 4,
        subject: 'ctr-1',
        orderingKey: 'ctr-1',
        occurredAt: new Date().toISOString(),
        payload: {
          contractId: 'ctr-1',
          providerId: 'prov-1',
          customerId: 'cust-1',
          depositAmount: 2_000_000,
        },
      });

      expect(prisma.ledger.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { referenceId: 'CONTRACT_DEPOSIT_REFUND:ctr-1' },
          create: expect.objectContaining({
            type: 'REFUND',
            amount: 2_000_000,
            status: 'PENDING',
          }),
        }),
      );

      await consumer.handleDepositRefundRequested({
        id: 'evt-dep-ref-2',
        specVersion: '1.0',
        eventType: BillingEventPatterns.DEPOSIT_REFUND_REQUESTED,
        source: 'servicehub.contract',
        aggregateType: 'Contract',
        aggregateId: 'ctr-2',
        aggregateRevision: 4,
        subject: 'ctr-2',
        orderingKey: 'ctr-2',
        occurredAt: new Date().toISOString(),
        payload: {
          contractId: 'ctr-2',
          providerId: 'prov-1',
          customerId: 'cust-1',
          depositAmount: 2_000_000,
        },
      });

      expect(prisma.ledger.upsert).toHaveBeenCalledTimes(1);
      expect(inboxService.markProcessed).toHaveBeenCalledTimes(2);
    });
  });

  describe('RecurringInvoiceWorker metered usage default', () => {
    it('uses actual MeterReading delta instead of synthetic 1-unit test data by default', async () => {
      const tx: any = {
        invoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
        invoice: {
          create: jest.fn().mockImplementation(async ({ data }: any) => ({
            id: 'inv-met-1',
            contractId: data.contractId,
            providerId: data.providerId,
            customerId: data.customerId,
            purpose: data.purpose,
            status: data.status,
            total: data.total,
            revision: data.revision,
          })),
        },
      };
      const prisma: any = {
        recurringInvoiceRun: {
          create: jest.fn().mockResolvedValue({ id: 'run-met-1' }),
          update: jest.fn().mockResolvedValue({ id: 'run-met-1' }),
        },
        invoice: { findMany: jest.fn().mockResolvedValue([]) },
        serviceUsage: {
          findMany: jest.fn().mockResolvedValue([
            {
              startReading: {
                value: 100,
                status: 'VALID',
                meterId: 'm-1',
                contractId: 'ctr-met-1',
                roomId: 'room-1',
                meter: { serviceId: 'svc-elec' },
              },
              endReading: {
                value: 225.5,
                status: 'VALID',
                meterId: 'm-1',
                contractId: 'ctr-met-1',
                roomId: 'room-1',
                meter: { serviceId: 'svc-elec' },
              },
            },
          ]),
        },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      const secureRpc = {
        send: jest.fn().mockImplementation(async (_client, pattern) => {
          if (String(pattern?.cmd).includes('due')) {
            return [
              {
                contractId: 'ctr-met-1',
                contractNumber: 'HD-MET-1',
                customerId: 'cust-1',
                providerId: 'prov-1',
                roomId: 'room-1',
                billingPeriod: {
                  id: 'p-curr',
                  periodStart: '2026-12-01T00:00:00.000Z',
                  periodEnd: '2026-12-31T23:59:59.000Z',
                },
                previousBillingPeriod: {
                  id: 'p-prev',
                  periodStart: '2026-11-01T00:00:00.000Z',
                  periodEnd: '2026-11-30T23:59:59.000Z',
                },
                services: [{ servicePriceId: 'sp-elec', isPrimary: false, quantity: 1 }],
              },
            ];
          }
          return [
            {
              servicePriceId: 'sp-elec',
              price: 3501,
              unit: 'kWh',
              tiers: [],
              service: {
                id: 'svc-elec',
                name: 'Điện sinh hoạt',
                billingRule: {
                  billingFrequency: 'RECURRING',
                  calculationMethod: 'METERED',
                  usageSource: true,
                },
              },
            },
          ];
        }),
      };

      const worker = new RecurringInvoiceWorker(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        secureRpc as any,
      );

      const summary = await worker.run();
      expect(summary.created).toBe(1);
      const createdData = tx.invoice.create.mock.calls[0][0].data;
      // 125.5 kWh * 3501 = 439375.5 -> HALF_UP = 439376 (+0.5 adjustment line)
      expect(createdData.total).toBe(439376);
      expect(createdData.items.create[0]).toMatchObject({
        servicePriceId: 'sp-elec',
        quantity: 125.5,
        unitPrice: 3501,
        amount: 439375.5,
      });
      expect(createdData.items.create[1]).toMatchObject({
        servicePriceId: null,
        unit: 'Điều chỉnh làm tròn VNĐ',
        amount: 0.5,
      });
    });
  });
});
