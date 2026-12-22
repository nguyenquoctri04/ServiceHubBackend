import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { Cron } from "@nestjs/schedule";
import type { PayOS, Payout, PayoutBatchRequest } from "@payos/node";
import {
    type LedgerStatus,
    type PayoutBatchStatus,
    Prisma,
} from "@prisma/client-billing";
import {
    CommandPatterns,
    DEFAULT_TENANT_SCOPE,
    NotificationPatterns,
    OutboxService,
    RedisService,
    SecureRpcService,
    deriveCommandIdempotencyKey,
} from "@app/common";
import { ProviderIdentityPatterns } from "@app/common/constants/provider.patterns";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { createHash, randomUUID } from "node:crypto";
import { firstValueFrom, from, timeout } from "rxjs";
import { PrismaService } from "../prisma/prisma.service";
import { PAYOS_PAYOUT_CLIENT } from "../payos/payos.provider";
import { BillingProjectionProducerService } from "../projections/billing-projection-producer.service";
import { RefundReservationService } from "../commands/refund-reservation.service";

const PAYOUT_RETRY_QUEUE_KEY = "payouts:retry:queue";
const PAYOUT_RETRY_PROCESSING_KEY = "payouts:retry:processing";
const PAYOUT_RETRY_LOCK_KEY = "payouts:retry:worker:lock";
const PAYOUT_RETRY_DEDUPE_PREFIX = "payouts:retry:dedupe:";
const PAYOUT_RETRY_DONE_PREFIX = "payouts:retry:done:";
const PAYOUT_RETRY_DEDUPE_TTL_SECONDS = 90 * 24 * 60 * 60;
const PAYOUT_RETRY_DONE_TTL_SECONDS = 365 * 24 * 60 * 60;
const CUSTOMER_REFUND_WORKER_LOCK_KEY = "billing:customer-refunds:daily-lock";
const CUSTOMER_REFUND_PAGE_SIZE = 100;
const PAYOUT_RETRY_LOCK_SECONDS = 15 * 60;
const PAYOUT_RETRY_BATCH_SIZE = 10;
const PAYOS_REQUEST_TIMEOUT_MS = 30_000;
const PAYOS_PAYOUT_DESCRIPTION = "Doanh thu ServiceHub";

function startOfNextVietnamDay(value: Date = new Date()): Date {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Ho_Chi_Minh",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(value);
    const dateParts = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const startOfToday = new Date(
        `${dateParts.year}-${dateParts.month}-${dateParts.day}T00:00:00+07:00`,
    );
    return new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000);
}

