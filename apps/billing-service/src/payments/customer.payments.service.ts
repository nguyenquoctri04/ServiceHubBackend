import {
    Inject,
    Injectable,
    Logger,
    OnModuleDestroy,
    OnModuleInit,
    Optional,
} from "@nestjs/common";
import { ClientProxy, RpcException } from "@nestjs/microservices";
import {
    PayOS,
    type PaymentLink,
    type Webhook,
    type WebhookData,
} from "@payos/node";
import { NotificationPatterns, RedisService, OutboxService, BillingEventPatterns, SecureRpcService } from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { PrismaService } from "../prisma/prisma.service";
import { PAYOS_CLIENT } from "../payos/payos.provider";
import { firstValueFrom, timeout } from "rxjs";
import { PayOSService } from "../payos/payos.service";
import { Prisma } from "@prisma/client-billing";
import { BillingProjectionProducerService } from "../projections/billing-projection-producer.service";

const RECONCILE_SCHEDULE_KEY = "payments:reconcile:schedule";
const RECONCILE_HASH_PREFIX = "payment:reconcile:";
const LEGACY_RECONCILE_TTL_SECONDS = 3 * 24 * 60 * 60;
const RECONCILE_TTL_SECONDS = 20 * 60;
const STATUS_CHECK_COOLDOWN_SECONDS = 90;
const FIRST_CHECK_DELAY_MS = 2 * 60_000;
const RECHECK_DELAY_MS = 2 * 60_000;
const WORKER_INTERVAL_MS = 10_000;
const WORKER_BATCH_SIZE = 50;
const WORKER_CONCURRENCY = 5;
const WORKER_LEASE_MS = 60_000;

interface SettlementContractContext {
    id: string;
    billingPeriods?: Array<{ id: string; periodStart: string; periodEnd: string }>;
    service?: { billingRule?: { billingFrequency?: string } };
    contract?: { startDate?: string; endDate?: string | null };
}

/** Trả về mốc 00:00 theo ngày Việt Nam chứa thời điểm đầu vào. */
function startOfVietnamDay(value: Date): Date {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Ho_Chi_Minh",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(value);
    const dateParts = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return new Date(`${dateParts.year}-${dateParts.month}-${dateParts.day}T00:00:00+07:00`);
}

