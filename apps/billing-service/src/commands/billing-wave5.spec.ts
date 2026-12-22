import { BillingEventPatterns, InboxService } from '@app/common';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { BillingCommandsController } from './billing-commands.controller';
import { BillingLeasedWorker } from './billing-leased.worker';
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

  it('PayoutsService.handleViolationRefundApproved reserves refund via RefundReservationService & stores payoutDestinationRef on Ledger', async () => {
    const { PayoutsService } = require('../payouts/payouts.service');
    const createdLedgers: any[] = [];
    const prisma: any = {
      refundReservation: { findUnique: jest.fn().mockResolvedValue(null) },
      invoice: {
        findUnique: jest.fn().mockResolvedValue({
          id: INVOICE_ID,
          invoiceNumber: 'HDTT-1',
          contractId: CONTRACT_ID,
          customerId: CUSTOMER_ID,
          providerId: PROVIDER_ID,
          status: 'PAID',
          total: 1_000_000,
          revision: 2,
          settlementPlan: { id: 'sp-1', tranches: [{ id: 'tr-1' }] },
        }),
      },
      ledger: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue({ amount: 1_000_000 }),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
        create: jest.fn(async ({ data }: any) => {
          createdLedgers.push(data);
          return { id: 'led-1', ...data };
        }),
      },
      settlementAdjustment: {
        create: jest.fn().mockResolvedValue({ id: 'adj-1' }),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ lockResult: true }]),
      $transaction: jest.fn((fn: any) => fn(prisma)),
    };
    const outboxService: any = { publishLocal: jest.fn().mockResolvedValue(undefined) };
    const secureRpc: any = {
      send: jest.fn().mockResolvedValue({ bin: '970436', accountNumber: '0123456789' }),
    };
    const reserveMock: any = {
      reserveRefund: jest.fn().mockResolvedValue({
        id: 'res-wired-1',
        payoutDestinationRef: 'dest:v4:wired',
        payoutProfileVersion: 4,
      }),
    };
    const svc = new PayoutsService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      secureRpc,
      undefined,
      outboxService,
      reserveMock,
    );
    await svc.handleViolationRefundApproved({
      violationCaseId: 'vc-wired-1',
      contractId: CONTRACT_ID,
      providerId: PROVIDER_ID,
      invoiceId: INVOICE_ID,
      customerId: CUSTOMER_ID,
      adminId: 'admin-1',
      refundMode: 'AMOUNT',
      refundAmount: 250_000,
      reason: 'Tranh chấp được duyệt hoàn tiền',
    });

    expect(reserveMock.reserveRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        invoiceId: INVOICE_ID,
        violationCaseId: 'vc-wired-1',
        amount: 250_000,
        idempotencyKey: `VIOLATION_REFUND:vc-wired-1:${INVOICE_ID}`,
      }),
    );
    expect(createdLedgers[0]).toEqual(
      expect.objectContaining({
        payoutDestinationRef: 'dest:v4:wired',
        payoutProfileVersion: 4,
      }),
    );
  });

  it('Model B LeasedWorkItem + PayOS reconcile: command accepts leased work item, worker marks UNKNOWN on timeout without double-payout, and PayOS inquiry finalizes COMMITTED', async () => {
    const { prisma, outboxService, stores } = makeInMemoryBillingWave5Prisma();
    const paidInv = stores.invoices.get(INVOICE_ID);
    paidInv.status = 'PAID';

    const leasedStore: any[] = [];
    const baseQueryRaw = prisma.$queryRaw;
    prisma.$queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join(' ');
      if (sql.includes('WITH ready_items')) {
        const consumerName = values[0];
        const due = leasedStore.filter(
          (item) =>
            item.consumer_name === consumerName &&
            ['RECEIVED', 'RETRY'].includes(item.status),
        );
        for (const row of due) {
          row.status = 'PROCESSING';
          row.claim_generation = BigInt(row.claim_generation) + 1n;
        }
        return due;
      }
      return baseQueryRaw(strings, ...values);
    });
    prisma.$executeRaw = jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join(' ');
      if (sql.includes('INSERT INTO leased_work_item')) {
        const [id, consumerName, source, messageId, payloadJson, durableRef] = values;
        leasedStore.push({
          id,
          consumer_name: consumerName,
          source,
          message_id: messageId,
          status: 'RECEIVED',
          payload: JSON.parse(payloadJson),
          durable_ref: durableRef,
          claim_generation: 0n,
          external_status: null,
        });
        return 1;
      }
      if (sql.includes('UPDATE leased_work_item')) {
        const last3 = values.slice(-3);
        const match = leasedStore.find(
          (r) => r.consumer_name === last3[0] && r.source === last3[1] && r.message_id === last3[2],
        );
        if (!match && sql.includes('claim_generation =')) {
          const tail = values.slice(-4);
          const row = leasedStore.find(
            (r) => r.consumer_name === tail[0] && r.source === tail[1] && r.message_id === tail[2],
          );
          if (row) {
            if (sql.includes("status = 'PROCESSED'")) row.status = 'PROCESSED';
            if (sql.includes("status = 'FAILED'")) row.status = 'FAILED';
            if (sql.includes('external_status')) row.external_status = values[0];
            return 1;
          }
        }
      }
      return 1;
    });

    const identityClient: any = {};
    const secureRpc: any = {
      send: jest.fn(async (_c: any, pattern: any) => {
        if (pattern.cmd === CustomerPatterns.GET_CUSTOMER_REFUND_PAYOUT_PROFILE) {
          return { bin: '970436', accountNumber: '0123456789' };
        }
        return { payoutDestinationRef: 'dest:v9:immutable', payoutProfileVersion: 9 };
      }),
    };
    const payosPayoutMock: any = {
      payouts: {
        create: jest.fn().mockRejectedValueOnce(new Error('ETIMEDOUT')),
        list: jest.fn().mockResolvedValueOnce({
          data: [{ id: 'po-batch-1', referenceId: 'res-1' }],
        }),
        get: jest.fn().mockResolvedValueOnce({
          id: 'po-batch-1',
          referenceId: 'res-1',
          approvalState: 'COMPLETED',
          transactions: [{ id: 'po-tx-99', referenceId: 'res-1', state: 'SUCCEEDED', amount: 300_000 }],
        }),
      },
    };

    const refundSvc = new RefundReservationService(
      prisma,
      outboxService,
      identityClient,
      secureRpc,
      payosPayoutMock,
    );
    const controller = new BillingCommandsController(
      prisma,
      new InboxService(),
      outboxService,
      {} as any,
      {} as any,
      refundSvc,
    );

    const cmdRes = await controller.handleReserveAndExecuteViolationRefund({
      commandId: 'cmd-refund-modelb-1',
      source: 'servicehub.contract',
      idempotencyKey: 'idem-refund-modelb-1',
      payload: {
        invoiceId: INVOICE_ID,
        providerId: PROVIDER_ID,
        customerId: CUSTOMER_ID,
        amount: 300_000,
      },
    });
    expect(cmdRes.reservation.status).toBe('RESERVED');
    expect(leasedStore).toHaveLength(1);

    const worker = new BillingLeasedWorker(prisma, new InboxService(), refundSvc);
    const ticked = await worker.tick(5);
    expect(ticked).toBe(1);

    // Timeout during executeRefundReservationWithPayOS must lock reservation & leased item to UNKNOWN
    expect((await prisma.refundReservation.findUnique({ where: { id: 'res-1' } })).status).toBe('UNKNOWN');
    expect(leasedStore[0].external_status).toBe('UNKNOWN');
    expect(leasedStore[0].status).toBe('FAILED');

    // Cron PayOS reconciliation resolves UNKNOWN -> COMMITTED + Ledger without creating duplicate payout
    const rec = await refundSvc.reconcileUnknownRefundReservationsWithPayOS();
    expect(rec).toEqual({ checked: 1, committed: 1, released: 0 });
    expect(payosPayoutMock.payouts.create).toHaveBeenCalledTimes(1);
    expect((await prisma.refundReservation.findUnique({ where: { id: 'res-1' } })).status).toBe('COMMITTED');
    worker.onModuleDestroy();
  });

  it('Financial Safety: prevents over-refund across standalone REFUND Ledger + RefundReservation, blocks double-payout, and creates SettlementAdjustment recovery', async () => {
    const { prisma, outboxService, stores } = makeInMemoryBillingWave5Prisma();
    const inv = stores.invoices.get(INVOICE_ID);
    inv.status = 'PAID';

    // Simulate standalone refund ledger (e.g., CUSTOMER_CANCEL / ACTIVATION_FAIL = 600k)
    // AND an unpaired RefundReservation (400k) -> total 1,000,000 (full invoice total!)
    const activeReservations: any[] = [
      {
        id: 'res-paired-1',
        invoiceId: INVOICE_ID,
        providerId: PROVIDER_ID,
        customerId: CUSTOMER_ID,
        violationCaseId: 'vc-1',
        idempotencyKey: 'cmd:refund:vc-1',
        amount: 400_000,
        status: 'RESERVED',
      },
    ];
    const activeLedgers: any[] = [
      {
        id: 'led-standalone-1',
        invoiceId: INVOICE_ID,
        violationCaseId: null,
        referenceId: `REFUND-${INVOICE_ID}`,
        idempotencyKey: `REFUND-${INVOICE_ID}`,
        type: 'REFUND',
        status: 'PENDING',
        amount: 600_000,
      },
    ];
    const createdAdjustments: any[] = [];

    prisma.refundReservation.findMany = jest.fn(async () => activeReservations);
    prisma.refundReservation.findUnique = jest.fn(async ({ where }: any) =>
      activeReservations.find(
        (r) =>
          (where.id && r.id === where.id) ||
          (where.idempotencyKey && r.idempotencyKey === where.idempotencyKey),
      ) ?? null,
    );
    prisma.refundReservation.update = jest.fn(async ({ where, data }: any) => {
      const idx = activeReservations.findIndex((r) => r.id === where.id);
      activeReservations[idx] = { ...activeReservations[idx], ...data };
      return activeReservations[idx];
    });
    prisma.ledger.findMany = jest.fn(async () => activeLedgers);
    prisma.ledger.findFirst = jest.fn(async () => null);
    prisma.settlementPlan = {
      findUnique: jest.fn(async () => ({ id: 'plan-1', grossPaidAmount: 1_000_000 })),
    };
    prisma.settlementAdjustment = {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => {
        createdAdjustments.push(data);
        return { id: 'adj-1', ...data };
      }),
    };

    const svc = new RefundReservationService(prisma, outboxService);

    // Must REJECT even 1 VND more because 400k + 600k = 1,000,000!
    await expect(
      svc.reserveRefund({
        invoiceId: INVOICE_ID,
        providerId: PROVIDER_ID,
        customerId: CUSTOMER_ID,
        amount: 1,
        idempotencyKey: 'over-refund-attempt',
      }),
    ).rejects.toThrow('vượt quá hạn mức khả dụng (0)');

    // When PayoutsService already owns a PENDING ledger for vc-1, executeRefundReservation refuses duplicate PSP call
    prisma.ledger.findFirst = jest.fn(async () => ({
      id: 'led-owned-by-batch',
      referenceId: `VIOLATION_REFUND:vc-1:${INVOICE_ID}`,
      status: 'PENDING',
    }));
    const pspSpy = jest.fn();
    await expect(svc.executeRefundReservation('res-paired-1', pspSpy)).rejects.toThrow(
      'REFUND_ALREADY_OWNED_BY_LEDGER_BATCH',
    );
    expect(pspSpy).not.toHaveBeenCalled();

    // When no existing batch Ledger owns it, executeRefundReservation succeeds & records provider recovery adjustment
    prisma.ledger.findFirst = jest.fn(async () => null);
    const committed = await svc.executeRefundReservation('res-paired-1', async () => ({
      outcome: 'SUCCESS',
      providerRefundId: 'po-tx-safe-1',
    }));
    expect(committed.status).toBe('COMMITTED');
    expect(createdAdjustments).toHaveLength(1);
    expect(createdAdjustments[0]).toEqual(
      expect.objectContaining({
        type: 'CUSTOMER_REFUND',
        providerRecoveryAmount: 400_000,
        referenceId: 'REFUND_RES_ADJ:res-paired-1',
      }),
    );
  });
});
