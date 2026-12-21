import { BillingEventPatterns, InboxService } from '@app/common';
import { BillingCommandsController } from './billing-commands.controller';
import { RefundReservationService } from './refund-reservation.service';

const CONTRACT_ID = '11111111-1111-4111-8111-111111111111';
const INVOICE_ID = '22222222-2222-4222-8222-222222222222';
const PROVIDER_ID = '33333333-3333-4333-8333-333333333333';
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444';

function makeInMemoryBillingWave5Prisma() {
  const inbox = new Map<string, any>();
  const invoices = new Map<string, any>();
  const payments = new Map<string, any>();
  const reservations = new Map<string, any>();
  const ledgers = new Map<string, any>();
  const outboxEvents: any[] = [];

  invoices.set(INVOICE_ID, {
    id: INVOICE_ID,
    invoiceNumber: 'HDTT-202612-00001',
    contractId: CONTRACT_ID,
    providerId: PROVIDER_ID,
    customerId: CUSTOMER_ID,
    purpose: 'CONTRACT_PREPAYMENT',
    status: 'UNPAID',
    total: 1_000_000,
    revision: 1,
    payments: [{ id: 'pay-1', invoiceId: INVOICE_ID, status: 'PENDING', paymentLinkId: 'plink-1' }],
  });

  const prisma: any = {
    $transaction: jest.fn((fn: any) => fn(prisma)),
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join(' ');
      if (sql.includes('INSERT INTO inbox_message')) {
        const [consumerName, source, messageId, , , , , , , payloadHash] = values;
        const key = `${consumerName}:${source}:${messageId}`;
        if (inbox.has(key)) return [];
        inbox.set(key, { payload_hash: payloadHash });
        return [{ message_id: messageId }];
      }
      if (sql.includes('SELECT payload_hash')) {
        const [consumerName, source, messageId] = values;
        const rec = inbox.get(`${consumerName}:${source}:${messageId}`);
        return rec ? [{ payload_hash: rec.payload_hash }] : [];
      }
      if (sql.includes('FROM invoice')) {
        const inv = invoices.get(values[0]);
        return inv ? [inv] : [];
      }
      return [];
    }),
    invoice: {
      findMany: jest.fn(async () => Array.from(invoices.values())),
      findUnique: jest.fn(async ({ where }: any) => invoices.get(where.id) ?? null),
      update: jest.fn(async ({ where, data }: any) => {
        const cur = invoices.get(where.id);
        const nextRev = data.revision?.increment ? cur.revision + data.revision.increment : cur.revision;
        const next = { ...cur, ...data, revision: nextRev };
        invoices.set(where.id, next);
        return next;
      }),
    },
    payment: {
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    refundReservation: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.id) return reservations.get(where.id) ?? null;
        if (where.idempotencyKey) {
          for (const r of reservations.values()) {
            if (r.idempotencyKey === where.idempotencyKey) return r;
          }
        }
        return null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        Array.from(reservations.values()).filter((r) => where.status.in.includes(r.status)),
      ),
      aggregate: jest.fn(async ({ where }: any) => {
        let sum = 0;
        for (const r of reservations.values()) {
          if (r.invoiceId === where.invoiceId && where.status.in.includes(r.status)) {
            sum += Number(r.amount);
          }
        }
        return { _sum: { amount: sum } };
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `res-${reservations.size + 1}`, ...data };
        reservations.set(row.id, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const cur = reservations.get(where.id);
        const next = { ...cur, ...data };
        reservations.set(where.id, next);
        return next;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const cur = reservations.get(where.id);
        if (!cur || cur.status !== where.status) return { count: 0 };
        reservations.set(where.id, { ...cur, ...data });
        return { count: 1 };
      }),
    },
    ledger: {
      aggregate: jest.fn(async () => ({ _sum: { amount: 0 } })),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const existing = ledgers.get(where.referenceId);
        const next = existing ? { ...existing, ...update } : { ...create };
        ledgers.set(where.referenceId, next);
        return next;
      }),
    },
  };

  const outboxService: any = {
    publishLocal: jest.fn(async (_tx: any, evt: any) => {
      outboxEvents.push(evt);
      return evt;
    }),
  };

  return { prisma, outboxService, stores: { invoices, payments, reservations, ledgers, outboxEvents } };
}