@Injectable()
export class CustomerPaymentsService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(CustomerPaymentsService.name);
    private workerTimer?: NodeJS.Timeout;
    private isProcessingDueLinks = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly redis: RedisService,
        private readonly payOSService: PayOSService,
        private readonly outboxService: OutboxService,
        @Inject(PAYOS_CLIENT) private readonly payOS: PayOS,
        @Inject("NOTIFICATION_SERVICE")
        private readonly notificationClient: ClientProxy,
        @Inject("CONTRACT_SERVICE")
        private readonly contractClient: ClientProxy,
        private readonly secureRpc: SecureRpcService,
        @Optional() private readonly syncProducer?: BillingProjectionProducerService,
    ) { }

    onModuleInit() {
        this.workerTimer = setInterval(() => {
            void this.processDuePaymentLinks();
        }, WORKER_INTERVAL_MS);
        this.workerTimer.unref();
        void this.processDuePaymentLinks();
    }

    onModuleDestroy() {
        if (this.workerTimer) clearInterval(this.workerTimer);
    }

    async scheduleReconciliation(
        invoiceId: string,
        paymentLinkId: string,
    ) {
        const now = Date.now();
        const nextCheckAt = now + FIRST_CHECK_DELAY_MS;
        const expiresAt = now + RECONCILE_TTL_SECONDS * 1000;
        const client = this.redis.getClient();
        const hashKey = this.getHashKey(paymentLinkId);

        const metadata: Record<string, string> = {
            invoiceId,
            nextCheckAt: String(nextCheckAt),
            expiresAt: String(expiresAt),
        };
        await client
            .multi()
            .hdel(hashKey, "attempts")
            .hset(hashKey, metadata)
            .expire(hashKey, RECONCILE_TTL_SECONDS)
            .zadd(RECONCILE_SCHEDULE_KEY, nextCheckAt, paymentLinkId)
            .exec();
    }

    async getPaymentLinkData(paymentLinkId: string) {
        const [checkoutUrl, qrCode] = await this.redis
            .getClient()
            .hmget(this.getHashKey(paymentLinkId), "checkoutUrl", "qrCode");
        if (!checkoutUrl || !qrCode) return null;
        return { checkoutUrl, qrCode };
    }

    async removeReconciliation(paymentLinkId: string) {
        const client = this.redis.getClient();
        await client
            .multi()
            .del(this.getHashKey(paymentLinkId))
            .zrem(RECONCILE_SCHEDULE_KEY, paymentLinkId)
            .exec();
    }

    async handlePayOsWebhook(body: Webhook) {
        let webhookData: WebhookData;
        try {
            webhookData = await this.payOS.webhooks.verify(body);
        } catch {
            throw new RpcException({
                statusCode: 400,
                message: "Webhook PayOS không hợp lệ.",
            });
        }

        // PayOS also sends signed test or unsuccessful notifications. Acknowledge
        // them, but only reconcile a successful payment notification.
        if (!body.success || webhookData.code !== "00") {
            return { code: "00", desc: "success" };
        }

        const paymentLinkId = webhookData.paymentLinkId;
        try {
            const payment = await this.prisma.payment.findUnique({
                where: { paymentLinkId },
                include: { invoice: true },
            });
            const invoice = payment?.invoice;
            const cachedInvoiceId = await this.getInvoiceId(paymentLinkId);

            // PayOS sends a signed sample webhook while confirming a webhook URL.
            // Unknown links are acknowledged so that this validation request succeeds.
            if (!payment || !invoice || (cachedInvoiceId && cachedInvoiceId !== invoice.id)) {
                return { code: "00", desc: "success" };
            }

            if (invoice.status === "PAID") {
                await this.removeReconciliation(paymentLinkId);
                return { code: "00", desc: "success" };
            }

            const link: PaymentLink =
                await this.payOS.paymentRequests.get(paymentLinkId);

            // ========== Test xong bỏ comment chỗ này ==========
            if (
                link.status === "PAID"
                && link.amountPaid >= Number(invoice.total)
            ) {
                const updated = await this.markInvoicePaid(
                    invoice.id,
                    paymentLinkId,
                    this.getPaidAt(link),
                    link.amountPaid,
                );
                await this.removeReconciliation(paymentLinkId);
                if (updated && invoice.customerId) {
                    await this.notifyPaymentCompleted(
                        invoice.customerId,
                        invoice.id,
                        paymentLinkId,
                    );
                }
            }
        } catch (error) {
            this.logger.error(
                `PayOS webhook reconciliation failed for link ${paymentLinkId}`,
                error instanceof Error ? error.stack : String(error),
            );
            // Return an error so PayOS can retry. Database updates are idempotent.
            throw error;
        }

        return { code: "00", desc: "success" };
    }

    async checkPaymentStatus(invoiceId: string, paymentLinkId: string) {
        const payment = await this.prisma.payment.findUnique({
            where: { paymentLinkId },
            include: { invoice: true },
        });
        if (!payment || payment.invoiceId !== invoiceId) {
            throw new RpcException({
                statusCode: 404,
                message: "Không tìm thấy giao dịch thanh toán.",
            });
        }
        if (payment.invoice.status === "PAID") {
            await this.removeReconciliation(paymentLinkId);
            return {
                checked: false,
                invoiceStatus: "PAID",
                paymentStatus: payment.status,
            };
        }

        const lockKey = `payment:status-check:${paymentLinkId}`;
        const lock = await this.redis
            .getClient()
            .set(lockKey, "1", "EX", STATUS_CHECK_COOLDOWN_SECONDS, "NX");
        if (lock !== "OK") {
            return {
                checked: false,
                invoiceStatus: payment.invoice.status,
                paymentStatus: payment.status,
                retryAfterSeconds: STATUS_CHECK_COOLDOWN_SECONDS,
            };
        }

        const link = await this.payOSService.getPaymentLinkStatus(paymentLinkId);
        const amountPaidInFull =
            link.amountPaid >= Number(payment.invoice.total);

        // ========== Test xong bỏ comment chỗ này ==========
        if (link.status === "PAID"
            && amountPaidInFull
        ) {
            const updated = await this.markInvoicePaid(
                invoiceId,
                paymentLinkId,
                link.paidAt ? new Date(link.paidAt) : new Date(),
                link.amountPaid,
            );
            await this.removeReconciliation(paymentLinkId);
            if (updated && payment.invoice.customerId) {
                await this.notifyPaymentCompleted(
                    payment.invoice.customerId,
                    invoiceId,
                    paymentLinkId,
                );
            }
            return {
                checked: true,
                invoiceStatus: payment.invoice.status === "CANCELLED" ? "CANCELLED" : (updated ? "PAID" : payment.invoice.status),
                paymentStatus: "SUCCESS",
                payOSStatus: link.status,
                settledAfterCancel: payment.invoice.status === "CANCELLED",
            };
        }

        if (["CANCELLED", "EXPIRED", "FAILED"].includes(link.status)) {
            await this.markPaymentFailed(invoiceId, paymentLinkId);
            await this.removeReconciliation(paymentLinkId);
        }

        return {
            checked: true,
            invoiceStatus: payment.invoice.status,
            paymentStatus: ["CANCELLED", "EXPIRED", "FAILED"].includes(
                link.status,
            )
                ? "FAILED"
                : payment.status,
            payOSStatus: link.status,
        };
    }

    private async processDuePaymentLinks() {
        if (this.isProcessingDueLinks) return;
        this.isProcessingDueLinks = true;

        try {
            const now = Date.now();
            const links = await this.claimDuePaymentLinks(now);
            for (
                let index = 0;
                index < links.length;
                index += WORKER_CONCURRENCY
            ) {
                const batch = links.slice(index, index + WORKER_CONCURRENCY);
                const results = await Promise.allSettled(
                    batch.map((paymentLinkId) =>
                        this.reconcilePaymentLink(paymentLinkId),
                    ),
                );
                for (const result of results) {
                    if (result.status === "rejected") {
                        this.logger.error(
                            "Failed to reconcile a payment link",
                            result.reason instanceof Error
                                ? result.reason.stack
                                : String(result.reason),
                        );
                    }
                }
            }
        } catch (error) {
            this.logger.error(
                "Payment reconciliation worker failed",
                error instanceof Error ? error.stack : String(error),
            );
        } finally {
            this.isProcessingDueLinks = false;
        }
    }

    private async claimDuePaymentLinks(now: number): Promise<string[]> {
        // Claim due entries atomically. If a process dies, its lease expires and
        // another worker can retry the link after WORKER_LEASE_MS.
        const claimScript = `
            local members = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[3])
            for _, member in ipairs(members) do
                redis.call('ZADD', KEYS[1], ARGV[2], member)
            end
            return members
        `;
        const result = await this.redis
            .getClient()
            .eval(
                claimScript,
                1,
                RECONCILE_SCHEDULE_KEY,
                String(now),
                String(now + WORKER_LEASE_MS),
                String(WORKER_BATCH_SIZE),
            );
        return Array.isArray(result) ? result.map(String) : [];
    }

    private async reconcilePaymentLink(paymentLinkId: string) {
        const client = this.redis.getClient();
        const hashKey = this.getHashKey(paymentLinkId);
        const metadata = await client.hgetall(hashKey);
        if (!metadata.invoiceId || !metadata.expiresAt) {
            await this.removeReconciliation(paymentLinkId);
            return;
        }

        let expiresAt = Number(metadata.expiresAt);
        const now = Date.now();
        if (
            metadata.attempts !== undefined ||
            expiresAt - now > RECONCILE_TTL_SECONDS * 1000
        ) {
            // Bound entries created by the previous three-day policy as well.
            expiresAt =
                expiresAt - LEGACY_RECONCILE_TTL_SECONDS * 1000 +
                RECONCILE_TTL_SECONDS * 1000;
            if (!Number.isFinite(expiresAt) || expiresAt <= now) {
                await this.removeReconciliation(paymentLinkId);
                return;
            }
            await client
                .multi()
                .hdel(hashKey, "attempts")
                .hset(hashKey, { expiresAt: String(expiresAt) })
                .expire(hashKey, Math.ceil((expiresAt - now) / 1000))
                .exec();
        }
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
            await this.removeReconciliation(paymentLinkId);
            return;
        }

        try {
            const payment = await this.prisma.payment.findUnique({
                where: { paymentLinkId },
                include: { invoice: true },
            });
            const invoice = payment?.invoice;

            if (!payment || !invoice || invoice.id !== metadata.invoiceId) {
                await this.removeReconciliation(paymentLinkId);
                return;
            }

            if (invoice.status === "PAID") {
                await this.removeReconciliation(paymentLinkId);
                return;
            }

            const link: PaymentLink =
                await this.payOS.paymentRequests.get(paymentLinkId);

            // ========== Test xong bỏ comment chỗ này ==========
            if (
                link.status === "PAID"
                && link.amountPaid >= Number(invoice.total)
            ) {
                const updated = await this.markInvoicePaid(
                    invoice.id,
                    paymentLinkId,
                    this.getPaidAt(link),
                    link.amountPaid,
                );
                await this.removeReconciliation(paymentLinkId);
                if (updated && invoice.customerId) {
                    await this.notifyPaymentCompleted(
                        invoice.customerId,
                        invoice.id,
                        paymentLinkId,
                    );
                }
                return;
            }

            if (
                link.status === "EXPIRED" ||
                link.status === "CANCELLED" ||
                link.status === "FAILED"
            ) {
                await this.markPaymentFailed(invoice.id, paymentLinkId);
                await this.removeReconciliation(paymentLinkId);
                return;
            }

            // Check at a fixed interval, but only during the 20-minute window
            // opened by link creation or an explicit customer status check.
            await this.reschedule(paymentLinkId, expiresAt);
        } catch (error) {
            this.logger.warn(
                `Unable to check PayOS link ${paymentLinkId}; will retry: ${error instanceof Error ? error.message : String(error)}`,
            );
            await this.reschedule(paymentLinkId, expiresAt);
        }
    }

    private async reschedule(
        paymentLinkId: string,
        expiresAt: number,
    ) {
        const nextCheckAt = Date.now() + RECHECK_DELAY_MS;
        if (nextCheckAt > expiresAt) {
            await this.removeReconciliation(paymentLinkId);
            return;
        }
        const ttlSeconds = Math.max(
            1,
            Math.ceil((expiresAt - Date.now()) / 1000),
        );
        const client = this.redis.getClient();
        await client
            .multi()
            .hset(this.getHashKey(paymentLinkId), {
                nextCheckAt: String(nextCheckAt),
            })
            .expire(this.getHashKey(paymentLinkId), ttlSeconds)
            .zadd(RECONCILE_SCHEDULE_KEY, nextCheckAt, paymentLinkId)
            .exec();
    }

    async markInvoicePaid(
        invoiceId: string,
        paymentLinkId: string,
        paidAt: Date,
        amountPaid: number,
    ): Promise<boolean> {
        const payment = await this.prisma.payment.findUnique({
            where: { paymentLinkId },
            include: { invoice: true },
        });
        const settlementContext = payment?.invoice.contractId && payment.invoice.purpose !== "CONTRACT_DEPOSIT"
            ? await this.getSettlementContractContext(
                  payment.invoice.customerId,
                  payment.invoice.contractId,
              )
            : null;
        return this.prisma.$transaction(async (tx) => {
            return this.markInvoicePaidInTransaction(
                tx,
                invoiceId,
                paymentLinkId,
                paidAt,
                amountPaid,
                settlementContext,
            );
        });
    }

    async markInvoicePaidInTransaction(
        tx: Prisma.TransactionClient,
        invoiceId: string,
        paymentLinkId: string,
        paidAt: Date,
        amountPaid: number,
        settlementContext: SettlementContractContext | null = null,
    ): Promise<boolean> {
        const payment = await tx.payment.findUnique({
            where: { paymentLinkId },
            include: { invoice: true },
        });
        if (
            !payment ||
            payment.invoiceId !== invoiceId ||
            !Number.isFinite(amountPaid)
        ) {
            return false;
        }

        if (
            payment.invoice.contractId &&
            ["CONTRACT_PREPAYMENT", "CONTRACT_DEPOSIT"].includes(payment.invoice.purpose)
        ) {
            // Serialize payments for the same contract so two simultaneous invoice payments
            // cannot both miss the final all-paid condition.
            await tx.$queryRaw<Array<{ id: string }>>`
                SELECT id::text AS id
                FROM invoice
                WHERE contract_id = ${payment.invoice.contractId}::uuid
                ORDER BY id
                FOR UPDATE
            `;
        } else {
            // Lock individual invoice row to prevent CANCELLED/PAID race on SETTLED_AFTER_CANCEL
            await tx.$queryRaw<Array<{ id: string }>>`
                SELECT id::text AS id
                FROM invoice
                WHERE id = ${invoiceId}::uuid
                FOR UPDATE
            `;
        }

        if (typeof tx.invoice?.findUnique === "function") {
            const freshInvoice = await tx.invoice.findUnique({
                where: { id: invoiceId },
            });
            if (freshInvoice) {
                payment.invoice = { ...payment.invoice, ...freshInvoice };
            }
        }

        if (payment.invoice.status === "CANCELLED") {
            const existingLateSettlement = await tx.ledger.findUnique({
                where: { referenceId: `LATE_SETTLEMENT:${invoiceId}:${payment.id}` },
                select: { id: true },
            });

            await tx.payment.update({
                where: { id: payment.id },
                data: {
                    paymentMethod: "TRANSFER",
                    status: "SUCCESS",
                    settledAfterCancelAt: payment.settledAfterCancelAt ?? paidAt,
                    paidAt: payment.paidAt ?? paidAt,
                },
            });

            if (typeof tx.invoice?.update === "function") {
                await tx.invoice.update({
                    where: { id: invoiceId },
                    data: { settledAfterCancelAt: paidAt },
                });
            }

            if (!existingLateSettlement) {
                const recordedAt = new Date();
                await tx.ledger.upsert({
                    where: {
                        referenceId: `LATE_SETTLEMENT:${invoiceId}:${payment.id}`,
                    },
                    create: {
                        providerId: payment.invoice.providerId,
                        customerId: payment.invoice.customerId,
                        invoiceId: payment.invoice.id,
                        type: payment.invoice.purpose === "CONTRACT_DEPOSIT" ? "DEPOSIT" : "INCOME",
                        amount: amountPaid,
                        currency: "VND",
                        status: "SUCCEEDED",
                        referenceId: `LATE_SETTLEMENT:${invoiceId}:${payment.id}`,
                        errorMessage: "SETTLED_AFTER_CANCEL: PayOS payment received after invoice cancellation.",
                        createdAt: recordedAt,
                        updatedAt: recordedAt,
                        completedAt: paidAt,
                    },
                    update: {
                        amount: amountPaid,
                        status: "SUCCEEDED",
                        updatedAt: recordedAt,
                        completedAt: paidAt,
                    },
                });

                const refundRef = `LATE_SETTLEMENT_REFUND:${invoiceId}:${payment.id}`;
                await tx.ledger.upsert({
                    where: { referenceId: refundRef },
                    create: {
                        providerId: payment.invoice.providerId,
                        customerId: payment.invoice.customerId,
                        invoiceId: payment.invoice.id,
                        type: "REFUND",
                        amount: amountPaid,
                        currency: "VND",
                        status: "PENDING",
                        referenceId: refundRef,
                        idempotencyKey: `late-settlement-refund:${invoiceId}:${payment.id}`,
                        errorMessage: "SETTLED_AFTER_CANCEL: MANUAL_INTERVENTION_REQUIRED",
                        createdAt: recordedAt,
                        updatedAt: recordedAt,
                    },
                    update: {},
                });

                await this.outboxService.publishLocal(tx, {
                    eventType: BillingEventPatterns.REFUND_REQUESTED,
                    aggregateType: "INVOICE",
                    aggregateId: payment.invoice.id,
                    aggregateRevision: (payment.invoice.revision || 1) + 1,
                    orderingKey: payment.invoice.contractId || payment.invoice.id,
                    payload: {
                        invoiceId: payment.invoice.id,
                        invoiceNumber: payment.invoice.invoiceNumber,
                        contractId: payment.invoice.contractId,
                        customerId: payment.invoice.customerId,
                        providerId: payment.invoice.providerId,
                        paymentId: payment.id,
                        paymentLinkId,
                        amount: amountPaid,
                        status: "SETTLED_AFTER_CANCEL",
                        actionRequired: "MANUAL_INTERVENTION_REQUIRED",
                        paidAt: (payment.paidAt ?? paidAt).toISOString(),
                    },
                });
            }

            this.logger.warn(
                `[W0-01] PayOS late payment SETTLED_AFTER_CANCEL recorded for cancelled invoice ${invoiceId} (paymentLinkId=${paymentLinkId}).`,
            );
            return false;
        }

        let transitionedToPaid = false;
        if (payment.invoice.status !== "PAID") {
            const invoiceUpdate = await tx.invoice.updateMany({
                where: { id: invoiceId, status: { in: ["UNPAID", "OVERDUE"] } },
                data: { status: "PAID", revision: { increment: 1 }, updatedAt: new Date() },
            });
            transitionedToPaid = invoiceUpdate.count === 1;

            if (!transitionedToPaid) {
                const currentInvoice = await tx.invoice.findUnique({
                    where: { id: invoiceId },
                    select: { status: true },
                });
                if (currentInvoice?.status !== "PAID") return false;
            }
        }

        await tx.payment.update({
            where: { id: payment.id },
            data: {
                paymentMethod: "TRANSFER",
                status: "SUCCESS",
                paidAt: payment.paidAt ?? paidAt,
            },
        });

        // Ghi Outbox để kích hoạt Hợp đồng và phát tán sự kiện (Saga)
        let emittedInvoicePaidEvent = false;
        if (
            transitionedToPaid &&
            payment.invoice.contractId &&
            ["CONTRACT_PREPAYMENT", "CONTRACT_DEPOSIT"].includes(payment.invoice.purpose)
        ) {
            const requiredInvoices = await tx.invoice.aggregate({
                where: {
                    contractId: payment.invoice.contractId,
                    purpose: { in: ["CONTRACT_PREPAYMENT", "CONTRACT_DEPOSIT"] },
                    status: { not: "CANCELLED" },
                },
                _max: { requiredPaymentCount: true },
            });
            const paidRequiredInvoiceCount = await tx.invoice.count({
                where: {
                    contractId: payment.invoice.contractId,
                    purpose: { in: ["CONTRACT_PREPAYMENT", "CONTRACT_DEPOSIT"] },
                    status: "PAID",
                },
            });
            const expectedPaymentCount = requiredInvoices._max.requiredPaymentCount ?? 1;
            // Chỉ phát sự kiện kích hoạt khi tất cả hóa đơn bắt buộc (cọc/trả trước) đã thanh toán.
            if (paidRequiredInvoiceCount >= expectedPaymentCount) {
                const paidRequiredInvoices = await tx.invoice.findMany({
                    where: {
                        contractId: payment.invoice.contractId,
                        purpose: { in: ["CONTRACT_PREPAYMENT", "CONTRACT_DEPOSIT"] },
                        status: "PAID",
                    },
                    select: {
                        payments: {
                            where: { status: "SUCCESS" },
                            select: { paidAt: true },
                        },
                    },
                });
                const successfulPaidAt = paidRequiredInvoices
                    .flatMap((invoice) => invoice.payments.map((item) => item.paidAt))
                    .filter((value): value is Date => value instanceof Date)
                    .sort((a, b) => b.getTime() - a.getTime());
                const latestRequiredPaidAt = successfulPaidAt.length >= expectedPaymentCount
                    ? successfulPaidAt[0]
                    : null;
                await this.outboxService.publishLocal(tx, {
                    eventType: BillingEventPatterns.INVOICE_PAID,
                    aggregateType: 'INVOICE',
                    aggregateId: invoiceId,
                    aggregateRevision: (payment.invoice.revision || 1) + 1,
                    orderingKey: payment.invoice.contractId,
                    payload: {
                        invoiceId,
                        invoiceNumber: payment.invoice.invoiceNumber,
                        contractId: payment.invoice.contractId,
                        customerId: payment.invoice.customerId,
                        providerId: payment.invoice.providerId,
                        purpose: payment.invoice.purpose,
                        status: 'PAID',
                        total: Number(payment.invoice.total),
                        paidAmount: amountPaid,
                        amount: Number(payment.invoice.total),
                        requiredPaymentsComplete: true,
                        paymentMethod: 'TRANSFER',
                        paidAt: latestRequiredPaidAt?.toISOString() ?? null,
                    },
                });
                emittedInvoicePaidEvent = true;
            }
        }

        if (transitionedToPaid && !emittedInvoicePaidEvent) {
            await this.syncProducer?.enqueueInvoiceSummarySynced(tx, {
                id: payment.invoice.id,
                contractId: payment.invoice.contractId,
                providerId: payment.invoice.providerId,
                customerId: payment.invoice.customerId,
                purpose: payment.invoice.purpose,
                status: 'PAID',
                total: payment.invoice.total,
                paidAmount: amountPaid,
                paidAt: payment.paidAt ?? paidAt,
                revision: (payment.invoice.revision || 1) + 1,
            });
        }

        // One credit record per invoice makes repeated webhooks/retries idempotent.
        // Keep its amount equal to PayOS's cumulative amount paid, not Invoice.total.
        const recordedAt = new Date();
        await tx.ledger.upsert({
            where: {
                referenceId: `INVOICE_PAYMENT:${payment.invoice.id}`,
            },
            create: {
                providerId: payment.invoice.providerId,
                invoiceId: payment.invoice.id,
                type: payment.invoice.purpose === "CONTRACT_DEPOSIT" ? "DEPOSIT" : "INCOME",
                amount: amountPaid,
                currency: "VND",
                status: "SUCCEEDED",
                referenceId: `INVOICE_PAYMENT:${payment.invoice.id}`,
                createdAt: recordedAt,
                updatedAt: recordedAt,
                completedAt: paidAt,
            },
            update: {
                amount: amountPaid,
                status: "SUCCEEDED",
                updatedAt: recordedAt,
                completedAt: paidAt,
            },
        });

        if (payment.invoice.purpose !== "CONTRACT_DEPOSIT") {
            await this.ensureSettlementPlan(
                tx,
                payment,
                amountPaid,
                payment.paidAt ?? paidAt,
                settlementContext,
            );
        }

        if (transitionedToPaid) {
            await this.outboxService.publishLocal(tx, {
                eventType: BillingEventPatterns.PAYMENT_RECEIVED,
                aggregateType: "INVOICE",
                aggregateId: payment.invoice.id,
                aggregateRevision: (payment.invoice.revision || 1) + 1,
                orderingKey: payment.invoice.contractId || payment.invoice.id,
                payload: {
                    invoiceId: payment.invoice.id,
                    invoiceNumber: payment.invoice.invoiceNumber,
                    contractId: payment.invoice.contractId,
                    customerId: payment.invoice.customerId,
                    providerId: payment.invoice.providerId,
                    amount: amountPaid,
                    paidAt: (payment.paidAt ?? paidAt).toISOString(),
                },
            });
        }

        return transitionedToPaid;
    }

    private async getSettlementContractContext(
        customerId: string | null,
        contractId: string,
    ): Promise<SettlementContractContext> {
        if (!customerId) {
            throw new Error(`Invoice contract ${contractId} has no customer.`);
        }
        return this.secureRpc.send<SettlementContractContext>(
            this.contractClient,
            { cmd: CustomerPatterns.GET_USED_SERVICE_DETAIL },
            { customerId, contractId },
            10_000,
        );
    }

    private async ensureSettlementPlan(
        tx: Prisma.TransactionClient,
        payment: Prisma.PaymentGetPayload<{ include: { invoice: true } }>,
        grossPaidAmount: number,
        paidAt: Date,
        context: SettlementContractContext | null,
    ) {
        const invoice = payment.invoice;
        if (await tx.settlementPlan.findUnique({ where: { invoiceId: invoice.id } })) {
            return;
        }

        const frequency = context?.service?.billingRule?.billingFrequency;
        const paymentKind = frequency === "RECURRING" ? "PERIODIC" : "ONE_TIME";
        const period = context?.billingPeriods?.find(
            (candidate) => candidate.id === invoice.billingPeriodId,
        );
        const contractStartAt = context?.contract?.startDate
            ? new Date(context.contract.startDate)
            : null;
        const contractEndAt = context?.contract?.endDate
            ? new Date(context.contract.endDate)
            : null;
        const periodStartAt = period ? new Date(period.periodStart) : null;
        const periodEndAt = period ? new Date(period.periodEnd) : null;
        const isFinalSettlement = invoice.purpose === "CONTRACT_SETTLEMENT";
        if (
            paymentKind === "PERIODIC" &&
            !isFinalSettlement &&
            (!periodStartAt || !periodEndAt)
        ) {
            throw new Error(`Invoice ${invoice.id} is missing its contract billing period.`);
        }
        const isFinalContractPeriod = Boolean(
            paymentKind === "PERIODIC" &&
            periodEndAt &&
            contractEndAt &&
            startOfVietnamDay(periodEndAt).getTime() >=
                startOfVietnamDay(contractEndAt).getTime(),
        );
        const wasOverdueAtPayment = invoice.status === "OVERDUE";
        const tranches: Array<{ sequence: number; kind: "FINAL" | "OVERDUE_FULL"; amount: number; dueAt: Date }> = [];

        if (!context) {
            tranches.push({
                sequence: 1,
                kind: "OVERDUE_FULL",
                amount: grossPaidAmount,
                dueAt: startOfVietnamDay(paidAt),
            });
        } else {
            const thresholdEnd =
                isFinalSettlement || paymentKind === "ONE_TIME" || isFinalContractPeriod
                    ? (contractEndAt ?? periodEndAt ?? paidAt)
                    : periodEndAt;
            if (!thresholdEnd) {
                throw new Error(`Invoice ${invoice.id} has no contract/period end date for payout scheduling.`);
            }
            const threeDaysAfterEnd = startOfVietnamDay(
                new Date(thresholdEnd.getTime() + 3 * 24 * 60 * 60 * 1000),
            );
            const paidDay = startOfVietnamDay(paidAt);
            // Release the full amount on the payment day when it arrived after the hold period.
            const dueAt = paidDay > threeDaysAfterEnd ? paidDay : threeDaysAfterEnd;
            tranches.push({
                sequence: 1,
                kind: "FINAL",
                amount: grossPaidAmount,
                dueAt,
            });
        }
        await tx.settlementPlan.create({
            data: {
                invoiceId: invoice.id,
                paymentId: payment.id,
                providerId: invoice.providerId,
                contractId: invoice.contractId,
                billingPeriodId: invoice.billingPeriodId,
                paymentKind,
                grossPaidAmount,
                paidAt,
                wasOverdueAtPayment,
                contractStartAt,
                contractEndAt,
                periodStartAt,
                periodEndAt,
                ruleVersion: "SETTLEMENT_V2_FULL_HOLD",
                tranches: {
                    create: tranches.map((tranche) => ({
                        ...tranche,
                        invoiceId: invoice.id,
                        providerId: invoice.providerId,
                    })),
                },
            },
        });
    }

    private async markPaymentFailed(invoiceId: string, paymentLinkId: string) {
        await this.prisma.$transaction(async (tx) => {
            const payment = await tx.payment.findUnique({
                where: { paymentLinkId },
            });
            if (payment?.invoiceId === invoiceId) {
                await tx.payment.update({
                    where: { id: payment.id },
                    data: { status: "FAILED", paidAt: null },
                });
            }
        });
    }

    private async notifyPaymentCompleted(
        userId: string,
        invoiceId: string,
        paymentLinkId: string,
    ) {
        try {
            await this.secureRpc.send(
                this.notificationClient,
                { cmd: NotificationPatterns.PAYMENT_COMPLETED },
                { userId, invoiceId, paymentLinkId },
                3_000,
            );
        } catch (error) {
            // The DB transaction is already committed; do not make PayOS retry
            // a successful payment just because socket delivery is unavailable.
            this.logger.warn(
                `Could not emit payment completion for invoice ${invoiceId}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    private async getInvoiceId(paymentLinkId: string) {
        const invoiceId = await this.redis
            .getClient()
            .hget(this.getHashKey(paymentLinkId), "invoiceId");
        return invoiceId;
    }

    private getPaidAt(link: PaymentLink): Date {
        const transactions = link.transactions
            .map((transaction) => transaction.transactionDateTime)
            .filter(Boolean)
            .sort();
        const latestTransaction = transactions[transactions.length - 1];
        if (!latestTransaction) return new Date();

        const vietnamDateTime = latestTransaction.includes("T")
            ? latestTransaction
            : latestTransaction.replace(" ", "T");
        const date = new Date(
            /(?:Z|[+-]\d{2}:?\d{2})$/.test(vietnamDateTime)
                ? vietnamDateTime
                : `${vietnamDateTime}+07:00`,
        );
        return Number.isNaN(date.getTime()) ? new Date() : date;
    }

    private getHashKey(paymentLinkId: string) {
        return `${RECONCILE_HASH_PREFIX}${paymentLinkId}`;
    }
}
