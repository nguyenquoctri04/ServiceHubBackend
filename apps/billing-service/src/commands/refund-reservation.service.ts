import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { Prisma } from '@prisma/client-billing';
import { OutboxService, SecureRpcService } from '@app/common';
import { ProviderIdentityPatterns } from '@app/common/constants/provider.patterns';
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

      const [activeReservations, activeLedgers] = await Promise.all([
        tx.refundReservation.aggregate({
          where: {
            invoiceId: input.invoiceId,
            status: {
              in: ['RESERVED', 'SUBMITTED', 'COMMITTED', 'UNKNOWN', 'RECONCILIATION_REQUIRED'],
            },
          },
          _sum: { amount: true },
        }),
        tx.ledger.aggregate({
          where: {
            invoiceId: input.invoiceId,
            type: 'REFUND',
            status: { in: ['PENDING', 'PROCESSING', 'UNKNOWN', 'SUCCEEDED'] },
          },
          _sum: { amount: true },
        }),
      ]);

      const reservedSum = Math.max(
        Number(activeReservations?._sum?.amount ?? 0),
        Number(activeLedgers?._sum?.amount ?? 0),
      );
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
}
