import { BillingEventPatterns, NotificationPatterns } from '@app/common';
import { CustomerPaymentsService } from './customer.payments.service';

describe('Wave 0 Hotfix Gate (W0-01 PayOS Late Settlement & W0-02a SecureRpc)', () => {
  const makeService = () => {
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      payment: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      invoice: {
        updateMany: jest.fn(),
        findUnique: jest.fn(),
      },
      ledger: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
      settlementPlan: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const prisma: any = {
      $transaction: jest.fn((cb: any) => cb(tx)),
      payment: { findUnique: jest.fn() },
    };
    const redis: any = {
      getClient: () => ({
        hget: jest.fn().mockResolvedValue(null),
        multi: jest.fn().mockReturnValue({
          del: jest.fn().mockReturnThis(),
          zrem: jest.fn().mockReturnThis(),
          exec: jest.fn().mockResolvedValue([]),
        }),
      }),
    };
    const payOSService: any = {};
    const outboxService: any = { publishLocal: jest.fn().mockResolvedValue({ id: 'out-1' }) };
    const payOS: any = {
      webhooks: { verify: jest.fn() },
      paymentRequests: { get: jest.fn() },
    };
    const notificationClient: any = { send: jest.fn() };
    const contractClient: any = { send: jest.fn() };
    const secureRpc: any = { send: jest.fn().mockResolvedValue({ ok: true }) };

    const service = new CustomerPaymentsService(
      prisma,
      redis,
      payOSService,
      outboxService,
      payOS,
      notificationClient,
      contractClient,
      secureRpc,
    );
    service.onModuleDestroy();

    return { service, prisma, tx, outboxService, payOS, notificationClient, secureRpc };
  };

  it('W0-01: records SETTLED_AFTER_CANCEL instead of flipping CANCELLED invoice back to PAID', async () => {
    const { service, tx, outboxService } = makeService();
    tx.payment.findUnique.mockResolvedValue({
      id: 'pay-1',
      invoiceId: 'inv-1',
      paymentLinkId: 'link-1',
      paidAt: null,
      invoice: {
        id: 'inv-1',
        invoiceNumber: 'INV-001',
        contractId: 'ctr-1',
        customerId: 'cust-1',
        providerId: 'prov-1',
        purpose: 'CONTRACT_PREPAYMENT',
        status: 'CANCELLED',
        revision: 2,
        total: 1_500_000,
      },
    });

    const transitionedToPaid = await service.markInvoicePaidInTransaction(
      tx,
      'inv-1',
      'link-1',
      new Date('2026-12-20T10:00:00.000Z'),
      1_500_000,
    );

    expect(transitionedToPaid).toBe(false);
    expect(tx.invoice.updateMany).not.toHaveBeenCalled();
    expect(tx.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'pay-1' },
        data: expect.objectContaining({ status: 'SUCCESS' }),
      }),
    );
    expect(tx.ledger.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { referenceId: 'LATE_SETTLEMENT:inv-1:pay-1' },
      }),
    );
    expect(tx.ledger.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { referenceId: 'LATE_SETTLEMENT_REFUND:inv-1:pay-1' },
      }),
    );
    expect(outboxService.publishLocal).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventType: BillingEventPatterns.REFUND_REQUESTED,
        payload: expect.objectContaining({
          status: 'SETTLED_AFTER_CANCEL',
          actionRequired: 'MANUAL_INTERVENTION_REQUIRED',
        }),
      }),
    );
  });

  it('W0-02a: sends PAYMENT_COMPLETED via SecureRpcService instead of raw notificationClient.send', async () => {
    const { service, prisma, payOS, notificationClient, secureRpc, tx } = makeService();
    const invoice = {
      id: 'inv-2',
      invoiceNumber: 'INV-002',
      contractId: null,
      customerId: 'cust-2',
      providerId: 'prov-2',
      purpose: 'SERVICE',
      status: 'UNPAID',
      revision: 1,
      total: 500_000,
    };
    prisma.payment.findUnique.mockResolvedValue({
      id: 'pay-2',
      invoiceId: 'inv-2',
      paymentLinkId: 'link-2',
      invoice,
    });
    tx.payment.findUnique.mockResolvedValue({
      id: 'pay-2',
      invoiceId: 'inv-2',
      paymentLinkId: 'link-2',
      paidAt: null,
      invoice,
    });
    tx.invoice.updateMany.mockResolvedValue({ count: 1 });
    payOS.webhooks.verify.mockResolvedValue({ code: '00', paymentLinkId: 'link-2' });
    payOS.paymentRequests.get.mockResolvedValue({
      status: 'PAID',
      amountPaid: 500_000,
      transactions: [{ transactionDateTime: '2026-12-20T10:00:00.000Z' }],
    });

    await service.handlePayOsWebhook({ success: true } as any);

    expect(notificationClient.send).not.toHaveBeenCalled();
    expect(secureRpc.send).toHaveBeenCalledWith(
      notificationClient,
      { cmd: NotificationPatterns.PAYMENT_COMPLETED },
      { userId: 'cust-2', invoiceId: 'inv-2', paymentLinkId: 'link-2' },
      3_000,
    );
  });

  it('re-reads invoice after FOR UPDATE on standard invoices and records SETTLED_AFTER_CANCEL if cancelled concurrently', async () => {
    const { service, tx, outboxService } = makeService();
    tx.payment.findUnique.mockResolvedValue({
      id: 'pay-3',
      invoiceId: 'inv-3',
      paymentLinkId: 'link-3',
      paidAt: null,
      settledAfterCancelAt: null,
      invoice: {
        id: 'inv-3',
        invoiceNumber: 'INV-003',
        contractId: null,
        customerId: 'cust-3',
        providerId: 'prov-3',
        purpose: 'SERVICE',
        status: 'UNPAID',
        revision: 1,
        total: 400_000,
      },
    });
    tx.invoice.findUnique.mockResolvedValue({
      id: 'inv-3',
      status: 'CANCELLED',
      revision: 2,
    });

    const transitionedToPaid = await service.markInvoicePaidInTransaction(
      tx,
      'inv-3',
      'link-3',
      new Date('2026-12-20T10:00:00.000Z'),
      400_000,
    );

    expect(transitionedToPaid).toBe(false);
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(outboxService.publishLocal).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventType: BillingEventPatterns.REFUND_REQUESTED,
        payload: expect.objectContaining({ status: 'SETTLED_AFTER_CANCEL' }),
      }),
    );
  });
});
