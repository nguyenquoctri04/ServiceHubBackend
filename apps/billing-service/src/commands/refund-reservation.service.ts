import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import type { PayOS, Payout, PayoutTransaction } from '@payos/node';
import { Prisma } from '@prisma/client-billing';
import { OutboxService, SecureRpcService } from '@app/common';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { ProviderIdentityPatterns } from '@app/common/constants/provider.patterns';
import { PAYOS_PAYOUT_CLIENT } from '../payos/payos.provider';
import { PrismaService } from '../prisma/prisma.service';

export interface ReserveRefundInput {
  invoiceId: string;
  paymentId?: string | null;
  violationCaseId?: string | null;
  settlementPlanId?: string | null;
  providerId?: string;
  customerId?: string | null;
  amount: number;
  idempotencyKey: string;
  commandId?: string | null;
  approvalState?: string;
}

export type PspRefundCallResult =
  | { outcome: 'SUCCESS'; providerRefundId: string; rawResponse?: any }
  | { outcome: 'FAILED'; errorMessage?: string; rawResponse?: any }
  | { outcome: 'TIMEOUT'; errorMessage?: string; rawResponse?: any };

@Injectable()
export class RefundReservationService {
  private readonly logger = new Logger(RefundReservationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxService: OutboxService,
    @Optional() @Inject('IDENTITY_SERVICE') private readonly identityClient?: ClientProxy,
    @Optional() private readonly secureRpc?: SecureRpcService,
    @Optional() @Inject(PAYOS_PAYOUT_CLIENT) private readonly payosPayout?: PayOS,
  ) {}