describe('CQRS Wave 5 — Soft-Void & RefundReservation Safety (Chaos #12 & #13)', () => {
  it('Chaos #12 & D-15: VoidUnpaidPrepaymentInvoices soft-cancels with voidCommandId, emits billing.invoice_cancelled.v1, and skips expired commands', async () => {
    const { prisma, outboxService, stores } = makeInMemoryBillingWave5Prisma();
    const controller = new BillingCommandsController(
      prisma,
      new InboxService(),
      outboxService,
      {} as any,
      {} as any,
      {} as any,
    );

    const expiredRes = await controller.handleVoidUnpaidPrepaymentInvoices({
      commandId: 'cmd-expired',
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
      payload: { contractId: CONTRACT_ID },
    });
    expect(expiredRes.skipped).toBe(true);

    const res = await controller.handleVoidUnpaidPrepaymentInvoices({
      commandId: 'cmd-void-1',
      source: 'urn:servicehub:contract-service',
      payload: { contractId: CONTRACT_ID, reason: 'PREPAYMENT_EXPIRED' },
    });
    expect(res.outcome).toBe('PREPAYMENT_VOIDED');
    expect(res.voidedCount).toBe(1);
    expect(stores.invoices.get(INVOICE_ID).status).toBe('CANCELLED');
    expect(stores.invoices.get(INVOICE_ID).voidCommandId).toBe('cmd-void-1');
    expect(stores.outboxEvents[0].eventType).toBe(BillingEventPatterns.INVOICE_CANCELLED);
  });

  it('Chaos #13: RefundReservation prevents over-refund under concurrency, locks PSP timeout to UNKNOWN, and reconciles cleanly once', async () => {
    const { prisma, outboxService, stores } = makeInMemoryBillingWave5Prisma();
    stores.invoices.get(INVOICE_ID).status = 'PAID';

    const secureRpc: any = {
      send: jest.fn().mockResolvedValue({
        payoutDestinationRef: 'dest:v2:abc123',
        payoutProfileVersion: 2,
      }),
    };
    const identityClient: any = {};

    const svc = new RefundReservationService(prisma, outboxService, identityClient, secureRpc);

    // 1st reservation takes 700,000 VND
    const r1 = await svc.reserveRefund({
      invoiceId: INVOICE_ID,
      amount: 700_000,
      idempotencyKey: 'ref-1',
    });
    expect(r1.status).toBe('RESERVED');
    expect(r1.payoutDestinationRef).toBe('dest:v2:abc123');

    // Concurrent 2nd reservation exceeding remaining 300,000 VND fails closed
    await expect(
      svc.reserveRefund({
        invoiceId: INVOICE_ID,
        amount: 400_000,
        idempotencyKey: 'ref-2',
      }),
    ).rejects.toThrow(/vượt quá hạn mức khả dụng/);

    // Timeout puts reservation into UNKNOWN and blocks blind re-execution
    await svc.executeRefundReservation(r1.id, async () => ({ outcome: 'TIMEOUT' }));
    expect(stores.reservations.get(r1.id).status).toBe('UNKNOWN');
    await expect(
      svc.executeRefundReservation(r1.id, async () => ({ outcome: 'SUCCESS', providerRefundId: 'psp-1' })),
    ).rejects.toThrow(/UNKNOWN/);

    // Reconciliation resolves UNKNOWN -> COMMITTED with 1 immutable Ledger row
    const rec = await svc.reconcileUnknownReservations(async () => ({
      outcome: 'SUCCESS',
      providerRefundId: 'psp-reconciled-99',
    }));
    expect(rec).toEqual({ checked: 1, committed: 1, released: 0 });
    expect(stores.ledgers.get(`REFUND_RES:${r1.id}`).payoutDestinationRef).toBe('dest:v2:abc123');
    expect(stores.ledgers.get(`REFUND_RES:${r1.id}`).payoutProfileVersion).toBe(2);
  });

  it('InvoicesService.handleViolationRefundRequestedEvent reserves refund via RefundReservationService & stores payoutDestinationRef on Ledger', async () => {
    const { InvoicesService } = require('../invoices/invoices.service');
    const createdLedgers: any[] = [];
    const prisma: any = {
      refundReservation: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((fn: any) =>
        fn({
          invoice: {
            findFirst: jest.fn().mockResolvedValue({
              id: INVOICE_ID,
              invoiceNumber: 'HDTT-1',
              contractId: CONTRACT_ID,
              customerId: CUSTOMER_ID,
              providerId: PROVIDER_ID,
              total: 1_000_000,
              revision: 2,
              ledgerEntries: [],
            }),
          },
          ledger: {
            findUnique: jest.fn().mockResolvedValue(null),
            create: jest.fn(async ({ data }: any) => {
              createdLedgers.push(data);
              return { id: 'led-1', ...data };
            }),
          },
        }),
      ),
    };
    const inboxService: any = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    const outboxService: any = { publishLocal: jest.fn().mockResolvedValue(undefined) };
    const reserveMock: any = {
      reserveRefund: jest.fn().mockResolvedValue({
        id: 'res-wired-1',
        payoutDestinationRef: 'dest:v4:wired',
        payoutProfileVersion: 4,
      }),
    };
    const svc = new InvoicesService(prisma, outboxService, inboxService, undefined, undefined, reserveMock);
    await svc.handleViolationRefundRequestedEvent({
      id: 'evt-viol-refund-1',
      eventType: 'violation.refund_requested.v1',
      source: 'contract-service',
      orderingKey: CONTRACT_ID,
      payload: {
        violationCaseId: 'vc-wired-1',
        contractId: CONTRACT_ID,
        invoiceId: INVOICE_ID,
        customerId: CUSTOMER_ID,
        amount: 250_000,
        reason: 'Tranh chấp được duyệt hoàn tiền',
      },
    } as any);

    expect(reserveMock.reserveRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        invoiceId: INVOICE_ID,
        violationCaseId: 'vc-wired-1',
        amount: 250_000,
        idempotencyKey: 'DISPUTE-REFUND:vc-wired-1',
      }),
    );
    expect(createdLedgers[0]).toEqual(
      expect.objectContaining({
        payoutDestinationRef: 'dest:v4:wired',
        payoutProfileVersion: 4,
      }),
    );
  });
});
