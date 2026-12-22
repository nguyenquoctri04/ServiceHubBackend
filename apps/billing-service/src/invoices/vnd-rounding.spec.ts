import { RpcException } from '@nestjs/microservices';
import { CustomerInvoicesService } from './customer.invoices.service';
import { RecurringInvoiceWorker } from './recurring-invoice.worker';
import {
  VND_ROUNDING_ADJUSTMENT_UNIT,
  finalizeVndInvoiceLines,
  isVndRoundingAdjustmentLine,
  roundVndAmount,
  roundVndHalfUp,
} from './vnd-rounding.util';

describe('VND transparent invoice rounding (Cach 1)', () => {
  describe('vnd-rounding.util', () => {
    it('rounds positive subtotals HALF_UP and adds a positive adjustment line while preserving original unitPrice', () => {
      const result = finalizeVndInvoiceLines([
        {
          servicePriceId: 'sp-elec',
          quantity: 12.55,
          unit: 'kWh',
          unitPrice: 3501,
          amount: 12.55 * 3501, // 43937.55
        },
      ]);

      expect(result.rawSubtotal).toBe(43937.55);
      expect(result.total).toBe(43938);
      expect(result.roundingDelta).toBe(0.45);
      expect(result.lines).toEqual([
        {
          servicePriceId: 'sp-elec',
          quantity: 12.55,
          unit: 'kWh',
          unitPrice: 3501,
          amount: 43937.55,
        },
        {
          servicePriceId: null,
          quantity: 1,
          unit: VND_ROUNDING_ADJUSTMENT_UNIT,
          unitPrice: 0.45,
          amount: 0.45,
        },
      ]);
      const sum = roundVndAmount(
        result.lines.reduce((acc, line) => acc + line.amount, 0),
      );
      expect(sum).toBe(result.total);
    });

    it('rounds exact .50 boundaries UP (HALF_UP)', () => {
      expect(roundVndHalfUp(43937.5)).toBe(43938);
      expect(roundVndHalfUp(1000.5)).toBe(1001);
      expect(roundVndHalfUp(1000.49)).toBe(1000);
    });

    it('emits a negative adjustment line when decimal total rounds down', () => {
      const result = finalizeVndInvoiceLines([
        {
          servicePriceId: 'sp-water',
          quantity: 12.55,
          unit: 'm3',
          unitPrice: 3500.03,
          amount: 12.55 * 3500.03, // 43925.3765 -> 43925.38
        },
      ]);

      expect(result.rawSubtotal).toBe(43925.38);
      expect(result.total).toBe(43925);
      expect(result.roundingDelta).toBe(-0.38);
      expect(result.lines).toHaveLength(2);
      expect(result.lines[0].unitPrice).toBe(3500.03);
      expect(isVndRoundingAdjustmentLine(result.lines[1])).toBe(true);
      expect(result.lines[1]).toEqual({
        servicePriceId: null,
        quantity: 1,
        unit: VND_ROUNDING_ADJUSTMENT_UNIT,
        unitPrice: -0.38,
        amount: -0.38,
      });
      const sum = roundVndAmount(
        result.lines.reduce((acc, line) => acc + line.amount, 0),
      );
      expect(sum).toBe(result.total);
    });

    it('does not add any adjustment line when rawSubtotal is already an integer VND amount', () => {
      const result = finalizeVndInvoiceLines([
        {
          servicePriceId: 'sp-room',
          quantity: 1,
          unit: 'Tháng',
          unitPrice: 1400000,
          amount: 1400000,
        },
      ]);

      expect(result.rawSubtotal).toBe(1400000);
      expect(result.total).toBe(1400000);
      expect(result.roundingDelta).toBe(0);
      expect(result.lines).toHaveLength(1);
    });
  });

  describe('RecurringInvoiceWorker', () => {
    it('keeps original unitPrice on recurring invoice lines and emits a separate VND rounding adjustment line', async () => {
      const createdInvoices: any[] = [];
      const tx = {
        invoiceItem: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        invoice: {
          create: jest.fn().mockImplementation(async ({ data }: any) => {
            createdInvoices.push(data);
            return {
              id: 'inv-rec-1',
              contractId: data.contractId,
              providerId: data.providerId,
              customerId: data.customerId,
              purpose: data.purpose,
              status: data.status,
              total: data.total,
              revision: data.revision,
            };
          }),
        },
      };

      const prisma = {
        recurringInvoiceRun: {
          create: jest.fn().mockResolvedValue({ id: 'run-1' }),
          update: jest.fn().mockResolvedValue({ id: 'run-1' }),
        },
        invoice: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        $transaction: jest.fn((cb: (client: typeof tx) => unknown) => cb(tx)),
      };

      const secureRpc = {
        send: jest.fn().mockImplementation(async (_client, pattern) => {
          if (String(pattern?.cmd).includes('due')) {
            return [
              {
                contractId: 'contract-1',
                contractNumber: 'HD-001',
                customerId: 'customer-1',
                providerId: 'provider-1',
                billingPeriod: {
                  id: 'period-1',
                  periodStart: '2026-12-01T00:00:00.000Z',
                  periodEnd: '2026-12-31T23:59:59.000Z',
                },
                services: [
                  {
                    servicePriceId: 'sp-qty',
                    isPrimary: true,
                    quantity: 12.55,
                  },
                ],
              },
            ];
          }
          return [
            {
              servicePriceId: 'sp-qty',
              price: 3501,
              unit: 'kWh',
              tiers: [],
              service: {
                id: 'svc-1',
                name: 'Điện phụ trợ',
                billingRule: {
                  billingFrequency: 'RECURRING',
                  calculationMethod: 'QUANTITY',
                  usageSource: false,
                },
              },
            },
          ];
        }),
      };

      const worker = new RecurringInvoiceWorker(
        prisma as any,
        {} as any,
        {} as any,
        {} as any,
        secureRpc as any,
      );

      const summary = await worker.run();
      expect(summary.created).toBe(1);
      expect(createdInvoices).toHaveLength(1);
      expect(createdInvoices[0].total).toBe(43938);
      expect(createdInvoices[0].items.create).toHaveLength(2);
      expect(createdInvoices[0].items.create[0]).toMatchObject({
        servicePriceId: 'sp-qty',
        quantity: 12.55,
        unit: 'kWh',
        unitPrice: 3501,
        amount: 43937.55,
      });
      expect(createdInvoices[0].items.create[1]).toMatchObject({
        servicePriceId: null,
        quantity: 1,
        unit: VND_ROUNDING_ADJUSTMENT_UNIT,
        unitPrice: 0.45,
        amount: 0.45,
      });
    });
  });

  describe('CustomerInvoicesService', () => {
    const makeCustomerInvoicesService = (overrides?: {
      invoiceFindFirst?: any;
      tx?: any;
    }) => {
      const tx = overrides?.tx ?? {
        $queryRaw: jest.fn().mockResolvedValue([]),
        invoice: {
          findFirst: jest.fn().mockResolvedValue(overrides?.invoiceFindFirst ?? null),
          create: jest.fn().mockImplementation(async ({ data }: any) => ({
            id: 'inv-pre-1',
            status: data.status,
            contractId: data.contractId,
            providerId: data.providerId,
            customerId: data.customerId,
            purpose: data.purpose,
            total: data.total,
            revision: 1,
          })),
        },
        payment: {
          create: jest.fn().mockResolvedValue({ id: 'pay-1' }),
          update: jest.fn().mockResolvedValue({ id: 'pay-1' }),
        },
      };

      const prisma = {
        invoice: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: tx.invoice.create,
        },
        $transaction: jest.fn((cb: (client: typeof tx) => unknown) => cb(tx)),
      };

      const payOS = {
        createPaymentLink: jest.fn().mockResolvedValue({
          paymentLinkId: 'pl-1',
          qrCode: 'qr-data',
          checkoutUrl: 'https://pay.payos.vn/web/pl-1',
        }),
        getPaymentLinkStatus: jest.fn(),
      };

      const customerPayments = {
        scheduleReconciliation: jest.fn().mockResolvedValue(undefined),
        removeReconciliation: jest.fn().mockResolvedValue(undefined),
        getPaymentLinkData: jest.fn().mockResolvedValue(null),
      };

      const secureRpc = {
        send: jest.fn().mockImplementation(async (_client, pattern) => {
          if (String(pattern?.cmd).includes('CUSTOMER_INFORMATION')) {
            return {
              personalInfo: { fullName: 'Nguyen Van A', permanentAddress: 'Ha Noi' },
              contactInfo: { email: 'a@example.com' },
            };
          }
          return [
            {
              servicePriceId: 'sp-1',
              service: { name: 'Nuoc sinh hoat' },
            },
          ];
        }),
      };

      const configService = {
        get: jest.fn((key: string) =>
          key === 'PAYOS_RETURN_URL'
            ? 'https://example.com/return'
            : key === 'PAYOS_CANCEL_URL'
              ? 'https://example.com/cancel'
              : undefined,
        ),
      };

      const service = new CustomerInvoicesService(
        prisma as any,
        {} as any,
        {} as any,
        {} as any,
        secureRpc as any,
        payOS as any,
        customerPayments as any,
        configService as any,
      );

      return { service, prisma, tx, payOS };
    };

    it('creates prepayment invoice with preserved unitPrice and a separate adjustment line', async () => {
      const { service, tx } = makeCustomerInvoicesService();

      await service.createPrepaymentInvoice({
        contractId: 'contract-1',
        customerId: 'customer-1',
        providerId: 'provider-1',
        requiredPaymentCount: 1,
        items: [
          {
            servicePriceId: 'sp-1',
            quantity: 12.55,
            unit: 'm3',
            unitPrice: 3501,
          },
        ],
      });

      expect(tx.invoice.create).toHaveBeenCalledTimes(1);
      const createdData = tx.invoice.create.mock.calls[0][0].data;
      expect(createdData.total).toBe(43938);
      expect(createdData.items.create).toHaveLength(2);
      expect(createdData.items.create[0]).toMatchObject({
        servicePriceId: 'sp-1',
        quantity: 12.55,
        unit: 'm3',
        unitPrice: 3501,
        amount: 43937.55,
      });
      expect(createdData.items.create[1]).toMatchObject({
        servicePriceId: null,
        quantity: 1,
        unit: VND_ROUNDING_ADJUSTMENT_UNIT,
        unitPrice: 0.45,
        amount: 0.45,
      });
    });

    it('allows PayOS QR generation for an invoice with negative/decimal rounding adjustment line by falling back to summary item', async () => {
      const { service, payOS } = makeCustomerInvoicesService({
        invoiceFindFirst: {
          id: 'inv-1',
          invoiceNumber: 'HDDV-202612-00001',
          customerId: 'customer-1',
          status: 'UNPAID',
          total: 43925,
          payments: [],
          items: [
            {
              servicePriceId: 'sp-1',
              unit: 'm3',
              unitPrice: 3500.03,
              quantity: 12.55,
              amount: 43925.38,
            },
            {
              servicePriceId: null,
              unit: VND_ROUNDING_ADJUSTMENT_UNIT,
              unitPrice: -0.38,
              quantity: 1,
              amount: -0.38,
            },
          ],
        },
      });

      await service.createQrCode({ invoiceId: 'inv-1', customerId: 'customer-1' });

      expect(payOS.createPaymentLink).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 43925,
          items: [
            {
              name: 'Hóa đơn HDDV-202612-00001',
              quantity: 1,
              price: 43925,
            },
          ],
        }),
      );
    });

    it('keeps itemized PayOS payload when all invoice lines are positive integer VND', async () => {
      const { service, payOS } = makeCustomerInvoicesService({
        invoiceFindFirst: {
          id: 'inv-2',
          invoiceNumber: 'HDDV-202612-00002',
          customerId: 'customer-1',
          status: 'UNPAID',
          total: 100000,
          payments: [],
          items: [
            {
              servicePriceId: 'sp-1',
              unit: 'Tháng',
              unitPrice: 100000,
              quantity: 1,
              amount: 100000,
            },
          ],
        },
      });

      await service.createQrCode({ invoiceId: 'inv-2', customerId: 'customer-1' });

      expect(payOS.createPaymentLink).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 100000,
          items: [
            {
              name: 'Nuoc sinh hoat',
              quantity: 1,
              price: 100000,
            },
          ],
        }),
      );
    });

    it('still enforces Number.isSafeInteger on invoice.total and rejects negative non-adjustment lines', async () => {
      const { service: nonIntService } = makeCustomerInvoicesService({
        invoiceFindFirst: {
          id: 'inv-3',
          invoiceNumber: 'HDDV-202612-00003',
          customerId: 'customer-1',
          status: 'UNPAID',
          total: 43925.38,
          payments: [],
          items: [],
        },
      });

      await expect(
        nonIntService.createQrCode({ invoiceId: 'inv-3', customerId: 'customer-1' }),
      ).rejects.toThrow(RpcException);

      const { service: negativeService } = makeCustomerInvoicesService({
        invoiceFindFirst: {
          id: 'inv-4',
          invoiceNumber: 'HDDV-202612-00004',
          customerId: 'customer-1',
          status: 'UNPAID',
          total: 100000,
          payments: [],
          items: [
            {
              servicePriceId: 'sp-1',
              unit: 'Tháng',
              unitPrice: -100,
              quantity: 1,
              amount: -100,
            },
          ],
        },
      });

      await expect(
        negativeService.createQrCode({ invoiceId: 'inv-4', customerId: 'customer-1' }),
      ).rejects.toThrow(RpcException);
    });
  });
});
