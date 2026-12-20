import { InvoicesService } from './invoices.service';
import { PaymentMethodDto } from '@app/common/dto/billing/pay-invoice.dto';

describe('InvoicesService', () => {
  const invoice = { id: 'invoice-1', providerId: 'provider-1', status: 'UNPAID', payments: [] };
  const payment = { id: 'payment-1', invoiceId: 'invoice-1', paymentLinkId: 'key-1', status: 'SUCCESS' };

  const makeService = (customPrisma?: any) => {
    const tx = {
      invoice: {
        findFirst: jest.fn().mockResolvedValue(invoice),
        findUnique: jest.fn().mockResolvedValue(invoice),
        update: jest.fn().mockResolvedValue({ ...invoice, revision: 2 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'fine-invoice-1', invoiceNumber: 'INV-FINE-001', total: 200000, status: 'UNPAID' }),
      },
      payment: {
        create: jest.fn().mockResolvedValue(payment),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      ledger: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'ledger-refund-1' }),
      },
      settlementPlan: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };
    const prisma = customPrisma ?? {
      invoice: { findFirst: jest.fn().mockResolvedValue({ id: invoice.id }) },
      payment: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const outboxService = { publishLocal: jest.fn().mockResolvedValue(undefined) };
    const inboxService = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    return {
      service: new InvoicesService(
        prisma as any,
        outboxService as any,
        inboxService as any,
        { send: jest.fn().mockResolvedValue(undefined) } as any,
      ),
      prisma,
      tx,
      outboxService,
      inboxService,
    };
  };

  it('rejects an invoice outside the active provider workspace', async () => {
    const { service, prisma } = makeService();
    prisma.invoice.findFirst.mockResolvedValueOnce(null);

    await expect(service.payInvoice('provider-2', 'invoice-1', { paymentMethod: PaymentMethodDto.CASH }, 'key-1')).rejects.toThrow();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns the existing payment when the same idempotency key is retried', async () => {
    const { service, prisma } = makeService();
    prisma.payment.findUnique.mockResolvedValueOnce(payment);

    await expect(service.payInvoice('provider-1', 'invoice-1', { paymentMethod: PaymentMethodDto.CASH }, 'key-1')).resolves.toEqual(payment);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('updates the provider-owned unpaid invoice and writes the unique payment key once', async () => {
    const { service, tx } = makeService();

    await expect(service.payInvoice('provider-1', 'invoice-1', { paymentMethod: PaymentMethodDto.CASH }, 'key-1')).resolves.toEqual(payment);
    expect(tx.invoice.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'invoice-1', providerId: 'provider-1', status: { in: ['UNPAID', 'OVERDUE'] } }),
    }));
    expect(tx.payment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ invoiceId: 'invoice-1', paymentLinkId: 'key-1', status: 'SUCCESS' }),
    }));
  });

  it('limits dashboard invoice reads to the requested provider-owned contracts', async () => {
    const prisma = {
      invoice: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    };
    const { service } = makeService(prisma);

    await service.findInvoices('provider-1', { contractIds: ['contract-1', 'contract-2'] } as any);

    expect(prisma.invoice.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ providerId: 'provider-1', contractId: { in: ['contract-1', 'contract-2'] } }),
      orderBy: { createdAt: 'desc' },
    }));
  });

  it('sorts provider invoices by total descending when sortBy=total:desc is requested', async () => {
    const prisma = {
      invoice: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    };
    const { service } = makeService(prisma);

    await service.findInvoices('provider-1', { status: 'OVERDUE', sortBy: 'total:desc', page: 1, limit: 4 } as any);

    expect(prisma.invoice.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ providerId: 'provider-1', status: 'OVERDUE' }),
      orderBy: [{ total: 'desc' }, { createdAt: 'desc' }],
      take: 4,
    }));
  });

  it('returns outstanding totals grouped by provider-owned contract', async () => {
    const prisma = {
      invoice: { groupBy: jest.fn().mockResolvedValue([{ contractId: 'contract-1', _sum: { total: 350000 } }]) },
    };
    const { service } = makeService(prisma);

    await expect(service.findOutstandingTotals('provider-1', ['contract-1'])).resolves.toEqual({ 'contract-1': 350000 });
    expect(prisma.invoice.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: { providerId: 'provider-1', contractId: { in: ['contract-1'] }, status: { in: ['UNPAID', 'OVERDUE'] } },
    }));
  });

  it('calculates invoice aging percentages correctly', async () => {
    const prisma = {
      invoice: {
        groupBy: jest.fn().mockResolvedValue([
          { status: 'PAID', _sum: { total: 500000 } },
          { status: 'UNPAID', _sum: { total: 300000 } },
          { status: 'OVERDUE', _sum: { total: 200000 } },
        ]),
      },
    };
    const { service } = makeService(prisma);

    const result = await service.getInvoiceAging('provider-1');
    expect(result).toMatchObject({ paid: 50, unpaid: 30, overdue: 20, paidAmount: 500000, unpaidAmount: 300000, overdueAmount: 200000, totalAmount: 1000000 });
    expect(prisma.invoice.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: { providerId: 'provider-1' },
    }));
  });

  it('handles empty invoice aging correctly', async () => {
    const prisma = {
      invoice: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    const { service } = makeService(prisma);

    await expect(service.getInvoiceAging('provider-1')).resolves.toMatchObject({ paid: 0, unpaid: 0, overdue: 0 });
  });

  it('fetches recent payments correctly', async () => {
    const prisma = {
      payment: {
        findMany: jest.fn().mockResolvedValue([
          { id: '1', invoice: { invoiceNumber: 'INV-1' }, createdAt: new Date('2026-10-01') },
        ]),
      },
    };
    const { service } = makeService(prisma);

    const result = await service.getRecentPayments('provider-1');
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(expect.objectContaining({ title: 'Thanh toán thành công', description: 'HĐ số INV-1' }));
  });

  it('calculates comprehensive dashboard stats including all-time and monthly revenue', async () => {
    const prisma = {
      invoice: {
        aggregate: jest
          .fn()
          // 1. monthlyInvoices
          .mockResolvedValueOnce({ _sum: { total: 83271600 }, _count: { id: 3 } })
          // 2. unpaidInvoices
          .mockResolvedValueOnce({ _sum: { total: 66433200 }, _count: { id: 4 } })
          // 3. allTimeInvoices
          .mockResolvedValueOnce({ _sum: { total: 250000000 }, _count: { id: 12 } })
          // 4. allTimePaidInvoices
          .mockResolvedValueOnce({ _sum: { total: 183566800 }, _count: { id: 8 } }),
      },
      ledger: {
        groupBy: jest.fn().mockResolvedValue([
          { type: 'INCOME', status: 'SUCCEEDED', _sum: { amount: 183566800 } },
          { type: 'PAYOUT', status: 'SUCCEEDED', _sum: { amount: 100000000 } },
        ]),
      },
      settlementAdjustment: {
        aggregate: jest.fn().mockResolvedValue({
          _sum: { providerRecoveryAmount: null, providerRecoveredAmount: null },
        }),
      },
    };
    const { service } = makeService(prisma);

    const stats = await service.getDashboardStats('provider-1');
    expect(prisma.invoice.aggregate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          providerId: 'provider-1',
          status: 'PAID',
          updatedAt: {
            gte: expect.any(Date),
            lte: expect.any(Date),
          },
        },
      }),
    );
    expect(stats).toEqual({
      monthlyRevenue: 83271600,
      unpaidRevenue: 66433200,
      allTimeRevenue: 250000000,
      allTimePaidRevenue: 183566800,
      totalInvoicesCount: 12,
      paidInvoicesCount: 8,
      unpaidInvoicesCount: 4,
      totalCollected: 183566800,
      totalSent: 100000000,
      availableBalance: 83566800,
      pendingPayout: 0,
    });
  });

  it('returns 0 monthlyRevenue when current month has no PAID invoices instead of falling back to an older month', async () => {
    const findFirst = jest.fn();
    const prisma = {
      invoice: {
        findFirst,
        aggregate: jest
          .fn()
          .mockResolvedValueOnce({ _sum: { total: null }, _count: { id: 0 } })
          .mockResolvedValueOnce({ _sum: { total: 5000000 }, _count: { id: 1 } })
          .mockResolvedValueOnce({ _sum: { total: 50000000 }, _count: { id: 5 } })
          .mockResolvedValueOnce({ _sum: { total: 45000000 }, _count: { id: 4 } }),
      },
      ledger: {
        groupBy: jest.fn().mockResolvedValue([
          { type: 'INCOME', status: 'SUCCEEDED', _sum: { amount: 45000000 } },
        ]),
      },
      settlementAdjustment: {
        aggregate: jest.fn().mockResolvedValue({
          _sum: { providerRecoveryAmount: null, providerRecoveredAmount: null },
        }),
      },
    };
    const { service } = makeService(prisma);

    const stats = await service.getDashboardStats('provider-1');
    expect(stats.monthlyRevenue).toBe(0);
    expect(findFirst).not.toHaveBeenCalled();
  });

  describe('handleContractActivationFailedEvent', () => {
    it('claims inbox, marks refund requested, increments revision and marks processed', async () => {
      const { service, inboxService, outboxService, tx } = makeService();
      const paidInvoice = {
        id: 'invoice-1',
        invoiceNumber: 'INV-1',
        contractId: 'contract-1',
        customerId: 'customer-1',
        providerId: 'provider-1',
        total: 1000000,
        revision: 1,
        status: 'PAID',
        payments: [],
      };
      tx.invoice.findUnique.mockResolvedValueOnce(paidInvoice);
      tx.invoice.update.mockResolvedValueOnce({ ...paidInvoice, revision: 2 });

      const envelope: any = {
        id: 'evt-fail-1',
        eventType: 'contract.activation_failed.v1',
        source: 'contract-service',
        orderingKey: 'contract-1',
        payload: {
          contractId: 'contract-1',
          invoiceId: 'invoice-1',
          reason: 'Thiếu chữ ký số điện tử hợp lệ.',
        },
      };

      await service.handleContractActivationFailedEvent(envelope);

      expect(inboxService.claim).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        consumerName: 'billing-contract-activation-failed-consumer',
        eventId: 'evt-fail-1',
      }));
      expect(tx.invoice.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'invoice-1' },
      }));
      expect(outboxService.publishLocal).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        eventType: 'billing.refund_requested.v1',
        payload: expect.objectContaining({
          status: 'REFUND_PENDING',
          actionRequired: 'OPEN_DISPUTE_TICKET',
        }),
      }));
      expect(tx.ledger.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          type: 'REFUND',
          status: 'PENDING',
          referenceId: 'REFUND-invoice-1',
        }),
      }));
      expect(inboxService.markProcessed).toHaveBeenCalledWith(expect.anything(), 'billing-contract-activation-failed-consumer', 'evt-fail-1');
    });
  });

  describe('handleViolationFineImposedEvent', () => {
    it('claims inbox, creates unpaid fine invoice and emits fine invoice created event', async () => {
      const { service, inboxService, outboxService, tx } = makeService();

      const envelope: any = {
        id: 'evt-fine-1',
        eventType: 'violation.fine_imposed.v1',
        source: 'contract-service',
        orderingKey: 'contract-1',
        payload: {
          violationCaseId: 'viol-case-12345678',
          contractId: 'contract-1',
          providerId: 'provider-1',
          customerId: 'customer-1',
          fineAmount: 500000,
          reason: 'Gây ồn ào quá 23h',
        },
      };

      tx.invoice.findFirst.mockResolvedValueOnce(null); // No existing fine

      await service.handleViolationFineImposedEvent(envelope);

      expect(inboxService.claim).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        consumerName: 'billing-violation-fine-consumer',
        eventId: 'evt-fine-1',
      }));
      expect(tx.invoice.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          total: 500000,
          status: 'UNPAID',
          purpose: 'VIOLATION_FINE',
          violationCaseId: 'viol-case-12345678',
        }),
      }));
      expect(outboxService.publishLocal).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        eventType: 'billing.fine_invoice_created.v1',
      }));
      expect(inboxService.markProcessed).toHaveBeenCalledWith(expect.anything(), 'billing-violation-fine-consumer', 'evt-fine-1');
    });

    it('rejects a provider fine event instead of creating an invoice for the customer', async () => {
      const { service, inboxService, tx } = makeService();
      const envelope: any = {
        id: 'evt-provider-fine-1',
        eventType: 'violation.fine_imposed.v1',
        source: 'contract-service',
        orderingKey: 'contract-1',
        payload: {
          violationCaseId: 'viol-case-provider',
          contractId: 'contract-1',
          providerId: 'provider-1',
          customerId: 'customer-1',
          liablePartyType: 'PROVIDER',
          liablePartyId: 'provider-1',
          fineAmount: 500000,
        },
      };

      await expect(service.handleViolationFineImposedEvent(envelope)).rejects.toThrow(
        'Billing hiện chỉ hỗ trợ hóa đơn phạt khách hàng',
      );
      expect(tx.invoice.create).not.toHaveBeenCalled();
      expect(inboxService.markFailed).toHaveBeenCalledWith(expect.anything(), 'billing-violation-fine-consumer', 'evt-provider-fine-1');
    });
  });

  describe('handleViolationRefundRequestedEvent', () => {
    it('records an idempotent pending refund ledger for a paid contract invoice', async () => {
      const { service, inboxService, outboxService, tx } = makeService();
      tx.invoice.findFirst.mockResolvedValueOnce({
        id: 'paid-invoice-1', invoiceNumber: 'INV-1', contractId: 'contract-1',
        customerId: 'customer-1', providerId: 'provider-1', total: 500000,
        revision: 1, ledgerEntries: [], status: 'PAID',
      });
      const envelope: any = {
        id: 'evt-refund-1', eventType: 'violation.refund_requested.v1',
        source: 'contract-service', orderingKey: 'contract-1',
        payload: {
          violationCaseId: 'case-1', contractId: 'contract-1', invoiceId: 'paid-invoice-1',
          customerId: 'customer-1', amount: 125000, reason: 'Hoàn khoản thu sai.',
        },
      };

      await service.handleViolationRefundRequestedEvent(envelope);

      expect(tx.ledger.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          invoiceId: 'paid-invoice-1', type: 'REFUND', status: 'PENDING', amount: 125000,
          violationCaseId: 'case-1', referenceId: 'DISPUTE-REFUND-case-1',
        }),
      }));
      expect(outboxService.publishLocal).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        eventType: 'billing.refund_requested.v1',
        payload: expect.objectContaining({ amount: 125000, status: 'REFUND_PENDING' }),
      }));
      expect(inboxService.markProcessed).toHaveBeenCalledWith(expect.anything(), 'billing-violation-refund-consumer', 'evt-refund-1');
    });

    it('rejects a refund greater than the remaining invoice balance', async () => {
      const { service, tx, inboxService } = makeService();
      tx.invoice.findFirst.mockResolvedValueOnce({
        id: 'paid-invoice-1', contractId: 'contract-1', customerId: 'customer-1',
        providerId: 'provider-1', total: 500000, ledgerEntries: [{ amount: 450000 }], status: 'PAID',
      });
      await expect(service.handleViolationRefundRequestedEvent({
        id: 'evt-refund-over', eventType: 'violation.refund_requested.v1', source: 'contract-service',
        payload: { violationCaseId: 'case-2', contractId: 'contract-1', invoiceId: 'paid-invoice-1', customerId: 'customer-1', amount: 100000, reason: 'Test' },
      } as any)).rejects.toThrow('Số tiền hoàn vượt quá');
      expect(tx.ledger.create).not.toHaveBeenCalled();
      expect(inboxService.markFailed).toHaveBeenCalledWith(expect.anything(), 'billing-violation-refund-consumer', 'evt-refund-over');
    });
  });

  describe('getCustomerInvoiceSettlementStatus', () => {
    it('counts all customer invoices with the provider including contractIds fallback', async () => {
      const prisma = {
        invoice: {
          count: jest
            .fn()
            .mockResolvedValueOnce(4)
            .mockResolvedValueOnce(2)
            .mockResolvedValueOnce(2),
        },
      };
      const { service } = makeService(prisma);

      const result = await service.getCustomerInvoiceSettlementStatus('provider-1', 'customer-1', [
        'contract-1',
        'contract-2',
        'contract-1',
      ]);

      expect(result).toEqual({
        providerId: 'provider-1',
        customerId: 'customer-1',
        totalInvoices: 4,
        paidInvoices: 2,
        unsettledInvoices: 2,
        isSettled: false,
      });
      expect(prisma.invoice.count).toHaveBeenNthCalledWith(1, {
        where: {
          providerId: 'provider-1',
          OR: [
            { customerId: 'customer-1' },
            { contractId: { in: ['contract-1', 'contract-2'] } },
          ],
        },
      });
      expect(prisma.invoice.count).toHaveBeenNthCalledWith(3, {
        where: {
          providerId: 'provider-1',
          OR: [
            { customerId: 'customer-1' },
            { contractId: { in: ['contract-1', 'contract-2'] } },
          ],
          status: { in: ['UNPAID', 'OVERDUE'] },
        },
      });
    });

    it('queries by providerId and customerId when contractIds is empty and marks isSettled=true when unsettledInvoices=0', async () => {
      const prisma = {
        invoice: {
          count: jest
            .fn()
            .mockResolvedValueOnce(0)
            .mockResolvedValueOnce(0)
            .mockResolvedValueOnce(0),
        },
      };
      const { service } = makeService(prisma);

      const result = await service.getCustomerInvoiceSettlementStatus('provider-1', 'customer-1');

      expect(result).toEqual({
        providerId: 'provider-1',
        customerId: 'customer-1',
        totalInvoices: 0,
        paidInvoices: 0,
        unsettledInvoices: 0,
        isSettled: true,
      });
      expect(prisma.invoice.count).toHaveBeenNthCalledWith(1, {
        where: { providerId: 'provider-1', customerId: 'customer-1' },
      });
    });

    it('throws 400 RpcException when providerId or customerId is missing', async () => {
      const { service } = makeService();

      await expect(service.getCustomerInvoiceSettlementStatus('', 'customer-1')).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 400 }),
      });
      await expect(service.getCustomerInvoiceSettlementStatus('provider-1', '')).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 400 }),
      });
    });
  });

  describe('W0-01: handleContractCancelledEvent soft-cancels invoices instead of hard-delete', () => {
    it('marks UNPAID/OVERDUE invoices as CANCELLED and preserves Payment/InvoiceItem rows', async () => {
      const tx = {
        invoice: {
          findMany: jest.fn().mockResolvedValueOnce([{ id: 'inv-unpaid-1' }]).mockResolvedValueOnce([]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          deleteMany: jest.fn(),
        },
        payment: { deleteMany: jest.fn() },
        invoiceItem: { deleteMany: jest.fn() },
      };
      const prisma = { $transaction: jest.fn((cb: any) => cb(tx)) };
      const { service } = makeService(prisma);

      await service.handleContractCancelledEvent({
        id: 'evt-cancel-1',
        eventType: 'contract.cancelled.v1',
        source: 'contract-service',
        orderingKey: 'ctr-1',
        payload: { contractId: 'ctr-1' },
      } as any);

      expect(tx.payment.deleteMany).not.toHaveBeenCalled();
      expect(tx.invoiceItem.deleteMany).not.toHaveBeenCalled();
      expect(tx.invoice.deleteMany).not.toHaveBeenCalled();
      expect(tx.invoice.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: ['inv-unpaid-1'] }, status: { in: ['UNPAID', 'OVERDUE'] } },
          data: expect.objectContaining({ status: 'CANCELLED', revision: { increment: 1 } }),
        }),
      );
    });
  });
});
