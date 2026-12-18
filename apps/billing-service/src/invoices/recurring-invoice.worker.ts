import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { ClientProxy } from "@nestjs/microservices";
import { randomInt } from "crypto";
import { Prisma, RecurringInvoiceRunStatus, RecurringInvoiceRunTrigger } from "@prisma/client-billing";
import { RedisService, SecureRpcService, releaseRedisLock, tryAcquireRedisLock } from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { PrismaService } from "../prisma/prisma.service";

function calculateTieredAmount(quantity: number, tiers: Array<{ fromValue: number | null; toValue: number | null; price: number }>, basePrice: number) {
    if (tiers.length === 0) return quantity * basePrice;
    let total = 0;
    for (const tier of tiers) {
        const from = Math.max(0, tier.fromValue ?? 0);
        const to = tier.toValue ?? quantity;
        const units = Math.max(0, Math.min(quantity, to) - from);
        total += units * tier.price;
    }
    return total;
}

@Injectable()
export class RecurringInvoiceWorker implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(RecurringInvoiceWorker.name);
    private isRunning = false;
    private startupTimer?: NodeJS.Timeout;

    constructor(
        private readonly prisma: PrismaService,
        @Inject("CONTRACT_SERVICE") private readonly contractClient: ClientProxy,
        @Inject("CATALOG_SERVICE") private readonly catalogClient: ClientProxy,
        private readonly secureRpc: SecureRpcService,
        @Optional() private readonly redisService?: RedisService,
    ) {}

    onModuleInit() {
        if (process.env.RECURRING_INVOICE_CRON_ENABLED === "false") return;
        // Bù hóa đơn của kỳ hợp đồng hiện tại sau khi Billing khởi động.
        this.startupTimer = setTimeout(() => {
            void this.run(RecurringInvoiceRunTrigger.STARTUP).catch((error: any) => {
                // Không để lỗi RPC của job nền gây unhandled rejection và làm dừng Billing Service.
                this.logger.warn(`Recurring invoice startup run deferred: ${error?.message || error}`);
            });
        }, 30_000);
        this.startupTimer.unref();
    }

    onModuleDestroy() {
        if (this.startupTimer) clearTimeout(this.startupTimer);
    }

    // Quét thường xuyên để phát hành sát ngày bắt đầu kỳ của từng hợp đồng;
    // kỳ thanh toán được tính từ ngày hiệu lực hợp đồng, không theo giờ cron.
    @Cron("0 33 3 * * *", { name: "recurring-invoice-issuance", timeZone: "Asia/Ho_Chi_Minh" })
    async runScheduled() {
        if (process.env.RECURRING_INVOICE_CRON_ENABLED === "false") return;
        try {
            await this.run(RecurringInvoiceRunTrigger.SCHEDULED);
        } catch (error: any) {
            // Job sẽ thử lại ở lịch chạy tiếp theo; API hóa đơn vẫn tiếp tục phục vụ.
            this.logger.warn(`Recurring invoice scheduled run failed: ${error?.message || error}`);
        }
    }

    async run(triggerType: RecurringInvoiceRunTrigger = RecurringInvoiceRunTrigger.SCHEDULED) {
        if (this.isRunning) return { scanned: 0, created: 0, skipped: 0, failed: 0 };
        const startedAt = new Date();
        const runRecord = await this.prisma.recurringInvoiceRun.create({
            data: { triggerType, status: RecurringInvoiceRunStatus.RUNNING, startedAt, createdAt: startedAt },
            select: { id: true },
        });
        const lockKey = "sh:lock:billing:recurring-invoice-issuance";
        const lockToken = await tryAcquireRedisLock(this.redisService, lockKey, 15 * 60);
        if (!lockToken) {
            await this.finishRunRecord(runRecord.id, {
                status: RecurringInvoiceRunStatus.SKIPPED_LOCKED,
                finishedAt: new Date(),
            });
            return { scanned: 0, created: 0, skipped: 0, failed: 0 };
        }
        this.isRunning = true;
        const result = { scanned: 0, created: 0, skipped: 0, failed: 0 };
        let firstErrorMessage: string | null = null;

        try {
            const duePeriods = await this.secureRpc.send<any[]>(
                this.contractClient,
                { cmd: CustomerPatterns.GET_DUE_RECURRING_BILLING_PERIODS },
                {},
                15_000,
            );
            const candidates = Array.isArray(duePeriods) ? duePeriods : [];
            result.scanned = candidates.length;
            const servicePriceIds = [...new Set(candidates.flatMap((candidate) =>
                (candidate.services ?? []).map((service: any) => service.servicePriceId),
            ))];
            const details = servicePriceIds.length
                ? await this.secureRpc.send<any[]>(
                    this.catalogClient,
                    { cmd: CustomerPatterns.GET_SERVICE_PRICE_DETAILS },
                    { servicePriceIds },
                    15_000,
                )
                : [];
            const detailById = new Map((details ?? []).map((detail) => [detail.servicePriceId, detail]));

            for (const candidate of candidates) {
                try {
                    const existing = await this.prisma.invoice.findFirst({
                        where: { billingPeriodId: candidate.billingPeriod?.id },
                        select: { id: true },
                    });
                    if (existing) {
                        result.skipped++;
                        continue;
                    }

                    // The initial rent may have been paid at contract registration
                    // without a billingPeriodId. Exclude those already-paid service lines
                    // from the first recurring invoice, while still invoicing other lines.
                    const candidateServices = candidate.services ?? [];
                    const paidInitialServiceIds = new Set<string>();
                    if (candidate.roomId && candidate.isInitialPeriod && candidateServices.length > 0) {
                        const paidInitialInvoices = await this.prisma.invoice.findMany({
                            where: {
                                contractId: candidate.contractId,
                                billingPeriodId: null,
                                status: "PAID",
                                purpose: { in: ["SERVICE", "CONTRACT_PREPAYMENT"] },
                                items: { some: { servicePriceId: { in: candidateServices.map((service: any) => service.servicePriceId) } } },
                            },
                            select: { items: { select: { servicePriceId: true } } },
                        });
                        for (const invoice of paidInitialInvoices) {
                            for (const item of invoice.items) {
                                if (item.servicePriceId) paidInitialServiceIds.add(item.servicePriceId);
                            }
                        }
                    }

                    // Fixed recurring charges belong to the new contract period;
                    // metered services are billed from usage in the immediately prior period.
                    const usagePeriodId = candidate.previousBillingPeriod?.id ?? null;
                    const usageRows = usagePeriodId ? await this.prisma.serviceUsage.findMany({
                        where: { billingPeriodId: usagePeriodId },
                        include: {
                            startReading: { include: { meter: true } },
                            endReading: { include: { meter: true } },
                        },
                    }) : [];
                    const items: Array<{ servicePriceId: string; quantity: number; unit: string; unitPrice: number; amount: number }> = [];
                    for (const service of candidate.services ?? []) {
                        if (paidInitialServiceIds.has(service.servicePriceId)) continue;
                        const detail = detailById.get(service.servicePriceId);
                        if (!detail || detail.service?.billingRule?.billingFrequency !== "RECURRING") continue;
                        const method = detail.service.billingRule.calculationMethod;
                        const quantity = method === "METERED"
                            ? usageRows
                                .filter((usage) => usage.startReading.meter.serviceId === detail.service.id && usage.endReading.meter.serviceId === detail.service.id)
                                .reduce((sum, usage) => sum + Math.max(0, Number(usage.endReading.value) - Number(usage.startReading.value)), 0)
                            : method === "FIXED" ? 1 : Math.max(0, Number(service.quantity) || 1);
                        const unitPrice = Number(detail.price);
                        if (!Number.isFinite(unitPrice) || unitPrice < 0) continue;
                        // A service with no recorded consumption contributes no metered line;
                        // it must not prevent the room-rent line from being issued.
                        if (method === "METERED" && quantity <= 0) continue;
                        const tiers = Array.isArray(detail.tiers) ? detail.tiers : [];
                        const amount = method === "METERED"
                            ? calculateTieredAmount(quantity, tiers, unitPrice)
                            : quantity * unitPrice;
                        items.push({
                            servicePriceId: service.servicePriceId,
                            quantity,
                            unit: detail.unit || "Lần",
                            unitPrice: quantity > 0 ? amount / quantity : unitPrice,
                            amount: new Prisma.Decimal(amount).toNumber(),
                        });
                    }
                    if (items.length === 0) {
                        result.skipped++;
                        continue;
                    }
                    const total = items.reduce((sum, item) => sum + item.amount, 0);
                    const periodStart = new Date(candidate.billingPeriod.periodStart);
                    const now = new Date();

                    const month = `${periodStart.getFullYear()}${String(periodStart.getMonth() + 1).padStart(2, "0")}`;
                    let wasCreated = false;
                    for (let attempt = 0; attempt < 5; attempt += 1) {
                        const invoiceNumber = `HDDV-${month}-${String(randomInt(1, 100000)).padStart(5, "0")}`;
                        try {
                            wasCreated = await this.prisma.$transaction(async (tx) => {
                                const duplicate = await tx.invoice.findFirst({
                                    where: { billingPeriodId: candidate.billingPeriod.id },
                                    select: { id: true },
                                });
                                if (duplicate) return false;
                                await tx.invoice.create({
                                    data: {
                                        invoiceNumber,
                                        customerId: candidate.customerId,
                                        contractId: candidate.contractId,
                                        billingPeriodId: candidate.billingPeriod.id,
                                        providerId: candidate.providerId,
                                        total,
                                        status: "UNPAID",
                                        purpose: "SERVICE",
                                        revision: 1,
                                        createdAt: now,
                                        updatedAt: now,
                                        items: { create: items.map((item) => ({
                                            servicePriceId: item.servicePriceId,
                                            quantity: item.quantity,
                                            unit: item.unit,
                                            unitPrice: item.unitPrice,
                                            amount: item.amount,
                                            createdAt: now,
                                        })) },
                                    },
                                });
                                return true;
                            });
                            break;
                        } catch (error) {
                            const duplicate = await this.prisma.invoice.findFirst({
                                where: { billingPeriodId: candidate.billingPeriod.id },
                                select: { id: true },
                            });
                            if (duplicate) {
                                wasCreated = false;
                                break;
                            }
                            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && attempt < 4) {
                                continue;
                            }
                            throw error;
                        }
                    }
                    if (wasCreated) result.created++;
                    else result.skipped++;
                } catch (error: any) {
                    result.failed++;
                    firstErrorMessage ??= String(error?.message || error).slice(0, 4000);
                    this.logger.error(`Không thể tạo hóa đơn định kỳ cho hợp đồng ${candidate.contractId}: ${error?.message || error}`);
                }
            }
            const status = result.failed === 0
                ? RecurringInvoiceRunStatus.SUCCEEDED
                : result.created > 0 || result.skipped > 0
                    ? RecurringInvoiceRunStatus.PARTIAL_FAILURE
                    : RecurringInvoiceRunStatus.FAILED;
            await this.finishRunRecord(runRecord.id, {
                status,
                scanned: result.scanned,
                created: result.created,
                skipped: result.skipped,
                failed: result.failed,
                errorMessage: firstErrorMessage,
                finishedAt: new Date(),
            });
            this.logger.log(`Recurring invoice run: ${JSON.stringify(result)}`);
            return result;
        } catch (error: any) {
            this.logger.error(`Recurring invoice run failed: ${error?.message || error}`);
            await this.finishRunRecord(runRecord.id, {
                status: RecurringInvoiceRunStatus.FAILED,
                scanned: result.scanned,
                created: result.created,
                skipped: result.skipped,
                failed: Math.max(1, result.failed),
                errorMessage: String(error?.message || error).slice(0, 4000),
                finishedAt: new Date(),
            });
            throw error;
        } finally {
            this.isRunning = false;
            await releaseRedisLock(this.redisService, lockKey, lockToken);
        }
    }

    private async finishRunRecord(
        id: string,
        data: Prisma.RecurringInvoiceRunUpdateInput,
    ) {
        try {
            await this.prisma.recurringInvoiceRun.update({ where: { id }, data });
        } catch (error: any) {
            this.logger.error(`Không thể lưu kết quả giám sát cron ${id}: ${error?.message || error}`);
        }
    }
}