function deterministicUuid(seed: string): string {
    const bytes = createHash("sha256").update(seed).digest().subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface ProviderPayoutInstruction {
    referenceId: string;
    amount: number;
    description: string;
    toBin: string;
    toAccountNumber: string;
}

export interface PayoutRetryJob {
    jobId: string;
    kind: "PAYOUT" | "NOTIFICATION";
    payoutBatchId?: string;
    referenceId?: string;
    idempotencyKey?: string;
    request?: PayoutBatchRequest;
    invoiceMap?: Record<string, string[]>;
    invoiceAmounts?: Record<string, Record<string, number>>;
    trancheMap?: Record<
        string,
        Array<{
            trancheId: string;
            invoiceId: string;
            amount: number;
            recoveryAllocations: Array<{
                adjustmentId: string;
                amount: number;
            }>;
        }>
    >;
    payoutDestinationMap?: Record<
        string,
        { payoutDestinationRef: string | null; payoutProfileVersion: number | null }
    >;
    payoutId?: string;
    providerIds?: string[];
    attempt: number;
    enqueuedAt: string;
    /** Giá trị thô của job chỉ được giữ trong bộ nhớ, không ghi ngược lại Redis. */
    queueRaw?: string;
}

interface ProviderPayoutProfile {
    id: string;
    providerName: string;
    status: string;
    accountNumber?: string;
    bankName?: string;
    bin?: string;
}

interface EligibleTranche {
    trancheId: string;
    invoiceId: string;
    providerId: string;
    grossAmount: number;
}

interface ReservedTranche extends EligibleTranche {
    amount: number;
    recoveryAllocations: Array<{ adjustmentId: string; amount: number }>;
}

@Injectable()
export class PayoutsService {
    private readonly logger = new Logger(PayoutsService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly redis: RedisService,
        @Inject(PAYOS_PAYOUT_CLIENT) private readonly payOS: PayOS,
        @Inject("IDENTITY_SERVICE")
        private readonly identityClient: ClientProxy,
        @Inject("CONTRACT_SERVICE")
        private readonly contractClient: ClientProxy,
        @Inject("NOTIFICATION_SERVICE")
        private readonly notificationClient: ClientProxy,
        private readonly secureRpc: SecureRpcService,
        @Optional() private readonly syncProducer?: BillingProjectionProducerService,
        @Optional() private readonly outboxService?: OutboxService,
        @Optional() private readonly refundReservationService?: RefundReservationService,
    ) {}

    /** Mặc định cron kiểm tra mỗi 5 phút trong khung 09:00 vào thứ Hai và thứ Năm. */
    // @Cron("0 */5 9 * * 1,4", { // ========== Test xong xóa comment ==========
    @Cron("0 27 0 * * *", {
        name: "provider-payouts-monday-thursday",
        timeZone: "Asia/Ho_Chi_Minh",
    })
    async checkScheduledRun(): Promise<void> {
        console.log("abcd abcd abcd");
        const date = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Ho_Chi_Minh",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        }).format(new Date());
        const lockKey = `payouts:scheduler:lock:${date}`;
        const lockToken = randomUUID();

        try {
            const acquired = await this.redis
                .getClient()
                .set(lockKey, lockToken, "EX", 60 * 60 * 30, "NX");
            if (acquired !== "OK") return;
            await this.runScheduledPayout();
        } catch (error) {
            this.logger.error(
                `Scheduled payout run failed: ${this.errorMessage(error)}`,
            );
            await this.releaseLock(lockKey, lockToken);
        }
    }

    /** Worker xử lý hàng đợi thử lại; khóa chỉ cho phép một instance tiêu thụ tại một thời điểm. */
    @Cron("0 * * * * *", {
        name: "provider-payout-retry-worker",
        timeZone: "Asia/Ho_Chi_Minh",
    })
    async processRetryQueue(): Promise<void> {
        const lockToken = randomUUID();
        const client = this.redis.getClient();
        const acquired = await client.set(
            PAYOUT_RETRY_LOCK_KEY,
            lockToken,
            "EX",
            PAYOUT_RETRY_LOCK_SECONDS,
            "NX",
        );
        if (acquired !== "OK") return;

        try {
            await this.recoverInFlightJobs();
            await this.reconcileProcessingBatches();
            for (let index = 0; index < PAYOUT_RETRY_BATCH_SIZE; index += 1) {
                const job = await this.dequeueRetry();
                if (!job) break;

                try {
                    await this.processRetryJob(job);
                    await this.acknowledgeRetry(job);
                } catch (error) {
                    this.logger.error(
                        `Payout retry ${job.jobId} failed: ${this.errorMessage(error)}`,
                    );
                    if (job.kind === "PAYOUT" && job.payoutBatchId) {
                        await this.markBatchUnknown(
                            job.payoutBatchId,
                            this.errorMessage(error),
                        );
                    }
                    await this.requeueRetry(job);
                    // Tránh thử lại liên tục khi PayOS hoặc dịch vụ thông báo đang lỗi.
                    break;
                }
            }
        } catch (error) {
            this.logger.error(
                `Payout retry worker failed: ${this.errorMessage(error)}`,
            );
        } finally {
            await this.releaseLock(PAYOUT_RETRY_LOCK_KEY, lockToken);
        }
    }

    /**
     * Lấy các khoản thu từ hóa đơn đã thanh toán nhưng chưa chi hoặc giữ chỗ,
     * gom số dư theo nhà cung cấp rồi gửi một batch đến PayOS.
     */
    async runScheduledPayout(): Promise<void> {
        const dueTranches = await this.findEligibleTranches();
        this.logger.log(
            `Scheduled payout found ${dueTranches.length} eligible tranche(s) due for payout.`,
        );
        if (dueTranches.length === 0) {
            this.logger.log(
                "No scheduled settlement tranche is due for payout.",
            );
            return;
        }

        const providerProfiles = await this.getProviderProfiles([
            ...new Set(dueTranches.map((tranche) => tranche.providerId)),
        ]);
        const payoutCandidates = dueTranches.filter((tranche) => {
            const profile = providerProfiles.get(tranche.providerId);
            return Boolean(profile?.bin && profile.accountNumber);
        });
        if (payoutCandidates.length === 0) return;

        const reservedTranches =
            await this.reserveDueTranches(payoutCandidates);
        if (reservedTranches.length === 0) return;
        const tranchesByProvider = new Map<string, ReservedTranche[]>();
        for (const tranche of reservedTranches) {
            const items = tranchesByProvider.get(tranche.providerId) ?? [];
            items.push(tranche);
            tranchesByProvider.set(tranche.providerId, items);
        }

        const invoiceMap: Record<string, string[]> = {};
        const invoiceAmounts: Record<string, Record<string, number>> = {};
        const trancheMap: NonNullable<PayoutRetryJob["trancheMap"]> = {};
        const payoutDestinationMap: NonNullable<PayoutRetryJob["payoutDestinationMap"]> = {};
        const payoutItems: ProviderPayoutInstruction[] = [];

        for (const [providerId, providerTranches] of tranchesByProvider) {
            const profile = providerProfiles.get(providerId);
            if (!profile) {
                this.logger.warn(
                    `Skipping payout for unavailable provider ${providerId}.`,
                );
                continue;
            }
            if (!profile.bin || !profile.accountNumber) {
                this.logger.warn(
                    `Skipping payout for provider ${providerId}: bank BIN or account number is missing.`,
                );
                continue;
            }

            payoutDestinationMap[providerId] = await this.getProviderPayoutDestination(providerId);

            const amount = providerTranches.reduce(
                (sum, tranche) => sum + tranche.amount,
                0,
            );
            if (!Number.isSafeInteger(amount) || amount <= 0) {
                this.logger.warn(
                    `Skipping payout for provider ${providerId}: invalid amount ${amount}.`,
                );
                continue;
            }

            const amountsByInvoice: Record<string, number> = {};
            for (const tranche of providerTranches) {
                amountsByInvoice[tranche.invoiceId] =
                    (amountsByInvoice[tranche.invoiceId] ?? 0) + tranche.amount;
            }
            invoiceMap[providerId] = Object.keys(amountsByInvoice);
            invoiceAmounts[providerId] = amountsByInvoice;
            trancheMap[providerId] = providerTranches.map((tranche) => ({
                trancheId: tranche.trancheId,
                invoiceId: tranche.invoiceId,
                amount: tranche.amount,
                recoveryAllocations: tranche.recoveryAllocations,
            }));
            payoutItems.push({
                // Dùng ID nhà cung cấp để ghép giao dịch trả về với invoiceMap.
                referenceId: providerId,
                amount,
                description: PAYOS_PAYOUT_DESCRIPTION,
                toBin: profile.bin,
                toAccountNumber: profile.accountNumber,
            });
        }

        if (payoutItems.length === 0) {
            throw new Error(
                "No eligible provider has a valid bank destination for payout.",
            );
        }

        // Dùng lại mốc thời gian làm referenceId và khóa idempotency của PayOS khi thử lại.
        const referenceId = String(Date.now());
        const request: PayoutBatchRequest = {
            referenceId,
            validateDestination: true,
            category: null,
            payouts: payoutItems,
        };
        const job = await this.enqueueRetry({
            jobId: randomUUID(),
            kind: "PAYOUT",
            payoutBatchId: randomUUID(),
            referenceId,
            idempotencyKey: referenceId,
            request,
            invoiceMap,
            invoiceAmounts,
            trancheMap,
            payoutDestinationMap,
            attempt: 0,
        });
        // Tranche đã được giữ chỗ trước khi xếp job; xác thực lại phân bổ trước khi gọi PayOS.
        await this.validateBatchReservation(job);

        this.logger.log(
            `Queued payout batch ${referenceId} for the Redis worker.`,
        );
    }

    /** Tạo yêu cầu hoàn tiền từ quyết định REFUND của admin; event có thể được phát lại an toàn. */
    async handleViolationRefundApproved(data: {
        violationCaseId: string;
        invoiceId: string;
        contractId: string;
        customerId: string;
        providerId: string;
        adminId: string;
        ratePercent?: number;
        refundAmount: number;
        refundMode: "PERCENTAGE" | "AMOUNT";
        reason: string;
    }, onProcessedInTransaction?: (tx: any) => Promise<void>): Promise<void> {
        const referenceId = `VIOLATION_REFUND:${data.violationCaseId}:${data.invoiceId}`;
        const existing = await this.prisma.ledger.findUnique({
            where: { referenceId },
        });
        if (existing) {
            if (onProcessedInTransaction) {
                await this.prisma.$transaction((tx) => onProcessedInTransaction(tx));
            }
            return;
        }

        const invoice = await this.prisma.invoice.findUnique({
            where: { id: data.invoiceId },
            include: {
                settlementPlan: {
                    include: { tranches: { select: { id: true } } },
                },
            },
        });
        if (
            !invoice ||
            invoice.status !== "PAID" ||
            invoice.contractId !== data.contractId ||
            invoice.customerId !== data.customerId ||
            invoice.providerId !== data.providerId
        ) {
            throw new Error(
                "Hóa đơn không thuộc hợp đồng hoặc khách hàng của báo cáo vi phạm, hoặc chưa được thanh toán.",
            );
        }
        if (
            !invoice.settlementPlan ||
            invoice.settlementPlan.tranches.length === 0
        ) {
            throw new Error(
                `Invoice ${invoice.id} has no settlement plan with payout tranches for refund allocation.`,
            );
        }
        if (
            !Number.isSafeInteger(data.refundAmount) ||
            data.refundAmount <= 0
        ) {
            throw new Error("Số tiền hoàn không hợp lệ.");
        }
        if (
            data.refundMode === "PERCENTAGE" &&
            (!Number.isFinite(data.ratePercent) ||
                data.ratePercent <= 0 ||
                data.ratePercent > 100)
        ) {
            throw new Error(
                "Tỷ lệ hoàn tiền phải nằm trong khoảng lớn hơn 0% đến 100%.",
            );
        }

        const income = await this.prisma.ledger.findFirst({
            where: {
                invoiceId: invoice.id,
                type: "INCOME",
                status: "SUCCEEDED",
            },
            orderBy: { completedAt: "desc" },
            select: { amount: true },
        });
        const basisAmount = Number(income?.amount ?? 0);
        const refundAmount = data.refundAmount;
        if (refundAmount > basisAmount) {
            throw new Error(
                "Số tiền hoàn vượt quá khoản tiền khách hàng đã thanh toán trên hóa đơn được chọn.",
            );
        }

        const profile = await this.getCustomerRefundPayoutProfile(
            data.customerId,
        ).catch((error) => {
            this.logger.warn(
                `Customer ${data.customerId} has no refund bank profile yet: ${this.errorMessage(error)}`,
            );
            return null;
        });

        let reservedDest: { payoutDestinationRef?: string | null; payoutProfileVersion?: number | null } | null = null;
        if (
            this.refundReservationService &&
            (this.prisma as any)?.refundReservation?.findUnique
        ) {
            reservedDest = await this.refundReservationService.reserveRefund({
                invoiceId: data.invoiceId,
                violationCaseId: data.violationCaseId,
                settlementPlanId: invoice.settlementPlan!.id,
                providerId: data.providerId,
                customerId: data.customerId,
                amount: refundAmount,
                idempotencyKey: referenceId,
            });
        }

        await this.prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${invoice.id}, 0)) IS NULL AS "lockResult"`;
            const duplicate = await tx.ledger.findUnique({
                where: { referenceId },
            });
            if (duplicate) {
                await onProcessedInTransaction?.(tx);
                return;
            }

            const existingRefunds = await tx.ledger.aggregate({
                where: {
                    invoiceId: invoice.id,
                    type: "REFUND",
                    status: {
                        in: ["PENDING", "PROCESSING", "SUCCEEDED", "UNKNOWN"],
                    },
                },
                _sum: { amount: true },
            });
            if (
                Number(existingRefunds._sum.amount ?? 0) + refundAmount >
                basisAmount
            ) {
                throw new Error(
                    "Tổng tiền hoàn được duyệt vượt quá số tiền khách hàng đã thanh toán.",
                );
            }

            // Hold back the refund amount from this provider's future tranches.
            // If those tranches are insufficient, the remaining amount stays
            // outstanding and is recovered from later tranches.
            const providerRecoveryAmount = refundAmount;
            const adjustmentReference = `REFUND_ADJUSTMENT:${data.violationCaseId}:${invoice.id}`;
            const adjustment = await tx.settlementAdjustment.create({
                data: {
                    settlementPlan: {
                        connect: { id: invoice.settlementPlan!.id },
                    },
                    invoiceId: invoice.id,
                    providerId: invoice.providerId,
                    type: "CUSTOMER_REFUND",
                    basisAmount,
                    ratePercent:
                        data.refundMode === "PERCENTAGE"
                            ? data.ratePercent ?? 0
                            : 0,
                    amount: refundAmount,
                    providerRecoveryAmount,
                    providerRecoveredAmount: 0,
                    status: "PENDING",
                    referenceId: adjustmentReference,
                    reason: data.reason,
                    completedAt: null,
                },
            });

            await tx.ledger.create({
                data: {
                    providerId: invoice.providerId,
                    customerId: data.customerId,
                    invoiceId: invoice.id,
                    violationCaseId: data.violationCaseId,
                    settlementAdjustmentId: adjustment.id,
                    type: "REFUND",
                    amount: refundAmount,
                    currency: "VND",
                    status: "PENDING",
                    referenceId,
                    idempotencyKey: `customer-refund:${referenceId}:0`,
                    recipientBin: profile?.bin ?? null,
                    recipientAccountNumber: profile?.accountNumber ?? null,
                    ...(reservedDest?.payoutDestinationRef
                        ? {
                              payoutDestinationRef: reservedDest.payoutDestinationRef,
                              payoutProfileVersion: reservedDest.payoutProfileVersion ?? null,
                          }
                        : {}),
                    errorMessage: data.reason,
                },
            });
            await onProcessedInTransaction?.(tx);
        });
    }

    /**
     * Chỉ cho phép kích hoạt hợp đồng gia hạn khi hóa đơn của hợp đồng cũ đã tất toán.
     * Nếu còn hóa đơn chưa trả, hợp đồng gia hạn bị hủy và các khoản cọc/trả trước đã thu
     * được đưa vào hàng đợi hoàn tiền theo cơ chế Ledger hiện có.
     */
    async finalizeContractRenewal(input: {
        renewalContractId: string;
        previousContractId: string;
    }): Promise<{ canActivate: boolean; cancelled: boolean; reason?: string }> {
        const renewal = await this.prisma.invoice.findMany({
            where: { contractId: input.renewalContractId },
            include: { settlementPlan: true },
        });
        const oldUnpaidCount = await this.prisma.invoice.count({
            where: {
                contractId: input.previousContractId,
                status: { notIn: ["PAID", "CANCELLED"] },
            },
        });
        if (oldUnpaidCount === 0)
            return { canActivate: true, cancelled: false };

        const paidUpfront = renewal.filter(
            (invoice) =>
                invoice.status === "PAID" &&
                ["CONTRACT_PREPAYMENT", "CONTRACT_DEPOSIT"].includes(
                    invoice.purpose,
                ),
        );
        const customerIds = [
            ...new Set(
                paidUpfront
                    .map((invoice) => invoice.customerId)
                    .filter((id): id is string => Boolean(id)),
            ),
        ];
        const profiles = new Map<
            string,
            { bin: string | null; accountNumber: string | null }
        >();
        for (const customerId of customerIds) {
            const profile = await this.getCustomerRefundPayoutProfile(
                customerId,
            ).catch((error) => {
                this.logger.warn(
                    `No refund destination for renewal customer ${customerId}: ${this.errorMessage(error)}`,
                );
                return { bin: null, accountNumber: null };
            });
            profiles.set(customerId, profile);
        }

        await this.prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${input.renewalContractId}, 0)) IS NULL AS "lockResult"`;

            const currentUnpaidCount = await tx.invoice.count({
                where: {
                    contractId: input.previousContractId,
                    status: { notIn: ["PAID", "CANCELLED"] },
                },
            });
            if (currentUnpaidCount === 0) return;

            const currentPaidUpfront = await tx.invoice.findMany({
                where: {
                    contractId: input.renewalContractId,
                    status: "PAID",
                    purpose: {
                        in: ["CONTRACT_PREPAYMENT", "CONTRACT_DEPOSIT"],
                    },
                },
                include: {
                    settlementPlan: true,
                    payments: {
                        where: { status: "SUCCESS" },
                        select: { paymentMethod: true },
                    },
                },
            });

            for (const invoice of currentPaidUpfront) {
                if (!invoice.customerId) {
                    throw new Error(
                        `Paid renewal invoice ${invoice.id} has no customerId; refusing to cancel without a refund destination owner.`,
                    );
                }
                const refundReference = `RENEWAL_REFUND:${input.renewalContractId}:${invoice.id}`;
                if (
                    await tx.ledger.findUnique({
                        where: { referenceId: refundReference },
                        select: { id: true },
                    })
                )
                    continue;

                const sourceType =
                    invoice.purpose === "CONTRACT_DEPOSIT"
                        ? "DEPOSIT"
                        : "INCOME";
                const source = await tx.ledger.findFirst({
                    where: {
                        invoiceId: invoice.id,
                        type: sourceType,
                        status: "SUCCEEDED",
                    },
                    orderBy: { completedAt: "desc" },
                });
                if (!source) {
                    if (
                        (invoice as any).payments?.some(
                            (p: { paymentMethod: string }) =>
                                p.paymentMethod === "CASH",
                        )
                    ) {
                        this.logger.warn(
                            `Paid renewal invoice ${invoice.id} was collected via direct CASH; skipping platform PayOS refund ledger.`,
                        );
                        continue;
                    }
                    throw new Error(
                        `Paid renewal invoice ${invoice.id} has no successful ${sourceType} ledger; renewal cancellation was rolled back.`,
                    );
                }
                const amount = Number(source.amount);
                if (!Number.isSafeInteger(amount) || amount <= 0) {
                    throw new Error(
                        `Paid renewal invoice ${invoice.id} has an invalid collected amount; renewal cancellation was rolled back.`,
                    );
                }
                if (
                    invoice.purpose === "CONTRACT_PREPAYMENT" &&
                    !invoice.settlementPlan
                ) {
                    throw new Error(
                        `Paid prepayment invoice ${invoice.id} has no settlement plan; renewal cancellation was rolled back.`,
                    );
                }

                let adjustmentId: string | undefined;
                if (
                    invoice.purpose === "CONTRACT_PREPAYMENT" &&
                    invoice.settlementPlan
                ) {
                    const priorProviderPayouts = await tx.ledger.aggregate({
                        where: {
                            invoiceId: invoice.id,
                            type: "PAYOUT",
                            status: "SUCCEEDED",
                        },
                        _sum: { amount: true },
                    });
                    const providerRecoveryAmount = Math.min(
                        amount,
                        Number(priorProviderPayouts._sum.amount ?? 0),
                    );
                    const adjustment = await tx.settlementAdjustment.create({
                        data: {
                            settlementPlan: {
                                connect: { id: invoice.settlementPlan.id },
                            },
                            invoiceId: invoice.id,
                            providerId: invoice.providerId,
                            type: "CUSTOMER_REFUND",
                            basisAmount: amount,
                            ratePercent: 100,
                            amount,
                            providerRecoveryAmount,
                            providerRecoveredAmount: 0,
                            status:
                                providerRecoveryAmount > 0
                                    ? "PENDING"
                                    : "SUCCEEDED",
                            referenceId: `RENEWAL_REFUND_ADJUSTMENT:${input.renewalContractId}:${invoice.id}`,
                            reason: `Hoàn tiền do hóa đơn hợp đồng cũ ${input.previousContractId} chưa được thanh toán.`,
                            completedAt:
                                providerRecoveryAmount > 0 ? null : new Date(),
                        },
                    });
                    adjustmentId = adjustment.id;
                    await tx.settlementTranche.updateMany({
                        where: {
                            settlementPlanId: invoice.settlementPlan.id,
                            status: { in: ["SCHEDULED", "RESERVED"] },
                        },
                        data: { status: "CANCELLED", reservedAt: null },
                    });
                    await tx.settlementPlan.update({
                        where: { id: invoice.settlementPlan.id },
                        data: { status: "CANCELLED" },
                    });
                }

                const profile = invoice.customerId
                    ? profiles.get(invoice.customerId)
                    : undefined;
                await tx.ledger.create({
                    data: {
                        providerId: invoice.providerId,
                        customerId: invoice.customerId,
                        invoiceId: invoice.id,
                        settlementAdjustmentId: adjustmentId,
                        type: "REFUND",
                        amount,
                        currency: "VND",
                        status: "PENDING",
                        referenceId: refundReference,
                        idempotencyKey: `renewal-refund:${input.renewalContractId}:${invoice.id}`,
                        recipientBin: profile?.bin ?? null,
                        recipientAccountNumber: profile?.accountNumber ?? null,
                        errorMessage: `Hoàn tiền gia hạn: hóa đơn hợp đồng cũ ${input.previousContractId} chưa tất toán.`,
                    },
                });
            }

            const candidateInvoices =
                this.syncProducer && tx.invoice?.findMany
                    ? await tx.invoice.findMany({
                          where: {
                              contractId: input.renewalContractId,
                              status: { in: ["UNPAID", "OVERDUE"] },
                          },
                          select: { id: true },
                      })
                    : [];
            const candidateIds = candidateInvoices.map((inv: { id: string }) => inv.id);

            const cancelRes = await tx.invoice.updateMany({
                where: {
                    ...(candidateIds.length > 0
                        ? { id: { in: candidateIds } }
                        : { contractId: input.renewalContractId }),
                    status: { in: ["UNPAID", "OVERDUE"] },
                },
                data: {
                    status: "CANCELLED",
                    revision: { increment: 1 },
                    updatedAt: new Date(),
                },
            });

            if (cancelRes.count > 0 && this.syncProducer && candidateIds.length > 0 && tx.invoice?.findMany) {
                const cancelledInvoices = await tx.invoice.findMany({
                    where: {
                        id: { in: candidateIds },
                        status: "CANCELLED",
                    },
                    select: {
                        id: true,
                        contractId: true,
                        providerId: true,
                        customerId: true,
                        purpose: true,
                        status: true,
                        total: true,
                        revision: true,
                    },
                });
                for (const inv of cancelledInvoices) {
                    await this.syncProducer.enqueueInvoiceSummarySynced(tx, inv);
                }
            }
            await tx.settlementPlan.updateMany({
                where: { contractId: input.renewalContractId, status: "OPEN" },
                data: { status: "CANCELLED" },
            });
        });

        return {
            canActivate: false,
            cancelled: true,
            reason: "Hóa đơn của hợp đồng cũ chưa được thanh toán; hợp đồng gia hạn đã bị hủy và khoản cọc/trả trước đã thanh toán được đưa vào xử lý hoàn tiền.",
        };
    }

    /** Chạy mỗi ngày lúc 02:00; các yêu cầu lỗi hoặc đang chờ sẽ được kiểm tra lại ở lượt sau. */
    @Cron("0 34 0 * * *", {
        name: "customer-refund-payout-daily",
        timeZone: "Asia/Ho_Chi_Minh",
    })
    async processCustomerRefundsDaily(): Promise<void> {
        console.log("Refund hoat dong");
        const token = randomUUID();
        const client = this.redis.getClient();
        const acquired = await client.set(
            CUSTOMER_REFUND_WORKER_LOCK_KEY,
            token,
            "EX",
            60 * 60 * 3,
            "NX",
        );
        if (acquired !== "OK") return;
        try {
            // Đọc hết danh sách trước khi xử lý để không tạo một batch cho mỗi trang.
            // Cursor theo id kết hợp thứ tự createdAt/id giúp phân trang ổn định.
            const refunds: Array<{
                id: string;
                createdAt: Date;
                payoutBatchId: string | null;
                customerId: string | null;
                status: LedgerStatus;
                idempotencyKey: string | null;
                invoice: { customerId: string | null; contractId: string | null; purpose: string } | null;
            }> = [];
            let cursorId: string | undefined;
            while (true) {
                const page = await this.prisma.ledger.findMany({
                    where: {
                        type: "REFUND",
                        status: { in: ["PENDING", "PROCESSING", "UNKNOWN"] },
                        OR: [
                            { customerId: { not: null } },
                            { invoice: { is: { customerId: { not: null } } } },
                        ],
                    },
                    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
                    ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
                    take: CUSTOMER_REFUND_PAGE_SIZE,
                    select: {
                        id: true,
                        createdAt: true,
                        payoutBatchId: true,
                        customerId: true,
                        status: true,
                        idempotencyKey: true,
                        invoice: { select: { customerId: true, contractId: true, purpose: true } },
                    },
                });
                refunds.push(...page);
                if (page.length < CUSTOMER_REFUND_PAGE_SIZE) break;
                cursorId = page[page.length - 1].id;
            }

            if (refunds.length === 0) return;
            this.logger.log(
                `Loaded ${refunds.length} customer refund ledgers before grouping.`,
            );

            // Các batch đã có (ví dụ lần chạy trước bị gián đoạn) được đối soát một lần.
            const existingBatchIds = new Set(
                refunds
                    .map((refund) => refund.payoutBatchId)
                    .filter((id): id is string => Boolean(id)),
            );
            for (const batchId of existingBatchIds) {
                try {
                    await this.processCustomerRefundBatch(batchId);
                } catch (error) {
                    this.logger.error(
                        `Customer refund batch ${batchId} failed: ${this.errorMessage(error)}`,
                    );
                }
            }

            // Chỉ các khoản chưa gắn batch mới được gom theo khách hàng để tạo batch.
            const pendingRefundsByCustomer = new Map<string, string[]>();
            const inFlightRefundsByCustomer = new Map<string, string[]>();
            for (const refund of refunds) {
                if (refund.payoutBatchId) continue;
                const customerId =
                    refund.customerId ?? refund.invoice?.customerId;
                if (!customerId) {
                    this.logger.warn(
                        `Refund ledger ${refund.id} is missing customerId; skipped.`,
                    );
                    continue;
                }
                if (refund.status === "PENDING") {
                    if (
                        refund.invoice?.purpose === "CONTRACT_DEPOSIT" &&
                        refund.invoice.contractId
                    ) {
                        const unpaidInvoiceCount = await this.prisma.invoice.count({
                            where: {
                                contractId: refund.invoice.contractId,
                                status: { notIn: ["PAID", "CANCELLED"] },
                            },
                        });
                        if (unpaidInvoiceCount > 0) {
                            this.logger.debug(
                                `Deposit refund ${refund.id} deferred; contract ${refund.invoice.contractId} still has ${unpaidInvoiceCount} unpaid invoice(s).`,
                            );
                            continue;
                        }
                    }
                    const customerRefunds =
                        pendingRefundsByCustomer.get(customerId) ?? [];
                    customerRefunds.push(refund.id);
                    pendingRefundsByCustomer.set(customerId, customerRefunds);
                } else {
                    const customerRefunds =
                        inFlightRefundsByCustomer.get(customerId) ?? [];
                    customerRefunds.push(refund.id);
                    inFlightRefundsByCustomer.set(customerId, customerRefunds);
                }
            }

            // Chỉ PENDING được dùng để tạo lệnh chi mới. PROCESSING/UNKNOWN phải tra
            // PayOS theo reference đã xác định trước; nếu không thấy batch mới hạ về PENDING.
            for (const [customerId, ledgerIds] of inFlightRefundsByCustomer) {
                try {
                    await this.reconcileUnlinkedCustomerRefunds(
                        customerId,
                        ledgerIds,
                    );
                } catch (error) {
                    this.logger.error(
                        `Customer ${customerId} refund reconciliation failed: ${this.errorMessage(error)}`,
                    );
                }
            }

            for (const [customerId, ledgerIds] of pendingRefundsByCustomer) {
                try {
                    await this.submitCustomerRefundBatch(customerId, ledgerIds);
                } catch (error) {
                    this.logger.error(
                        `Customer ${customerId} refund batch failed: ${this.errorMessage(error)}`,
                    );
                }
            }
        } finally {
            await this.releaseLock(CUSTOMER_REFUND_WORKER_LOCK_KEY, token);
        }
    }

    private async submitCustomerRefundBatch(
        customerId: string,
        ledgerIds: string[],
    ): Promise<void> {
        const ledgers = await this.prisma.ledger.findMany({
            where: {
                id: { in: ledgerIds },
                type: "REFUND",
                payoutBatchId: null,
                status: "PENDING",
            },
            orderBy: [{ id: "asc" }],
            select: {
                id: true,
                amount: true,
                idempotencyKey: true,
                recipientBin: true,
                recipientAccountNumber: true,
            },
        });
        if (ledgers.length !== ledgerIds.length) return;

        const profile = ledgers.some(
            (item) => !item.recipientBin || !item.recipientAccountNumber,
        )
            ? await this.getCustomerRefundPayoutProfile(customerId)
            : null;
        const ids = ledgers.map((item) => item.id);
        const seed = ledgers
            .map((item) => `${item.id}:${item.idempotencyKey ?? ""}`)
            .join("|");
        const idempotencyKey = deterministicUuid(
            `customer-refund-idempotency:${seed}`,
        );
        const requestReferenceId = deterministicUuid(
            `customer-refund-reference:${seed}`,
        );

        const request = await this.prisma.$transaction(async (tx) => {
            const current = await tx.ledger.findMany({
                where: {
                    id: { in: ids },
                    type: "REFUND",
                    payoutBatchId: null,
                    status: "PENDING",
                },
                orderBy: [{ id: "asc" }],
                select: {
                    id: true,
                    amount: true,
                    recipientBin: true,
                    recipientAccountNumber: true,
                },
            });
            if (current.length !== ids.length) return null;

            const payouts = current.map((item) => {
                const toBin = item.recipientBin ?? profile?.bin;
                const toAccountNumber =
                    item.recipientAccountNumber ?? profile?.accountNumber;
                const amount = Math.round(Number(item.amount));
                if (!toBin || !toAccountNumber) {
                    throw new Error(
                        `Customer ${customerId} has not completed bank details; refund remains pending.`,
                    );
                }
                if (!Number.isSafeInteger(amount) || amount <= 0) {
                    throw new Error(
                        `Refund ledger ${item.id} has an invalid amount.`,
                    );
                }
                return {
                    referenceId: item.id,
                    amount,
                    description: "Hoan tien ServiceHub",
                    toBin,
                    toAccountNumber,
                };
            });

            for (const payout of payouts) {
                await tx.ledger.updateMany({
                    where: {
                        id: payout.referenceId,
                        payoutBatchId: null,
                        status: "PENDING",
                    },
                    data: {
                        customerId,
                        recipientBin: payout.toBin,
                        recipientAccountNumber: payout.toAccountNumber,
                        status: "PROCESSING",
                        updatedAt: new Date(),
                    },
                });
            }
            return {
                referenceId: requestReferenceId,
                validateDestination: true,
                category: null,
                payouts,
            } satisfies PayoutBatchRequest;
        });
        if (!request) return;

        const result = await this.createAndFetchPayOSBatch(
            request,
            idempotencyKey,
        );
        await this.persistCustomerRefundBatchResult(randomUUID(), result, {
            ledgerIds: ids,
            idempotencyKey,
            requestReferenceId,
        });
    }

    private async reconcileUnlinkedCustomerRefunds(
        customerId: string,
        ledgerIds: string[],
    ): Promise<void> {
        const ledgers = await this.prisma.ledger.findMany({
            where: {
                id: { in: ledgerIds },
                type: "REFUND",
                payoutBatchId: null,
                status: { in: ["PROCESSING", "UNKNOWN"] },
            },
            orderBy: [{ id: "asc" }],
            select: { id: true, idempotencyKey: true },
        });
        if (ledgers.length === 0) return;

        const seed = ledgers
            .map((item) => `${item.id}:${item.idempotencyKey ?? ""}`)
            .join("|");
        const requestReferenceId = deterministicUuid(
            `customer-refund-reference:${seed}`,
        );
        const idempotencyKey = deterministicUuid(
            `customer-refund-idempotency:${seed}`,
        );
        const page = await this.withTimeout(
            this.payOS.payouts.list({
                referenceId: requestReferenceId,
                limit: 100,
                offset: 0,
            }),
        );
        const knownBatch = page.data.find(
            (item) => item.referenceId === requestReferenceId,
        );

        if (knownBatch) {
            const result = await this.withTimeout(
                this.payOS.payouts.get(knownBatch.id),
            );
            await this.persistCustomerRefundBatchResult(randomUUID(), result, {
                ledgerIds: ledgers.map((item) => item.id),
                idempotencyKey,
                requestReferenceId,
            });
            return;
        }

        // PayOS xác nhận không có batch nào mang reference này; lần cron tiếp theo
        // mới tạo lệnh chi từ trạng thái PENDING.
        await this.prisma.ledger.updateMany({
            where: {
                id: { in: ledgers.map((item) => item.id) },
                type: "REFUND",
                payoutBatchId: null,
                status: { in: ["PROCESSING", "UNKNOWN"] },
            },
            data: {
                status: "PENDING",
                errorMessage:
                    "PayOS chưa có batch hoàn tiền; sẽ thử tạo lại ở lần chạy kế tiếp.",
                updatedAt: new Date(),
            },
        });
        this.logger.warn(
            `No PayOS refund batch found for customer ${customerId} reference ${requestReferenceId}; reset to PENDING.`,
        );
    }

    private async processCustomerRefundBatch(
        localBatchId: string,
    ): Promise<void> {
        const batch = await this.prisma.payoutBatch.findUnique({
            where: { id: localBatchId },
            include: {
                ledgerEntries: {
                    where: {
                        type: "REFUND",
                        status: { in: ["PENDING", "PROCESSING", "UNKNOWN"] },
                    },
                    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
                },
            },
        });
        if (!batch || batch.ledgerEntries.length === 0) return;

        let result: Payout;
        let externalBatchId = batch.batchId;
        if (!externalBatchId) {
            throw new Error(
                `Refund batch ${batch.id} has no PayOS batch ID; refusing to create a new payout while reconciling.`,
            );
        }
        result = await this.withTimeout(
            this.payOS.payouts.get(externalBatchId),
        );

        await this.persistCustomerRefundBatchResult(batch.id, result);
    }

    private async persistCustomerRefundBatchResult(
        batchId: string,
        result: Payout,
        newBatch?: {
            ledgerIds: string[];
            idempotencyKey: string;
            requestReferenceId: string;
        },
    ): Promise<void> {
        await this.prisma.$transaction(async (tx) => {
            let batch = await tx.payoutBatch.findUnique({
                where: { id: batchId },
            });
            if (!batch && newBatch) {
                batch = await tx.payoutBatch.create({
                    data: {
                        id: batchId,
                        batchId: result.id,
                        status: result.approvalState as PayoutBatchStatus,
                        createdAt: result.createdAt
                            ? new Date(result.createdAt)
                            : new Date(),
                        idempotencyKey: newBatch.idempotencyKey,
                        requestReferenceId: newBatch.requestReferenceId,
                    },
                });
                const linked = await tx.ledger.updateMany({
                    where: {
                        id: { in: newBatch.ledgerIds },
                        type: "REFUND",
                        payoutBatchId: null,
                        status: { in: ["PROCESSING", "UNKNOWN"] },
                    },
                    data: { payoutBatchId: batchId, updatedAt: new Date() },
                });
                if (linked.count !== newBatch.ledgerIds.length) {
                    throw new Error(
                        "Could not link every refund ledger to its payout batch.",
                    );
                }
            }
            if (!batch)
                throw new Error(`Refund payout batch ${batchId} not found.`);
            await tx.payoutBatch.update({
                where: { id: batchId },
                data: {
                    batchId: result.id,
                    status: result.approvalState as PayoutBatchStatus,
                },
            });

            const ledgers = await tx.ledger.findMany({
                where: { payoutBatchId: batchId, type: "REFUND" },
            });
            const transactionsByReference = new Map(
                (result.transactions ?? []).map((transaction) => [
                    transaction.referenceId,
                    transaction,
                ]),
            );
            const now = new Date();
            for (const ledger of ledgers) {
                // Không hạ trạng thái đã được xác nhận thành công bởi một luồng khác.
                if (ledger.status === "SUCCEEDED") continue;
                const transaction = transactionsByReference.get(ledger.id);
                if (
                    !transaction ||
                    Number(transaction.amount) !==
                        Math.round(Number(ledger.amount))
                ) {
                    await tx.ledger.update({
                        where: { id: ledger.id },
                        data: {
                            status: "UNKNOWN",
                            errorMessage: !transaction
                                ? "PayOS response did not include this refund transaction."
                                : `PayOS refund amount mismatch: expected ${ledger.amount}, received ${transaction.amount}.`,
                            updatedAt: now,
                        },
                    });
                    continue;
                }

                const status = this.mapTransactionStatus(transaction.state);
                if (status === "FAILED" || status === "CANCELLED") {
                    await tx.ledger.update({
                        where: { id: ledger.id },
                        data: {
                            status: "PENDING",
                            payoutBatchId: null,
                            idempotencyKey: `customer-refund:${ledger.referenceId}:retry:${now.getTime()}:${randomUUID()}`,
                            externalTransactionId: transaction.id ?? undefined,
                            errorMessage:
                                transaction.errorMessage ??
                                `PayOS refund payout ${status.toLowerCase()}; retry next day.`,
                            updatedAt: now,
                        },
                    });
                    continue;
                }

                await tx.ledger.update({
                    where: { id: ledger.id },
                    data: {
                        status,
                        externalTransactionId: transaction.id ?? undefined,
                        errorMessage: transaction.errorMessage ?? null,
                        completedAt: status === "SUCCEEDED" ? now : null,
                        updatedAt: now,
                    },
                });

                if (
                    status === "SUCCEEDED" &&
                    ledger.invoiceId &&
                    (tx as any).refundReservation?.updateMany
                ) {
                    const keyCandidates = [
                        ledger.referenceId,
                        ledger.idempotencyKey,
                    ].filter((v): v is string => Boolean(v));
                    if (keyCandidates.length > 0 || ledger.violationCaseId) {
                        await (tx as any).refundReservation.updateMany({
                            where: {
                                invoiceId: ledger.invoiceId,
                                status: {
                                    in: [
                                        "RESERVED",
                                        "SUBMITTED",
                                        "UNKNOWN",
                                        "RECONCILIATION_REQUIRED",
                                    ],
                                },
                                OR: [
                                    ...(keyCandidates.length > 0
                                        ? [{ idempotencyKey: { in: keyCandidates } }]
                                        : []),
                                    ...(ledger.violationCaseId
                                        ? [{ violationCaseId: ledger.violationCaseId }]
                                        : []),
                                ],
                            },
                            data: {
                                status: "COMMITTED",
                                transactionState: "SUCCEEDED",
                                providerRefundId:
                                    transaction.id ?? ledger.externalTransactionId ?? undefined,
                            },
                        });
                    }
                }
            }
        });
    }

    private async getProviderPayoutDestination(
        providerId: string,
    ): Promise<{ payoutDestinationRef: string | null; payoutProfileVersion: number | null }> {
        try {
            const dest = await this.secureRpc.send<{
                payoutDestinationRef?: string | null;
                payoutProfileVersion?: number | null;
            }>(
                this.identityClient,
                { cmd: ProviderIdentityPatterns.GET_PAYOUT_DESTINATION },
                { providerId },
                5_000,
            );
            return {
                payoutDestinationRef: dest?.payoutDestinationRef ?? null,
                payoutProfileVersion:
                    typeof dest?.payoutProfileVersion === "number"
                        ? dest.payoutProfileVersion
                        : null,
            };
        } catch {
            return { payoutDestinationRef: null, payoutProfileVersion: null };
        }
    }

    private async getCustomerRefundPayoutProfile(
        customerId: string,
    ): Promise<{ bin: string | null; accountNumber: string | null }> {
        const profile = await this.secureRpc.send<{
            customerId: string;
            bin: string | null;
            accountNumber: string | null;
            bankName?: string | null;
        }>(
            this.identityClient,
            { cmd: CustomerPatterns.GET_CUSTOMER_REFUND_PAYOUT_PROFILE },
            { customerId },
            10_000,
        );
        return { bin: profile.bin, accountNumber: profile.accountNumber };
    }

    /** Lưu job thử lại trước khi chi để có thể khôi phục nếu tiến trình bị dừng đột ngột. */
    async enqueueRetry(
        job: Omit<PayoutRetryJob, "enqueuedAt" | "queueRaw">,
    ): Promise<PayoutRetryJob> {
        const queuedJob: PayoutRetryJob = {
            ...job,
            enqueuedAt: new Date().toISOString(),
        };
        const queueRaw = JSON.stringify(queuedJob);
        const markerKey = `${PAYOUT_RETRY_DEDUPE_PREFIX}${job.jobId}`;
        const completedKey = `${PAYOUT_RETRY_DONE_PREFIX}${job.jobId}`;
        const enqueueScript = `
      if redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
      if redis.call('SET', KEYS[2], '1', 'EX', ARGV[2], 'NX') then
        redis.call('LPUSH', KEYS[1], ARGV[1])
        return 1
      end
      return 0
    `;
        const inserted = await this.redis
            .getClient()
            .eval(
                enqueueScript,
                3,
                PAYOUT_RETRY_QUEUE_KEY,
                markerKey,
                completedKey,
                queueRaw,
                PAYOUT_RETRY_DEDUPE_TTL_SECONDS,
            );
        return inserted === 1 ? { ...queuedJob, queueRaw } : queuedJob;
    }

    /** Chuyển nguyên tử job cũ nhất từ hàng đợi sang danh sách đang xử lý. */
    async dequeueRetry(): Promise<PayoutRetryJob | null> {
        const client = this.redis.getClient();
        const raw = await client.rpoplpush(
            PAYOUT_RETRY_QUEUE_KEY,
            PAYOUT_RETRY_PROCESSING_KEY,
        );
        if (!raw) return null;

        try {
            return { ...(JSON.parse(raw) as PayoutRetryJob), queueRaw: raw };
        } catch (error) {
            await client.lrem(PAYOUT_RETRY_PROCESSING_KEY, 1, raw);
            this.logger.error(
                `Discarding malformed payout retry job: ${this.errorMessage(error)}`,
            );
            return null;
        }
    }

    /** Chỉ xóa job khỏi danh sách đang xử lý sau khi xử lý hoàn tất. */
    async acknowledgeRetry(job: PayoutRetryJob): Promise<void> {
        const multi = this.redis.getClient().multi();
        if (job.queueRaw)
            multi.lrem(PAYOUT_RETRY_PROCESSING_KEY, 1, job.queueRaw);
        multi.del(`${PAYOUT_RETRY_DEDUPE_PREFIX}${job.jobId}`);
        if (job.kind === "NOTIFICATION") {
            multi.set(
                `${PAYOUT_RETRY_DONE_PREFIX}${job.jobId}`,
                "1",
                "EX",
                PAYOUT_RETRY_DONE_TTL_SECONDS,
            );
        }
        await multi.exec();
    }

    /** Đưa job lỗi từ danh sách đang xử lý về hàng đợi và tăng số lần thử. */
    async requeueRetry(job: PayoutRetryJob): Promise<void> {
        const client = this.redis.getClient();
        const { queueRaw, ...storedJob } = job;
        const nextJob = { ...storedJob, attempt: job.attempt + 1 };
        const multi = client.multi();
        if (queueRaw) multi.lrem(PAYOUT_RETRY_PROCESSING_KEY, 1, queueRaw);
        multi.lpush(PAYOUT_RETRY_QUEUE_KEY, JSON.stringify(nextJob));
        await multi.exec();
    }

    /** Xử lý job thử lại lệnh chi PayOS hoặc gửi thông báo cho nhà cung cấp. */
    async processRetryJob(job: PayoutRetryJob): Promise<void> {
        if (job.kind === "NOTIFICATION") {
            const failedProviderIds = await this.notifyProviders(
                job.providerIds ?? [],
                job.payoutBatchId ?? "",
            );
            if (failedProviderIds.length > 0) {
                job.providerIds = failedProviderIds;
                throw new Error(
                    `Could not notify ${failedProviderIds.length} provider(s).`,
                );
            }
            return;
        }

        if (
            !job.payoutBatchId ||
            !job.referenceId ||
            !job.idempotencyKey ||
            !job.request
        ) {
            throw new Error(
                "Payout retry job is missing required request data.",
            );
        }

        await this.validateBatchReservation(job);
        let payout: Payout;
        if (!job.payoutId) {
            // Chuẩn hóa cả job cũ trong Redis để lần retry không bị PayOS từ chối.
            for (const payout of job.request.payouts) {
                payout.description = PAYOS_PAYOUT_DESCRIPTION;
            }
            payout = await this.createAndFetchPayOSBatch(
                job.request,
                job.idempotencyKey,
            );
            job.payoutId = payout.id;
        } else {
            payout = await this.withTimeout(
                this.payOS.payouts.get(job.payoutId),
            );
        }
        const providerIds = await this.persistPayoutResults(
            job.payoutBatchId,
            payout,
            job,
        );
        if (providerIds.length > 0) {
            await this.enqueueRetry({
                jobId: `payout-notification:${job.payoutBatchId}`,
                kind: "NOTIFICATION",
                payoutBatchId: job.payoutBatchId,
                providerIds,
                attempt: 0,
            });
        }
    }

    /** Tạo batch PayOS rồi dùng data.id trả về để lấy kết quả batch. */
    private async createAndFetchPayOSBatch(
        request: PayoutBatchRequest,
        idempotencyKey: string,
    ): Promise<Payout> {
        const created = await this.withTimeout(
            this.payOS.payouts.batch.create(request, idempotencyKey),
        );
        await new Promise((resolve) => setTimeout(resolve, 20_000));
        const result = await this.withTimeout(
            this.payOS.payouts.get(created.id),
        );

        this.logger.debug(
            `PayOS payout result for batch ${created.id}: ${JSON.stringify(result)}`,
        );

        return result;
    }

    /** Hỏi lại PayOS các batch còn PROCESSING để đồng bộ trạng thái cuối về CSDL. */
    private async reconcileProcessingBatches(): Promise<void> {
        const batches = await this.prisma.payoutBatch.findMany({
            where: { status: "PROCESSING" },
            orderBy: { createdAt: "asc" },
            take: PAYOUT_RETRY_BATCH_SIZE,
            select: { id: true, batchId: true },
        });

        for (const batch of batches) {
            try {
                const payout = await this.withTimeout(
                    this.payOS.payouts.get(batch.batchId),
                );
                const providerIds = await this.persistPayoutResults(
                    batch.id,
                    payout,
                );
                if (providerIds.length > 0) {
                    await this.enqueueRetry({
                        jobId: `payout-notification:${batch.id}`,
                        kind: "NOTIFICATION",
                        payoutBatchId: batch.id,
                        providerIds,
                        attempt: 0,
                    });
                }
            } catch (error) {
                this.logger.warn(
                    `Could not reconcile payout batch ${batch.batchId}: ${this.errorMessage(error)}`,
                );
            }
        }
    }

    /** Cập nhật batch chi trả và các bút toán Ledger theo hóa đơn trong cùng transaction. */
    async persistPayoutResults(
        batchId: string,
        result: Payout,
        allocationJob?: PayoutRetryJob,
    ): Promise<string[]> {
        return this.prisma.$transaction(async (tx) => {
            let batch = await tx.payoutBatch.findUnique({
                where: { id: batchId },
            });
            if (!batch) {
                if (!allocationJob)
                    throw new Error(`Payout batch ${batchId} not found.`);
                batch = await tx.payoutBatch.create({
                    data: {
                        id: batchId,
                        batchId: result.id,
                        status: result.approvalState as PayoutBatchStatus,
                        createdAt: result.createdAt
                            ? new Date(result.createdAt)
                            : new Date(allocationJob.enqueuedAt),
                        idempotencyKey: allocationJob.idempotencyKey,
                        requestReferenceId: allocationJob.referenceId,
                    },
                });
            } else {
                batch = await tx.payoutBatch.update({
                    where: { id: batchId },
                    data: {
                        batchId: result.id,
                        status: result.approvalState as PayoutBatchStatus,
                        ...(allocationJob?.idempotencyKey
                            ? { idempotencyKey: allocationJob.idempotencyKey }
                            : {}),
                        ...(allocationJob?.referenceId
                            ? { requestReferenceId: allocationJob.referenceId }
                            : {}),
                    },
                });
            }

            // Chỉ tạo ledger sau khi đã nhận dữ liệu GET từ PayOS. Các ledger
            // này cùng transaction với payout_batch để luôn gắn đúng khóa nội bộ.
            if (allocationJob)
                await this.createPayoutLedgerEntries(
                    tx,
                    batchId,
                    allocationJob,
                );

            const entries = await tx.ledger.findMany({
                where: { payoutBatchId: batchId, type: "PAYOUT" },
                select: {
                    id: true,
                    providerId: true,
                    amount: true,
                    status: true,
                    settlementTrancheId: true,
                },
            });
            const entriesByProvider = new Map<string, typeof entries>();
            for (const entry of entries) {
                const providerEntries =
                    entriesByProvider.get(entry.providerId) ?? [];
                providerEntries.push(entry);
                entriesByProvider.set(entry.providerId, providerEntries);
            }

            const notifiedProviderIds: string[] = [];
            for (const transaction of result.transactions ?? []) {
                const providerEntries = entriesByProvider.get(
                    transaction.referenceId,
                );
                if (!providerEntries?.length) {
                    this.logger.warn(
                        `PayOS returned an unknown payout reference ${transaction.referenceId}.`,
                    );
                    continue;
                }
                const requestedAmount = providerEntries.reduce(
                    (sum, entry) => sum + Number(entry.amount),
                    0,
                );
                const amountMatches =
                    Number(transaction.amount) === requestedAmount;
                const ledgerStatus = amountMatches
                    ? this.mapTransactionStatus(transaction.state)
                    : "UNKNOWN";
                const errorMessage = amountMatches
                    ? transaction.errorMessage
                    : `PayOS payout amount mismatch: expected ${requestedAmount}, received ${transaction.amount}.`;
                const completedAt =
                    ledgerStatus === "SUCCEEDED" ? new Date() : null;

                await tx.ledger.updateMany({
                    where: {
                        payoutBatchId: batchId,
                        providerId: transaction.referenceId,
                        type: "PAYOUT",
                    },
                    data: {
                        status: ledgerStatus,
                        errorMessage: errorMessage || null,
                        completedAt,
                        updatedAt: new Date(),
                    },
                });

                for (const entry of providerEntries) {
                    if (!entry.settlementTrancheId) continue;
                    if (ledgerStatus === "SUCCEEDED") {
                        await this.completeTranchePayout(
                            tx,
                            entry.settlementTrancheId,
                            Number(entry.amount),
                        );
                    } else if (["FAILED", "CANCELLED"].includes(ledgerStatus)) {
                        await this.releaseTrancheReservation(
                            tx,
                            entry.settlementTrancheId,
                        );
                    }
                }

                // externalTransactionId là duy nhất trong Ledger nên chỉ lưu trên một dòng phân bổ.
                if (transaction.id) {
                    await tx.ledger.update({
                        where: { id: providerEntries[0].id },
                        data: { externalTransactionId: transaction.id },
                    });
                }
                if (ledgerStatus === "SUCCEEDED") {
                    notifiedProviderIds.push(transaction.referenceId);
                }
            }

            const returnedProviderIds = new Set(
                (result.transactions ?? []).map(
                    (transaction) => transaction.referenceId,
                ),
            );
            for (const [providerId] of entriesByProvider) {
                if (returnedProviderIds.has(providerId)) continue;
                await tx.ledger.updateMany({
                    where: {
                        payoutBatchId: batchId,
                        providerId,
                        type: "PAYOUT",
                    },
                    data: {
                        status: "UNKNOWN",
                        errorMessage:
                            "PayOS response did not include this provider transaction.",
                        updatedAt: new Date(),
                    },
                });
            }

            return notifiedProviderIds;
        });
    }

    private async completeTranchePayout(
        tx: Prisma.TransactionClient,
        trancheId: string,
        amountPaidToProvider: number,
    ) {
        const now = new Date();
        const trancheUpdate = await tx.settlementTranche.updateMany({
            where: { id: trancheId, status: "RESERVED" },
            data: { status: "PAID", paidAt: now },
        });
        if (!trancheUpdate.count) return;
        const trancheInvoice = await tx.settlementTranche.findUnique({
            where: { id: trancheId },
            select: {
                invoiceId: true,
                settlementPlan: { select: { status: true } },
            },
        });
        // If the plan was cancelled (for example, contract activation failed),
        // a reserved payout that completed late creates additional recovery debt.
        // For a normal partial refund, the adjustment is already allocated over
        // the remaining tranches, so increasing its target here would deduct twice.
        if (trancheInvoice?.settlementPlan.status === "CANCELLED") {
            const refundAdjustments = await tx.settlementAdjustment.findMany({
                where: {
                    invoiceId: trancheInvoice.invoiceId,
                    type: "CUSTOMER_REFUND",
                    status: { in: ["PENDING", "PROCESSING"] },
                },
            });
            for (const adjustment of refundAdjustments) {
                const remainingRefund = Math.max(
                    0,
                    Number(adjustment.amount) -
                        Number(adjustment.providerRecoveryAmount),
                );
                const additionalRecovery = Math.min(
                    amountPaidToProvider,
                    remainingRefund,
                );
                if (additionalRecovery > 0) {
                    await tx.settlementAdjustment.update({
                        where: { id: adjustment.id },
                        data: {
                            providerRecoveryAmount: {
                                increment: additionalRecovery,
                            },
                        },
                    });
                }
            }
        }
        const allocations = await tx.settlementAdjustmentAllocation.findMany({
            where: { settlementTrancheId: trancheId, status: "RESERVED" },
        });
        for (const allocation of allocations) {
            const changed = await tx.settlementAdjustmentAllocation.updateMany({
                where: { id: allocation.id, status: "RESERVED" },
                data: { status: "APPLIED", updatedAt: now },
            });
            if (!changed.count) continue;
            const adjustment = await tx.settlementAdjustment.update({
                where: { id: allocation.settlementAdjustmentId },
                data: {
                    providerRecoveredAmount: { increment: allocation.amount },
                },
            });
            const recoveryReference = `PROVIDER_RECOVERY:${allocation.settlementAdjustmentId}:${trancheId}`;
            await tx.ledger.upsert({
                where: { referenceId: recoveryReference },
                create: {
                    providerId: adjustment.providerId,
                    invoiceId: adjustment.invoiceId,
                    settlementAdjustmentId: adjustment.id,
                    settlementTrancheId: trancheId,
                    type: "PROVIDER_RECOVERY",
                    amount: allocation.amount,
                    currency: "VND",
                    status: "SUCCEEDED",
                    referenceId: recoveryReference,
                    completedAt: now,
                },
                update: {
                    status: "SUCCEEDED",
                    completedAt: now,
                },
            });
            await tx.settlementAdjustment.update({
                where: { id: adjustment.id },
                data: {
                    status:
                        Number(adjustment.providerRecoveredAmount) >=
                        Number(adjustment.providerRecoveryAmount)
                            ? "SUCCEEDED"
                            : "PROCESSING",
                    completedAt:
                        Number(adjustment.providerRecoveredAmount) >=
                        Number(adjustment.providerRecoveryAmount)
                            ? now
                            : null,
                },
            });
        }
        const tranche = await tx.settlementTranche.findUnique({
            where: { id: trancheId },
            select: { settlementPlanId: true },
        });
        if (tranche) {
            const openCount = await tx.settlementTranche.count({
                where: {
                    settlementPlanId: tranche.settlementPlanId,
                    status: { not: "PAID" },
                },
            });
            if (openCount === 0) {
                await tx.settlementPlan.update({
                    where: { id: tranche.settlementPlanId },
                    data: { status: "SETTLED" },
                });
            }
        }
    }

    private async releaseTrancheReservation(
        tx: Prisma.TransactionClient,
        trancheId: string,
    ) {
        await tx.settlementAdjustmentAllocation.updateMany({
            where: { settlementTrancheId: trancheId, status: "RESERVED" },
            data: { status: "RELEASED", updatedAt: new Date() },
        });
        await tx.settlementTranche.updateMany({
            where: { id: trancheId, status: "RESERVED" },
            data: { status: "SCHEDULED", reservedAt: null },
        });
    }

    /** Chỉ thông báo cho nhà cung cấp sau khi PayOS xác nhận giao dịch chi thành công. */
    async notifyProviders(
        providerIds: string[],
        batchId: string,
    ): Promise<string[]> {
        const failedProviderIds: string[] = [];
        for (const providerId of [...new Set(providerIds)]) {
            const notifPayload = {
                userId: providerId,
                providerId,
                title: "Đã chuyển doanh thu",
                content: `Khoản doanh thu trong đợt chi ${batchId} đã được chuyển đến tài khoản ngân hàng của bạn.`,
            };
            try {
                if (this.outboxService && (this.prisma as any)?.outboxMessage?.create) {
                    const enqueueInTx = async (tx: any) => {
                        await this.outboxService!.enqueueCommand(tx, {
                            commandId: randomUUID(),
                            commandType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
                            targetService: "notification-service",
                            idempotencyKey: deriveCommandIdempotencyKey({
                                operationScope: "PAYOUT_NOTIFY_V1",
                                commandType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
                                actorId: providerId,
                                tenantScope: DEFAULT_TENANT_SCOPE,
                                rawKey: `${batchId}:${providerId}`,
                            }),
                            correlationId: randomUUID(),
                            aggregateType: "PayoutBatch",
                            aggregateId: batchId,
                            payload: notifPayload,
                        });
                    };
                    if (typeof (this.prisma as any).$transaction === "function") {
                        await (this.prisma as any).$transaction(enqueueInTx);
                    } else {
                        await enqueueInTx(this.prisma);
                    }
                } else {
                    await this.secureRpc.send(
                        this.notificationClient,
                        { cmd: NotificationPatterns.CREATE_IN_APP },
                        notifPayload,
                        5_000,
                    );
                }
            } catch (error) {
                this.logger.warn(
                    `Provider payout notification failed for ${providerId}: ${this.errorMessage(error)}`,
                );
                failedProviderIds.push(providerId);
            }
        }
        return failedProviderIds;
    }

    private async findEligibleTranches(): Promise<EligibleTranche[]> {
        const rows = await this.prisma.settlementTranche.findMany({
            where: {
                status: "SCHEDULED",
                // Treat dueAt as a calendar date: every tranche dated today is eligible all day.
                dueAt: { lt: startOfNextVietnamDay() },
                settlementPlan: {
                    is: {
                        status: "OPEN",
                        invoice: { is: { status: "PAID" } },
                    },
                },
            },
            orderBy: [{ dueAt: "asc" }, { sequence: "asc" }],
            take: 2_000,
            select: {
                id: true,
                invoiceId: true,
                providerId: true,
                amount: true,
                settlementPlan: {
                    select: {
                        invoice: {
                            select: { contractId: true, purpose: true },
                        },
                    },
                },
            },
        });

        const prepaymentTranches = rows.filter(
            (row) =>
                row.settlementPlan.invoice.purpose === "CONTRACT_PREPAYMENT",
        );
        const contractIds = [
            ...new Set(
                prepaymentTranches
                    .map((row) => row.settlementPlan.invoice.contractId)
                    .filter((id): id is string => Boolean(id)),
            ),
        ];

        let activeContractIds = new Set<string>();
        if (contractIds.length > 0) {
            try {
                const statuses = await this.secureRpc.send<
                    Array<{ id: string; status: string }>
                >(
                    this.contractClient,
                    { cmd: CustomerPatterns.GET_CONTRACT_STATUSES_BY_IDS },
                    { contractIds },
                    10_000,
                );
                activeContractIds = new Set(
                    (statuses ?? [])
                        .filter((contract) => contract.status === "ACTIVE")
                        .map((contract) => contract.id),
                );
            } catch (error) {
                // Fail closed for every prepayment tranche; unrelated tranches can still be paid.
                this.logger.warn(
                    `Could not verify contract status for prepayment tranches; deferring them: ${this.errorMessage(error)}`,
                );
            }
        }

        return rows
            .filter((row) => {
                const isPrepayment =
                    row.settlementPlan.invoice.purpose ===
                    "CONTRACT_PREPAYMENT";
                if (!isPrepayment) return true;

                const contractId = row.settlementPlan.invoice.contractId;
                return Boolean(contractId && activeContractIds.has(contractId));
            })
            .map((row) => ({
                trancheId: row.id,
                invoiceId: row.invoiceId,
                providerId: row.providerId,
                grossAmount: Number(row.amount),
            }));
    }

    /** Khóa từng nhà cung cấp, phân bổ nợ vào các tranche đến hạn rồi giữ chỗ trước khi gọi PayOS. */
    private async reserveDueTranches(
        candidates: EligibleTranche[],
    ): Promise<ReservedTranche[]> {
        return this.prisma.$transaction(
            async (tx) => {
                const result: ReservedTranche[] = [];
                const providerIds = [
                    ...new Set(candidates.map((item) => item.providerId)),
                ];
                for (const providerId of providerIds) {
                    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${providerId}, 0)) IS NULL AS "lockResult"`;
                    const providerCandidates = candidates.filter(
                        (item) => item.providerId === providerId,
                    );
                    const tranches = await tx.settlementTranche.findMany({
                        where: {
                            id: {
                                in: providerCandidates.map(
                                    (item) => item.trancheId,
                                ),
                            },
                            status: "SCHEDULED",
                            dueAt: { lt: startOfNextVietnamDay() },
                        },
                        orderBy: [{ dueAt: "asc" }, { sequence: "asc" }],
                    });
                    const adjustments = await tx.settlementAdjustment.findMany({
                        where: {
                            providerId,
                            status: { in: ["PENDING", "PROCESSING"] },
                        },
                        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
                        include: {
                            allocations: { where: { status: "RESERVED" } },
                        },
                    });
                    const outstandingByAdjustment = new Map<string, number>();
                    for (const adjustment of adjustments) {
                        const reserved = adjustment.allocations.reduce(
                            (sum, allocation) =>
                                sum + Number(allocation.amount),
                            0,
                        );
                        outstandingByAdjustment.set(
                            adjustment.id,
                            Math.max(
                                0,
                                Number(adjustment.providerRecoveryAmount) -
                                    Number(adjustment.providerRecoveredAmount) -
                                    reserved,
                            ),
                        );
                    }

                    for (const tranche of tranches) {
                        const allocations: Array<{
                            adjustmentId: string;
                            amount: number;
                        }> = [];
                        let capacity = Number(tranche.amount);
                        if (!Number.isSafeInteger(capacity) || capacity <= 0) {
                            throw new Error(
                                `Invalid settlement tranche amount ${tranche.id}.`,
                            );
                        }
                        for (const adjustment of adjustments) {
                            if (capacity <= 0) break;
                            const outstanding =
                                outstandingByAdjustment.get(adjustment.id) ?? 0;
                            if (outstanding <= 0) continue;
                            const amount = Math.min(capacity, outstanding);
                            const existing =
                                await tx.settlementAdjustmentAllocation.findUnique(
                                    {
                                        where: {
                                            settlementAdjustmentId_settlementTrancheId:
                                                {
                                                    settlementAdjustmentId:
                                                        adjustment.id,
                                                    settlementTrancheId:
                                                        tranche.id,
                                                },
                                        },
                                    },
                                );
                            if (existing) {
                                if (existing.status === "RELEASED") {
                                    await tx.settlementAdjustmentAllocation.update(
                                        {
                                            where: { id: existing.id },
                                            data: {
                                                amount,
                                                status: "RESERVED",
                                                updatedAt: new Date(),
                                            },
                                        },
                                    );
                                } else if (
                                    existing.status !== "RESERVED" ||
                                    Number(existing.amount) !== amount
                                ) {
                                    throw new Error(
                                        `Conflicting recovery allocation for tranche ${tranche.id}.`,
                                    );
                                }
                            } else {
                                await tx.settlementAdjustmentAllocation.create({
                                    data: {
                                        settlementAdjustmentId: adjustment.id,
                                        settlementTrancheId: tranche.id,
                                        amount,
                                        status: "RESERVED",
                                    },
                                });
                            }
                            allocations.push({
                                adjustmentId: adjustment.id,
                                amount,
                            });
                            capacity -= amount;
                            outstandingByAdjustment.set(
                                adjustment.id,
                                outstanding - amount,
                            );
                        }

                        if (capacity === 0) {
                            await this.completeRecoveryOnlyTranche(
                                tx,
                                tranche.id,
                                allocations,
                            );
                            continue;
                        }
                        await tx.settlementTranche.update({
                            where: { id: tranche.id },
                            data: {
                                status: "RESERVED",
                                reservedAt: new Date(),
                            },
                        });
                        result.push({
                            trancheId: tranche.id,
                            invoiceId: tranche.invoiceId,
                            providerId,
                            grossAmount: Number(tranche.amount),
                            amount: capacity,
                            recoveryAllocations: allocations,
                        });
                    }
                }
                return result;
            },
            { maxWait: 10_000, timeout: 30_000 },
        );
    }

    private async completeRecoveryOnlyTranche(
        tx: import("@prisma/client-billing").Prisma.TransactionClient,
        trancheId: string,
        allocations: Array<{ adjustmentId: string; amount: number }>,
    ) {
        const now = new Date();
        await tx.settlementTranche.update({
            where: { id: trancheId },
            data: { status: "PAID", reservedAt: now, paidAt: now },
        });
        for (const allocation of allocations) {
            const updated = await tx.settlementAdjustmentAllocation.updateMany({
                where: {
                    settlementAdjustmentId: allocation.adjustmentId,
                    settlementTrancheId: trancheId,
                    status: "RESERVED",
                },
                data: { status: "APPLIED", updatedAt: now },
            });
            if (!updated.count) continue;
            const adjustment = await tx.settlementAdjustment.update({
                where: { id: allocation.adjustmentId },
                data: {
                    providerRecoveredAmount: { increment: allocation.amount },
                },
            });
            await tx.ledger.upsert({
                where: {
                    referenceId: `PROVIDER_RECOVERY:${allocation.adjustmentId}:${trancheId}`,
                },
                create: {
                    providerId: adjustment.providerId,
                    invoiceId: adjustment.invoiceId,
                    settlementAdjustmentId: adjustment.id,
                    settlementTrancheId: trancheId,
                    type: "PROVIDER_RECOVERY",
                    amount: allocation.amount,
                    currency: "VND",
                    status: "SUCCEEDED",
                    referenceId: `PROVIDER_RECOVERY:${allocation.adjustmentId}:${trancheId}`,
                    completedAt: now,
                },
                update: {
                    amount: allocation.amount,
                    status: "SUCCEEDED",
                    completedAt: now,
                },
            });
            await tx.settlementAdjustment.update({
                where: { id: adjustment.id },
                data: {
                    status:
                        Number(adjustment.providerRecoveredAmount) >=
                        Number(adjustment.providerRecoveryAmount)
                            ? "SUCCEEDED"
                            : "PROCESSING",
                    completedAt:
                        Number(adjustment.providerRecoveredAmount) >=
                        Number(adjustment.providerRecoveryAmount)
                            ? now
                            : null,
                },
            });
        }
        const tranche = await tx.settlementTranche.findUnique({
            where: { id: trancheId },
            select: { settlementPlanId: true },
        });
        if (
            tranche &&
            (await tx.settlementTranche.count({
                where: {
                    settlementPlanId: tranche.settlementPlanId,
                    status: { not: "PAID" },
                },
            })) === 0
        ) {
            await tx.settlementPlan.update({
                where: { id: tranche.settlementPlanId },
                data: { status: "SETTLED" },
            });
        }
    }

    private async getProviderProfiles(
        providerIds: string[],
    ): Promise<Map<string, ProviderPayoutProfile>> {
        const profiles = new Map<string, ProviderPayoutProfile>();
        const results = await Promise.allSettled(
            providerIds.map((providerId) =>
                this.secureRpc.send<ProviderPayoutProfile>(
                    this.identityClient,
                    { cmd: ProviderIdentityPatterns.GET_BY_ID },
                    providerId,
                    10_000,
                ),
            ),
        );
        results.forEach((result, index) => {
            if (result.status === "fulfilled") {
                profiles.set(providerIds[index], result.value);
            } else {
                this.logger.warn(
                    `Could not get provider payout profile ${providerIds[index]}: ${this.errorMessage(result.reason)}`,
                );
            }
        });
        return profiles;
    }

    private async createPayoutLedgerEntries(
        tx: Prisma.TransactionClient,
        batchId: string,
        job: PayoutRetryJob,
    ): Promise<void> {
        const invoiceAmounts = job.invoiceAmounts ?? {};
        if (job.trancheMap) {
            for (const [providerId, trancheItems] of Object.entries(
                job.trancheMap,
            )) {
                for (const trancheItem of trancheItems) {
                    const referenceId = `PAYOUT:${job.referenceId}:${providerId}:${trancheItem.trancheId}`;
                    const existing = await tx.ledger.findUnique({
                        where: { referenceId },
                    });
                    if (existing) {
                        if (
                            existing.providerId !== providerId ||
                            existing.invoiceId !== trancheItem.invoiceId ||
                            existing.settlementTrancheId !==
                                trancheItem.trancheId ||
                            Number(existing.amount) !== trancheItem.amount ||
                            existing.payoutBatchId !== batchId
                        ) {
                            throw new Error(
                                `Conflicting payout ledger reservation ${referenceId}.`,
                            );
                        }
                        continue;
                    }
                    const destMeta = job.payoutDestinationMap?.[providerId];
                    await tx.ledger.create({
                        data: {
                            providerId,
                            invoiceId: trancheItem.invoiceId,
                            settlementTrancheId: trancheItem.trancheId,
                            payoutBatchId: batchId,
                            type: "PAYOUT",
                            amount: trancheItem.amount,
                            currency: "VND",
                            status: "PENDING",
                            referenceId,
                            idempotencyKey: `${job.idempotencyKey}:${providerId}:${trancheItem.trancheId}`,
                            ...(destMeta?.payoutDestinationRef
                                ? {
                                      payoutDestinationRef: destMeta.payoutDestinationRef,
                                      payoutProfileVersion: destMeta.payoutProfileVersion ?? null,
                                  }
                                : {}),
                            createdAt: new Date(job.enqueuedAt),
                            updatedAt: new Date(),
                        },
                    });
                }
            }
            return;
        }

        for (const [providerId, amountsByInvoice] of Object.entries(
            invoiceAmounts,
        )) {
            for (const [invoiceId, amount] of Object.entries(
                amountsByInvoice,
            )) {
                const referenceId = `PAYOUT:${job.referenceId}:${providerId}:${invoiceId}`;
                const existing = await tx.ledger.findUnique({
                    where: { referenceId },
                });
                if (existing) {
                    if (
                        existing.providerId !== providerId ||
                        existing.invoiceId !== invoiceId ||
                        Number(existing.amount) !== amount ||
                        existing.payoutBatchId !== batchId
                    ) {
                        throw new Error(
                            `Conflicting payout ledger reservation ${referenceId}.`,
                        );
                    }
                    continue;
                }
                await tx.ledger.create({
                    data: {
                        providerId,
                        invoiceId,
                        payoutBatchId: batchId,
                        type: "PAYOUT",
                        amount,
                        currency: "VND",
                        status: "PENDING",
                        referenceId,
                        idempotencyKey: `${job.idempotencyKey}:${providerId}:${invoiceId}`,
                        createdAt: new Date(job.enqueuedAt),
                        updatedAt: new Date(),
                    },
                });
            }
        }
    }

    private async validateBatchReservation(job: PayoutRetryJob): Promise<void> {
        const request = job.request!;
        const invoiceAmounts = job.invoiceAmounts ?? {};
        const invoiceMap = job.invoiceMap ?? {};

        for (const item of request.payouts) {
            const providerId = item.referenceId;
            const amounts = invoiceAmounts[providerId];
            const invoiceIds = invoiceMap[providerId] ?? [];
            if (!amounts || invoiceIds.length === 0) {
                throw new Error(
                    `Payout job has no invoice allocation for provider ${providerId}.`,
                );
            }
            const allocatedInvoiceIds = Object.keys(amounts);
            const allocatedTotal = Object.values(amounts).reduce(
                (sum, amount) => sum + amount,
                0,
            );
            if (
                !Number.isSafeInteger(allocatedTotal) ||
                allocatedTotal !== item.amount ||
                allocatedInvoiceIds.length !== new Set(invoiceIds).size ||
                allocatedInvoiceIds.some(
                    (invoiceId) => !invoiceIds.includes(invoiceId),
                )
            ) {
                throw new Error(
                    `Payout amount does not match invoice allocation for provider ${providerId}.`,
                );
            }
            if (job.trancheMap) {
                const tranches = job.trancheMap[providerId];
                const trancheTotal =
                    tranches?.reduce(
                        (sum, tranche) => sum + tranche.amount,
                        0,
                    ) ?? 0;
                const trancheIds =
                    tranches?.map((tranche) => tranche.trancheId) ?? [];
                if (
                    !tranches?.length ||
                    trancheTotal !== item.amount ||
                    new Set(trancheIds).size !== trancheIds.length ||
                    trancheIds.some((id) => !id)
                ) {
                    throw new Error(
                        `Payout request does not match settlement tranches for provider ${providerId}.`,
                    );
                }
            }
        }

        if (job.trancheMap) {
            await this.prisma.$transaction(async (tx) => {
                for (const [providerId, trancheItems] of Object.entries(
                    job.trancheMap!,
                )) {
                    const amountByInvoice: Record<string, number> = {};
                    for (const trancheItem of trancheItems) {
                        amountByInvoice[trancheItem.invoiceId] =
                            (amountByInvoice[trancheItem.invoiceId] ?? 0) +
                            trancheItem.amount;
                        const tranche = await tx.settlementTranche.findUnique({
                            where: { id: trancheItem.trancheId },
                            select: {
                                providerId: true,
                                invoiceId: true,
                                amount: true,
                                status: true,
                            },
                        });
                        if (
                            !tranche ||
                            tranche.providerId !== providerId ||
                            tranche.invoiceId !== trancheItem.invoiceId ||
                            tranche.status !== "RESERVED"
                        )
                            throw new Error(
                                `Settlement tranche ${trancheItem.trancheId} is not reserved for this payout.`,
                            );

                        const activeAllocations =
                            await tx.settlementAdjustmentAllocation.findMany({
                                where: {
                                    settlementTrancheId: trancheItem.trancheId,
                                    status: "RESERVED",
                                },
                                select: {
                                    settlementAdjustmentId: true,
                                    amount: true,
                                },
                            });
                        const allocationAmount = activeAllocations.reduce(
                            (sum, item) => sum + Number(item.amount),
                            0,
                        );
                        const expectedAllocation =
                            trancheItem.recoveryAllocations.reduce(
                                (sum, item) => sum + item.amount,
                                0,
                            );
                        if (
                            Number(tranche.amount) - allocationAmount !==
                                trancheItem.amount ||
                            allocationAmount !== expectedAllocation
                        )
                            throw new Error(
                                `Recovery allocation changed for tranche ${trancheItem.trancheId}.`,
                            );
                        for (const expected of trancheItem.recoveryAllocations) {
                            if (
                                !activeAllocations.some(
                                    (item) =>
                                        item.settlementAdjustmentId ===
                                            expected.adjustmentId &&
                                        Number(item.amount) === expected.amount,
                                )
                            )
                                throw new Error(
                                    `Missing reserved provider recovery for tranche ${trancheItem.trancheId}.`,
                                );
                        }
                    }
                    if (
                        JSON.stringify(amountByInvoice) !==
                        JSON.stringify(invoiceAmounts[providerId] ?? {})
                    ) {
                        throw new Error(
                            `Invoice allocation does not match tranche payout for provider ${providerId}.`,
                        );
                    }
                }
            });
        }
    }

    private async markBatchUnknown(
        batchId: string,
        reason: string,
    ): Promise<void> {
        try {
            await this.prisma.$transaction([
                this.prisma.payoutBatch.updateMany({
                    where: { id: batchId },
                    data: { status: "PROCESSING" },
                }),
                this.prisma.ledger.updateMany({
                    where: {
                        payoutBatchId: batchId,
                        type: "PAYOUT",
                        status: { in: ["PENDING", "PROCESSING"] },
                    },
                    data: {
                        status: "UNKNOWN",
                        errorMessage: reason,
                        updatedAt: new Date(),
                    },
                }),
            ]);
        } catch (error) {
            this.logger.error(
                `Could not mark payout batch ${batchId} unknown: ${this.errorMessage(error)}`,
            );
        }
    }

    private async recoverInFlightJobs(): Promise<void> {
        const client = this.redis.getClient();
        while (
            await client.rpoplpush(
                PAYOUT_RETRY_PROCESSING_KEY,
                PAYOUT_RETRY_QUEUE_KEY,
            )
        ) {
            // Đưa các job chưa hoàn tất trở lại hàng đợi sau khi worker bị dừng đột ngột.
        }
    }

    private async releaseLock(key: string, token: string): Promise<void> {
        try {
            await this.redis
                .getClient()
                .eval(
                    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                    1,
                    key,
                    token,
                );
        } catch (error) {
            this.logger.warn(
                `Could not release Redis lock ${key}: ${this.errorMessage(error)}`,
            );
        }
    }

    private mapTransactionStatus(state: string): LedgerStatus {
        switch (state) {
            case "SUCCEEDED":
                return "SUCCEEDED";
            case "FAILED":
            case "REVERSED":
                return "FAILED";
            case "CANCELLED":
                return "CANCELLED";
            case "RECEIVED":
            case "PROCESSING":
                return "PROCESSING";
            case "ON_HOLD":
            default:
                return "UNKNOWN";
        }
    }

    private async withTimeout<T>(promise: Promise<T>): Promise<T> {
        return firstValueFrom(
            from(promise).pipe(timeout(PAYOS_REQUEST_TIMEOUT_MS)),
        );
    }

    private errorMessage(error: unknown): string {
        if (error instanceof Error && error.message !== "[object Object]") {
            return error.message;
        }
        if (typeof error === "string") return error;
        if (error && typeof error === "object") {
            const details = error as Record<string, unknown>;
            const nestedError =
                typeof details.getError === "function"
                    ? (details.getError as () => unknown)()
                    : undefined;
            const message =
                (nestedError as Record<string, unknown> | undefined)?.message ??
                details.message ??
                details.error;
            if (typeof message === "string") return message;
            if (message !== undefined) {
                try {
                    return JSON.stringify(message);
                } catch {
                    // Dùng biểu diễn tổng quát bên dưới nếu lỗi không thể tuần tự hóa.
                }
            }
            try {
                return JSON.stringify(error);
            } catch {
                return Object.prototype.toString.call(error);
            }
        }
        return String(error);
    }
}