  private runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return typeof (this.prisma as any).$transaction === 'function'
      ? (this.prisma as any).$transaction(fn)
      : fn(this.prisma);
  }

  /**
   * Resolves immutable payout destination reference via Bounded RPC (§4.3)
   * without storing raw bank account numbers in CQRS projections.
   */
  private async resolveImmutablePayoutDestination(
    providerId: string,
  ): Promise<{ payoutDestinationRef: string | null; payoutProfileVersion: number | null }> {
    if (!this.identityClient || !this.secureRpc) {
      return { payoutDestinationRef: null, payoutProfileVersion: null };
    }
    try {
      const res = await this.secureRpc.send<{
        payoutDestinationRef?: string | null;
        payoutProfileVersion?: number | null;
      }>(
        this.identityClient,
        { cmd: ProviderIdentityPatterns.GET_PAYOUT_DESTINATION },
        { providerId },
        3000,
      );
      return {
        payoutDestinationRef: res?.payoutDestinationRef ?? null,
        payoutProfileVersion:
          typeof res?.payoutProfileVersion === 'number' ? res.payoutProfileVersion : null,
      };
    } catch {
      return { payoutDestinationRef: null, payoutProfileVersion: null };
    }
  }

  /**
   * Concurrency-safe Refund Reservation (§4.2):
   * Locks the owning Invoice row with SELECT ... FOR UPDATE, computes
   * availableRefundAmount cleanly, and creates an idempotent RESERVED row.
   */
  async reserveRefund(input: ReserveRefundInput) {
    const requestedAmount = Math.round(Number(input.amount));
    if (!Number.isSafeInteger(requestedAmount) || requestedAmount <= 0) {
      throw new ConflictException('Số tiền hoàn không hợp lệ.');
    }

    const existing = await (this.prisma as any).refundReservation.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });
    if (existing) {
      return existing;
    }

    const lockedInvoiceBeforeRpc = await this.prisma.invoice.findUnique({
      where: { id: input.invoiceId },
      select: { providerId: true },
    });
    const dest = lockedInvoiceBeforeRpc?.providerId
      ? await this.resolveImmutablePayoutDestination(input.providerId || lockedInvoiceBeforeRpc.providerId)
      : { payoutDestinationRef: null, payoutProfileVersion: null };

    return this.runInTx(async (tx) => {
      const dupInTx = await tx.refundReservation.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (dupInTx) {
        return dupInTx;
      }

      let lockedRows: Array<{
        id: string;
        total: any;
        status: string;
        providerId: string;
        customerId: string | null;
      }> = [];
      if (typeof tx.$queryRaw === 'function') {
        lockedRows = await tx.$queryRaw`
          SELECT id::text AS id, total, status, provider_id::text AS "providerId", customer_id::text AS "customerId"
          FROM invoice
          WHERE id = ${input.invoiceId}::uuid
          FOR UPDATE
        `;
      } else {
        const inv = await tx.invoice.findUnique({
          where: { id: input.invoiceId },
          select: { id: true, total: true, status: true, providerId: true, customerId: true },
        });
        if (inv) lockedRows = [inv];
      }

      const invoice = lockedRows[0];
      if (!invoice || invoice.status !== 'PAID') {
        throw new ConflictException('Hóa đơn không tồn tại hoặc chưa ở trạng thái PAID để hoàn tiền.');
      }

      const activeResStatuses = [
        'RESERVED',
        'SUBMITTED',
        'COMMITTED',
        'UNKNOWN',
        'RECONCILIATION_REQUIRED',
      ];
      const activeLedgerStatuses = ['PENDING', 'PROCESSING', 'UNKNOWN', 'SUCCEEDED'];

      let reservedSum = 0;
      if (
        typeof tx.refundReservation?.findMany === 'function' &&
        typeof tx.ledger?.findMany === 'function'
      ) {
        const [activeResRows, activeLedgerRows] = await Promise.all([
          tx.refundReservation.findMany({
            where: {
              invoiceId: input.invoiceId,
              status: { in: activeResStatuses },
            },
            select: { id: true, violationCaseId: true, idempotencyKey: true, amount: true },
          }),
          tx.ledger.findMany({
            where: {
              invoiceId: input.invoiceId,
              type: 'REFUND',
              status: { in: activeLedgerStatuses },
            },
            select: {
              id: true,
              violationCaseId: true,
              referenceId: true,
              idempotencyKey: true,
              amount: true,
            },
          }),
        ]);

        const reservationsSum = (activeResRows || []).reduce(
          (sum: number, row: any) => sum + Number(row.amount || 0),
          0,
        );
        const resByRef = new Set(
          (activeResRows || []).map((row: any) => `REFUND_RES:${row.id}`),
        );
        const resKeys = new Set(
          (activeResRows || []).map((row: any) => row.idempotencyKey).filter(Boolean),
        );

        const standaloneLedgersSum = (activeLedgerRows || []).reduce((sum: number, ledger: any) => {
          const pairedByResId = ledger.referenceId && resByRef.has(ledger.referenceId);
          const pairedByIdemp =
            (ledger.referenceId && resKeys.has(ledger.referenceId)) ||
            (ledger.idempotencyKey && resKeys.has(ledger.idempotencyKey));
          const pairedByViolation =
            ledger.violationCaseId &&
            (activeResRows || []).some(
              (r: any) =>
                r.violationCaseId === ledger.violationCaseId &&
                Math.round(Number(r.amount)) === Math.round(Number(ledger.amount)),
            );
          if (pairedByResId || pairedByIdemp || pairedByViolation) {
            return sum;
          }
          return sum + Number(ledger.amount || 0);
        }, 0);

        reservedSum = reservationsSum + standaloneLedgersSum;
      } else {
        const [activeReservations, activeLedgers] = await Promise.all([
          tx.refundReservation.aggregate({
            where: {
              invoiceId: input.invoiceId,
              status: { in: activeResStatuses },
            },
            _sum: { amount: true },
          }),
          tx.ledger.aggregate({
            where: {
              invoiceId: input.invoiceId,
              type: 'REFUND',
              status: { in: activeLedgerStatuses },
            },
            _sum: { amount: true },
          }),
        ]);

        reservedSum = Math.max(
          Number(activeReservations?._sum?.amount ?? 0),
          Number(activeLedgers?._sum?.amount ?? 0),
        );
      }

      const availableRefundAmount = Math.max(0, Number(invoice.total) - reservedSum);

      if (requestedAmount > availableRefundAmount) {
        throw new ConflictException(
          `Số tiền hoàn (${requestedAmount}) vượt quá hạn mức khả dụng (${availableRefundAmount}).`,
        );
      }

      return tx.refundReservation.create({
        data: {
          invoiceId: invoice.id,
          paymentId: input.paymentId ?? null,
          violationCaseId: input.violationCaseId ?? null,
          settlementPlanId: input.settlementPlanId ?? null,
          providerId: input.providerId ?? invoice.providerId,
          customerId: input.customerId ?? invoice.customerId ?? null,
          payoutDestinationRef: dest.payoutDestinationRef,
          payoutProfileVersion: dest.payoutProfileVersion,
          currency: 'VND',
          amount: requestedAmount,
          status: 'RESERVED',
          approvalState: input.approvalState ?? 'APPROVED',
          idempotencyKey: input.idempotencyKey,
          commandId: input.commandId ?? null,
        },
      });
    });
  }

  /**
   * Executes PSP refund safely:
   * - SUCCESS -> COMMITTED + single idempotent Ledger entry
   * - FAILED -> RELEASED (frees availableRefundAmount)
   * - TIMEOUT -> UNKNOWN (requires reconciliation before any retry — NEVER double-submits)
   */
  async executeRefundReservation(
    reservationId: string,
    callPsp: (reservation: any) => Promise<PspRefundCallResult>,
  ) {
    const claim = await (this.prisma as any).refundReservation.findUnique({
      where: { id: reservationId },
    });
    if (!claim) {
      throw new ConflictException('Không tìm thấy RefundReservation.');
    }
    if (['COMMITTED', 'RELEASED'].includes(claim.status)) {
      return claim;
    }
    if (claim.status === 'UNKNOWN' || claim.status === 'RECONCILIATION_REQUIRED') {
      throw new ConflictException(
        'Giao dịch hoàn tiền đang ở trạng thái UNKNOWN — bắt buộc đối soát PSP trước khi thử lại.',
      );
    }

    // Prevent double refund if PayoutsService or InvoicesService already owns a REFUND Ledger
    // for the same idempotency key or violation case on this invoice.
    if (typeof (this.prisma as any).ledger?.findFirst === 'function') {
      const existingLedger = await (this.prisma as any).ledger.findFirst({
        where: {
          invoiceId: claim.invoiceId,
          type: 'REFUND',
          status: { in: ['PENDING', 'PROCESSING', 'UNKNOWN', 'SUCCEEDED'] },
          referenceId: { not: `REFUND_RES:${reservationId}` },
          OR: [
            ...(claim.idempotencyKey
              ? [{ referenceId: claim.idempotencyKey }, { idempotencyKey: claim.idempotencyKey }]
              : []),
            ...(claim.violationCaseId ? [{ violationCaseId: claim.violationCaseId }] : []),
          ],
        },
      });
      if (existingLedger) {
        if (existingLedger.status === 'SUCCEEDED') {
          return (this.prisma as any).refundReservation.update({
            where: { id: reservationId },
            data: {
              status: 'COMMITTED',
              transactionState: 'SUCCEEDED',
              providerRefundId: existingLedger.externalTransactionId ?? claim.providerRefundId,
            },
          });
        }
        throw new ConflictException(
          `REFUND_ALREADY_OWNED_BY_LEDGER_BATCH:${existingLedger.referenceId}`,
        );
      }
    }

    await (this.prisma as any).refundReservation.updateMany({
      where: { id: reservationId, status: 'RESERVED' },
      data: {
        status: 'SUBMITTED',
        lastAttemptAt: new Date(),
      },
    });

    let pspResult: PspRefundCallResult;
    try {
      pspResult = await callPsp(claim);
    } catch (err: any) {
      pspResult = {
        outcome: 'TIMEOUT',
        errorMessage: err?.message || 'PSP_REQUEST_TIMEOUT',
      };
    }

    const now = new Date();
    if (pspResult.outcome === 'SUCCESS') {
      return this.runInTx(async (tx) => {
        const updated = await tx.refundReservation.update({
          where: { id: reservationId },
          data: {
            status: 'COMMITTED',
            transactionState: 'SUCCEEDED',
            providerRefundId: pspResult.providerRefundId,
            lastProviderResponse: (pspResult.rawResponse ?? { ok: true }) as Prisma.InputJsonValue,
          },
        });

        await tx.ledger.upsert({
          where: { referenceId: `REFUND_RES:${reservationId}` },
          create: {
            providerId: updated.providerId,
            customerId: updated.customerId,
            invoiceId: updated.invoiceId,
            violationCaseId: updated.violationCaseId,
            type: 'REFUND',
            amount: updated.amount,
            currency: updated.currency,
            status: 'SUCCEEDED',
            referenceId: `REFUND_RES:${reservationId}`,
            idempotencyKey: updated.idempotencyKey,
            externalTransactionId: pspResult.providerRefundId,
            payoutDestinationRef: updated.payoutDestinationRef,
            payoutProfileVersion: updated.payoutProfileVersion,
            completedAt: now,
          },
          update: {
            status: 'SUCCEEDED',
            externalTransactionId: pspResult.providerRefundId,
            completedAt: now,
          },
        });

        await this.ensureProviderRefundRecoveryInTx(tx, updated, now);

        return updated;
      });
    }

    if (pspResult.outcome === 'FAILED') {
      return (this.prisma as any).refundReservation.update({
        where: { id: reservationId },
        data: {
          status: 'RELEASED',
          transactionState: 'FAILED',
          lastProviderResponse: (pspResult.rawResponse ?? {
            error: pspResult.errorMessage || 'FAILED',
          }) as Prisma.InputJsonValue,
        },
      });
    }

    this.logger.warn(
      `[RefundReservation] PSP returned TIMEOUT/UNKNOWN for ${reservationId}; locking state to UNKNOWN until reconciled.`,
    );
    return (this.prisma as any).refundReservation.update({
      where: { id: reservationId },
      data: {
        status: 'UNKNOWN',
        transactionState: 'UNKNOWN',
        lastAttemptAt: now,
        lastProviderResponse: (pspResult.rawResponse ?? {
          error: pspResult.errorMessage || 'TIMEOUT',
        }) as Prisma.InputJsonValue,
      },
    });
  }

  /**
   * Reconciles UNKNOWN / RECONCILIATION_REQUIRED RefundReservations against PSP status API.
   */
  async reconcileUnknownReservations(
    queryPspStatus: (reservation: any) => Promise<PspRefundCallResult>,
  ): Promise<{ checked: number; committed: number; released: number }> {
    const unknownRows = await (this.prisma as any).refundReservation.findMany({
      where: { status: { in: ['UNKNOWN', 'RECONCILIATION_REQUIRED'] } },
      take: 50,
      orderBy: { lastAttemptAt: 'asc' },
    });

    let committed = 0;
    let released = 0;
    for (const row of unknownRows) {
      const statusRes = await queryPspStatus(row);
      const now = new Date();
      if (statusRes.outcome === 'SUCCESS') {
        await this.runInTx(async (tx) => {
          await tx.refundReservation.update({
            where: { id: row.id },
            data: {
              status: 'COMMITTED',
              transactionState: 'SUCCEEDED',
              providerRefundId: statusRes.providerRefundId,
            },
          });
          await tx.ledger.upsert({
            where: { referenceId: `REFUND_RES:${row.id}` },
            create: {
              providerId: row.providerId,
              customerId: row.customerId,
              invoiceId: row.invoiceId,
              violationCaseId: row.violationCaseId,
              type: 'REFUND',
              amount: row.amount,
              currency: row.currency,
              status: 'SUCCEEDED',
              referenceId: `REFUND_RES:${row.id}`,
              idempotencyKey: row.idempotencyKey,
              externalTransactionId: statusRes.providerRefundId,
              payoutDestinationRef: row.payoutDestinationRef,
              payoutProfileVersion: row.payoutProfileVersion,
              completedAt: now,
            },
            update: { status: 'SUCCEEDED', completedAt: now },
          });
          await this.ensureProviderRefundRecoveryInTx(tx, row, now);
        });
        committed++;
      } else if (statusRes.outcome === 'FAILED') {
        await (this.prisma as any).refundReservation.update({
          where: { id: row.id },
          data: { status: 'RELEASED', transactionState: 'FAILED' },
        });
        released++;
      }
    }

    return { checked: unknownRows.length, committed, released };
  }

  /**
   * Ensures a SettlementAdjustment (provider recovery) and cancels unreserved SCHEDULED tranches
   * whenever a RefundReservation settles via direct PayOS disbursement so the provider is never
   * paid twice alongside a customer refund.
   */
  private async ensureProviderRefundRecoveryInTx(
    tx: any,
    reservation: any,
    now: Date,
  ): Promise<void> {
    if (typeof tx.settlementPlan?.findUnique !== 'function') return;
    const plan = await tx.settlementPlan.findUnique({
      where: reservation.settlementPlanId
        ? { id: reservation.settlementPlanId }
        : { invoiceId: reservation.invoiceId },
      select: { id: true, grossPaidAmount: true },
    });
    if (!plan || typeof tx.settlementAdjustment?.findFirst !== 'function') return;

    const existingAdj = await tx.settlementAdjustment.findFirst({
      where: {
        settlementPlanId: plan.id,
        type: 'CUSTOMER_REFUND',
        OR: [
          { referenceId: `REFUND_RES_ADJ:${reservation.id}` },
          ...(reservation.violationCaseId
            ? [{ referenceId: `REFUND_ADJUSTMENT:${reservation.violationCaseId}:${reservation.invoiceId}` }]
            : []),
        ],
      },
      select: { id: true },
    });
    if (!existingAdj && typeof tx.settlementAdjustment?.create === 'function') {
      await tx.settlementAdjustment.create({
        data: {
          settlementPlan: { connect: { id: plan.id } },
          invoiceId: reservation.invoiceId,
          providerId: reservation.providerId,
          type: 'CUSTOMER_REFUND',
          basisAmount: Number(plan.grossPaidAmount ?? reservation.amount),
          ratePercent: 0,
          amount: reservation.amount,
          providerRecoveryAmount: reservation.amount,
          providerRecoveredAmount: 0,
          status: 'PENDING',
          referenceId: `REFUND_RES_ADJ:${reservation.id}`,
          reason: `Hoàn tiền khách hàng theo RefundReservation ${reservation.id}`,
          completedAt: null,
        },
      });
    }
  }

  private mapPayosPayoutToCallResult(
    payout: Payout | null | undefined,
    reservationId: string,
  ): PspRefundCallResult {
    if (!payout) {
      return { outcome: 'TIMEOUT', errorMessage: 'PAYOS_PAYOUT_NOT_FOUND' };
    }
    const tx: PayoutTransaction | undefined =
      (payout.transactions ?? []).find((item) => item.referenceId === reservationId) ??
      payout.transactions?.[0];
    const txState = tx?.state;

    if (txState === 'SUCCEEDED' || payout.approvalState === 'COMPLETED') {
      return {
        outcome: 'SUCCESS',
        providerRefundId: tx?.id || payout.id,
        rawResponse: payout,
      };
    }

    if (
      txState === 'FAILED' ||
      txState === 'CANCELLED' ||
      txState === 'REVERSED' ||
      payout.approvalState === 'FAILED' ||
      payout.approvalState === 'CANCELLED' ||
      payout.approvalState === 'REJECTED'
    ) {
      return {
        outcome: 'FAILED',
        errorMessage: tx?.errorMessage || payout.approvalState || 'PAYOS_REFUND_FAILED',
        rawResponse: payout,
      };
    }

    return {
      outcome: 'TIMEOUT',
      errorMessage: `PAYOS_PAYOUT_PENDING:${txState || payout.approvalState || 'PROCESSING'}`,
      rawResponse: payout,
    };
  }

  private async resolveCustomerRefundBankProfile(
    customerId: string,
  ): Promise<{ bin: string | null; accountNumber: string | null }> {
    if (!this.identityClient || !this.secureRpc) {
      return { bin: null, accountNumber: null };
    }
    const profile = await this.secureRpc.send<{
      bin?: string | null;
      accountNumber?: string | null;
    }>(
      this.identityClient,
      { cmd: CustomerPatterns.GET_CUSTOMER_REFUND_PAYOUT_PROFILE },
      { customerId },
      5000,
    );
    return {
      bin: profile?.bin ?? null,
      accountNumber: profile?.accountNumber ?? null,
    };
  }

  /**
   * Executes a RESERVED RefundReservation through PayOS Payouts API (`Model B` Leased Worker entry).
   */
  async executeRefundReservationWithPayOS(reservationId: string) {
    if (!this.payosPayout) {
      throw new ConflictException('PAYOS_PAYOUT_CLIENT_UNAVAILABLE');
    }

    const existing = await (this.prisma as any).refundReservation.findUnique({
      where: { id: reservationId },
    });
    if (!existing) {
      throw new ConflictException('Không tìm thấy RefundReservation.');
    }
    if (['COMMITTED', 'RELEASED'].includes(existing.status)) {
      return existing;
    }

    let bankProfile: { bin: string | null; accountNumber: string | null } = {
      bin: null,
      accountNumber: null,
    };
    if (existing.customerId && existing.status === 'RESERVED') {
      bankProfile = await this.resolveCustomerRefundBankProfile(existing.customerId);
      if (!bankProfile.bin || !bankProfile.accountNumber) {
        throw new ConflictException('CUSTOMER_REFUND_BANK_PROFILE_MISSING');
      }
    }

    return this.executeRefundReservation(reservationId, async (claim) => {
      if (!claim.customerId) {
        return { outcome: 'FAILED', errorMessage: 'MISSING_CUSTOMER_ID' };
      }

      const payout = await Promise.race<Payout>([
        this.payosPayout!.payouts.create(
          {
            referenceId: claim.id,
            amount: Math.round(Number(claim.amount)),
            description: 'Hoan tien ServiceHub',
            toBin: bankProfile.bin!,
            toAccountNumber: bankProfile.accountNumber!,
          },
          claim.idempotencyKey,
        ),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('PAYOS_PAYOUT_TIMEOUT')), 30_000),
        ),
      ]);

      return this.mapPayosPayoutToCallResult(payout, claim.id);
    });
  }

  /**
   * Cron target: polls PayOS payouts API for every UNKNOWN / RECONCILIATION_REQUIRED
   * RefundReservation and finalizes COMMITTED + Ledger or RELEASED cleanly.
   */
  async reconcileUnknownRefundReservationsWithPayOS(): Promise<{
    checked: number;
    committed: number;
    released: number;
  }> {
    if (!this.payosPayout) {
      return { checked: 0, committed: 0, released: 0 };
    }

    return this.reconcileUnknownReservations(async (row) => {
      try {
        const page = await Promise.race([
          this.payosPayout!.payouts.list({
            referenceId: row.id,
            limit: 10,
            offset: 0,
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('PAYOS_LIST_TIMEOUT')), 15_000),
          ),
        ]);

        const matched = (page?.data ?? []).find((item) => item.referenceId === row.id);
        if (!matched) {
          const ageMs = row.lastAttemptAt
            ? Date.now() - new Date(row.lastAttemptAt).getTime()
            : 0;
          if (ageMs > 10 * 60 * 1000) {
            return {
              outcome: 'FAILED',
              errorMessage: 'PAYOS_PAYOUT_NOT_FOUND_AFTER_GRACE',
            };
          }
          return {
            outcome: 'TIMEOUT',
            errorMessage: 'PAYOS_PAYOUT_STILL_INDEXING',
          };
        }

        const detailed = await Promise.race([
          this.payosPayout!.payouts.get(matched.id),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('PAYOS_GET_TIMEOUT')), 15_000),
          ),
        ]);
        return this.mapPayosPayoutToCallResult(detailed, row.id);
      } catch (err: any) {
        this.logger.warn(
          `[RefundReservation] PayOS status inquiry failed for ${row.id}: ${err?.message || err}`,
        );
        return {
          outcome: 'TIMEOUT',
          errorMessage: err?.message || 'PAYOS_INQUIRY_ERROR',
        };
      }
    });
  }
}
