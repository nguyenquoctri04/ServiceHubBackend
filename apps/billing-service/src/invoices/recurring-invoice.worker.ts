import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { ClientProxy } from "@nestjs/microservices";
import { randomInt, randomUUID } from "crypto";
import { Prisma, RecurringInvoiceRunStatus, RecurringInvoiceRunTrigger } from "@prisma/client-billing";
import { CommandPatterns, DEFAULT_TENANT_SCOPE, OutboxService, RedisService, SecureRpcService, deriveCommandIdempotencyKey, releaseRedisLock, tryAcquireRedisLock } from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { NotificationPatterns } from "@app/common/constants/notification.patterns";
import { PrismaService } from "../prisma/prisma.service";
import { BillingProjectionProducerService } from "../projections/billing-projection-producer.service";
import { finalizeVndInvoiceLines, roundVndAmount } from "./vnd-rounding.util";

// Mặc định dùng chỉ số công tơ thật; chỉ bật synthetic usage khi gán env TEST.
const isTest = process.env.RECURRING_INVOICE_SYNTHETIC_METER_TEST === "true";
const TEST_METERED_USAGE_QUANTITY = 1;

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
    private readonly localMissingReminderKeys = new Set<string>();

    constructor(
        private readonly prisma: PrismaService,
        @Inject("CONTRACT_SERVICE") private readonly contractClient: ClientProxy,
        @Inject("CATALOG_SERVICE") private readonly catalogClient: ClientProxy,
        @Inject("NOTIFICATION_SERVICE") private readonly notificationClient: ClientProxy,
        private readonly secureRpc: SecureRpcService,
        @Optional() private readonly redisService?: RedisService,
        @Optional() private readonly syncProducer?: BillingProjectionProducerService,
        @Optional() private readonly outboxService?: OutboxService,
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
    @Cron("0 14 3 * * *", { name: "recurring-invoice-issuance", timeZone: "Asia/Ho_Chi_Minh" })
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
        const missingReadingSummaries: string[] = [];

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
                    const periodId = candidate.billingPeriod?.id;
                    if (!periodId) {
                        result.skipped++;
                        continue;
                    }
                    const existingInvoices = await this.prisma.invoice.findMany({
                        where: { billingPeriodId: periodId, status: { not: "CANCELLED" } },
                        select: { items: { select: { servicePriceId: true } } },
                    });
                    const alreadyBilledServiceIds = new Set(
                        existingInvoices.flatMap((invoice) => invoice.items
                            .map((item) => item.servicePriceId)
                            .filter((id): id is string => Boolean(id))),
                    );

                    // The initial prepayment can already cover the first period. Exclude
                    // those paid service lines from the first recurring invoice to avoid
                    // charging the same period twice.
                    const candidateServices = candidate.services ?? [];
                    const paidInitialServiceIds = new Set<string>();
                    if (candidate.isInitialPeriod && candidateServices.length > 0) {
                        const paidInitialInvoices = await this.prisma.invoice.findMany({
                            where: {
                                contractId: candidate.contractId,
                                status: "PAID",
                                purpose: { in: ["SERVICE", "CONTRACT_PREPAYMENT"] },
                                OR: [
                                    { billingPeriodId: null },
                                    { billingPeriodId: candidate.billingPeriod.id },
                                ],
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

                    // Room rental: the main service is billed for this period, while
                    // attached services use the preceding period. Other contracts bill
                    // all recurring services for the current period.
                    const usagePeriod = candidate.roomId
                        ? candidate.previousBillingPeriod
                        : candidate.billingPeriod;
                    const usagePeriodId = usagePeriod?.id ?? null;
                    const usageByServiceId = new Map<string, any[]>();
                    const missingMeteredServiceIds = new Set<string>();
                    const missingMeteredServices: Array<{ servicePriceId: string; serviceName: string }> = [];
                    if (isTest) {
                        for (const service of candidateServices) {
                            const detail = detailById.get(service.servicePriceId);
                            const billingRule = detail?.service?.billingRule;
                            const isUsageBilledInThisInvoice = !candidate.roomId || service.isPrimary !== true;
                            if (!isUsageBilledInThisInvoice || !detail || !(billingRule?.calculationMethod === "METERED" || billingRule?.usageSource === true)) continue;

                            this.logger.warn(
                                `[TEST ONLY] Using ${TEST_METERED_USAGE_QUANTITY} synthetic usage units for contract ${candidate.contractId}, service ${detail.service.name || service.servicePriceId}.`,
                            );
                            usageByServiceId.set(detail.service.id, [{
                                startReading: { value: 0 },
                                endReading: { value: TEST_METERED_USAGE_QUANTITY },
                            }]);
                        }
                    }
                    // Giữ nguyên luồng cũ: khi isTest=false, lấy usage từ chỉ số thực tế.
                    if (!isTest && usagePeriodId && usagePeriod?.periodStart && usagePeriod?.periodEnd) {
                        for (const service of candidateServices) {
                            const detail = detailById.get(service.servicePriceId);
                            const billingRule = detail?.service?.billingRule;
                            const isUsageBilledInThisInvoice = !candidate.roomId || service.isPrimary !== true;
                            if (!isUsageBilledInThisInvoice || !detail || !(billingRule?.calculationMethod === "METERED" || billingRule?.usageSource === true)) continue;
                            const usage = await this.getOrCreatePeriodUsage(
                                candidate,
                                detail.service.id,
                                usagePeriodId,
                                new Date(usagePeriod.periodStart),
                                new Date(usagePeriod.periodEnd),
                            );
                            usageByServiceId.set(detail.service.id, usage.rows);
                            if (usage.missing) {
                                missingMeteredServiceIds.add(service.servicePriceId);
                                missingMeteredServices.push({ servicePriceId: service.servicePriceId, serviceName: detail.service.name || service.servicePriceId });
                            } else {
                                await this.clearMissingReadingReminder(candidate, usagePeriodId, service.servicePriceId);
                            }
                        }
                    }

                    // Give providers a brief window to submit readings. Once it
                    // expires, issue known charges and let the service line be
                    // added later as a supplemental invoice when its usage arrives.
                    const graceDays = Math.max(0, Number(process.env.METER_READING_GRACE_DAYS ?? 3) || 0);
                    const graceEndsAt = new Date(candidate.billingPeriod.periodStart);
                    graceEndsAt.setUTCDate(graceEndsAt.getUTCDate() + graceDays + 1);
                    if (missingMeteredServiceIds.size > 0) {
                        const summary = `${candidate.contractNumber || candidate.contractId} / ${usagePeriodId || "chưa có kỳ usage"}: ${missingMeteredServices.map((service) => service.serviceName).join(", ")}`;
                        missingReadingSummaries.push(summary);
                        await this.notifyMissingReadings(candidate, usagePeriod, usagePeriodId, missingMeteredServices);
                    }
                    if (candidate.roomId && missingMeteredServiceIds.size > 0 && new Date() < graceEndsAt) {
                        result.skipped++;
                        continue;
                    }
                    const items: Array<{ servicePriceId: string; quantity: number; unit: string; unitPrice: number; amount: number }> = [];
                    for (const service of candidate.services ?? []) {
                        if (paidInitialServiceIds.has(service.servicePriceId)) continue;
                        if (alreadyBilledServiceIds.has(service.servicePriceId)) continue;
                        const detail = detailById.get(service.servicePriceId);
                        if (!detail || detail.service?.billingRule?.billingFrequency !== "RECURRING") continue;
                        const isPrimary = service.isPrimary === true;
                        const method = detail.service.billingRule.calculationMethod;
                        const isMetered = method === "METERED" || detail.service.billingRule.usageSource === true;
                        if (candidate.roomId && !isPrimary && !usagePeriodId) continue;
                        const usageRows = usageByServiceId.get(detail.service.id) ?? [];
                        const quantity = isMetered
                            ? usageRows
                                .reduce((sum, usage) => sum + Math.max(0, Number(usage.endReading.value) - Number(usage.startReading.value)), 0)
                            : method === "FIXED" ? 1 : Math.max(0, Number(service.quantity) || 1);
                        const unitPrice = Number(detail.price);
                        if (!Number.isFinite(unitPrice) || unitPrice < 0) continue;
                    // A service with no recorded consumption contributes no metered line.
                        if (isMetered && quantity <= 0) continue;
                        const tiers = Array.isArray(detail.tiers) ? detail.tiers : [];
                        const exactAmount = roundVndAmount(
                            isMetered
                                ? calculateTieredAmount(quantity, tiers, unitPrice)
                                : quantity * unitPrice,
                        );
                        if (!Number.isFinite(exactAmount) || exactAmount <= 0) continue;
                        items.push({
                            servicePriceId: service.servicePriceId,
                            quantity,
                            unit: detail.unit || "Lần",
                            unitPrice:
                                isMetered && tiers.length > 0 && quantity > 0
                                    ? roundVndAmount(exactAmount / quantity)
                                    : roundVndAmount(unitPrice),
                            amount: exactAmount,
                        });
                    }
                    if (items.length === 0) {
                        result.skipped++;
                        continue;
                    }
                    const periodStart = new Date(candidate.billingPeriod.periodStart);
                    const now = new Date();

                    const month = `${periodStart.getFullYear()}${String(periodStart.getMonth() + 1).padStart(2, "0")}`;
                    let wasCreated = false;
                    for (let attempt = 0; attempt < 5; attempt += 1) {
                        const invoiceNumber = `HDDV-${month}-${String(randomInt(1, 100000)).padStart(5, "0")}`;
                        try {
                            wasCreated = await this.prisma.$transaction(async (tx) => {
                                const duplicateLines = await tx.invoiceItem.findMany({
                                    where: {
                                        servicePriceId: { in: items.map((item) => item.servicePriceId) },
                                        invoice: { is: { billingPeriodId: candidate.billingPeriod.id, status: { not: "CANCELLED" } } },
                                    },
                                    select: { servicePriceId: true },
                                });
                                const duplicateIds = new Set(duplicateLines.map((item) => item.servicePriceId).filter(Boolean));
                                const freshItems = items.filter((item) => !duplicateIds.has(item.servicePriceId));
                                if (freshItems.length === 0) return false;
                                const { lines: finalizedLines, total: freshTotal } = finalizeVndInvoiceLines(freshItems);
                                if (!Number.isSafeInteger(freshTotal) || freshTotal <= 0) return false;
                                const created = await tx.invoice.create({
                                    data: {
                                        invoiceNumber,
                                        customerId: candidate.customerId,
                                        contractId: candidate.contractId,
                                        billingPeriodId: candidate.billingPeriod.id,
                                        providerId: candidate.providerId,
                                        total: freshTotal,
                                        status: "UNPAID",
                                        purpose: "SERVICE",
                                        revision: 1,
                                        createdAt: now,
                                        updatedAt: now,
                                        items: { create: finalizedLines.map((item) => ({
                                            servicePriceId: item.servicePriceId,
                                            quantity: item.quantity,
                                            unit: item.unit,
                                            unitPrice: item.unitPrice,
                                            amount: item.amount,
                                            createdAt: now,
                                        })) },
                                    },
                                });
                                await this.syncProducer?.enqueueInvoiceSummarySynced(tx, created);
                                return true;
                            });
                            break;
                        } catch (error) {
                            const duplicate = await this.prisma.invoice.findFirst({
                                where: {
                                    billingPeriodId: candidate.billingPeriod.id,
                                    status: { not: "CANCELLED" },
                                    items: { some: { servicePriceId: { in: items.map((item) => item.servicePriceId) } } },
                                },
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
            const missingReadingError = missingReadingSummaries.length > 0
                ? `Thiếu chỉ số chờ Provider bổ sung: ${missingReadingSummaries.join(" | ")}`
                : null;
            await this.finishRunRecord(runRecord.id, {
                status,
                scanned: result.scanned,
                created: result.created,
                skipped: result.skipped,
                failed: result.failed,
                errorMessage: firstErrorMessage ?? missingReadingError,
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

    private async notifyMissingReadings(
        candidate: any,
        usagePeriod: any,
        usagePeriodId: string | null,
        missingServices: Array<{ servicePriceId: string; serviceName: string }>,
    ) {
        if (!candidate.providerId || !usagePeriodId || !usagePeriod?.periodStart || !usagePeriod?.periodEnd) return;
        for (const service of missingServices) {
            const key = `sh:billing:missing-reading:${candidate.contractId}:${usagePeriodId}:${service.servicePriceId}`;
            let shouldSend = !this.localMissingReminderKeys.has(key);
            const redis = this.redisService?.getClient();
            if (redis?.status === "ready") {
                try {
                    shouldSend = (await redis.set(key, "1", "EX", 60 * 60 * 24 * 30, "NX")) === "OK";
                    if (shouldSend) this.localMissingReminderKeys.add(key);
                } catch {
                    // Fall back to process-local deduplication if Redis is temporarily unavailable.
                }
            }
            if (!shouldSend) continue;
            const notifPayload = {
                userId: candidate.providerId,
                title: "Cần bổ sung chỉ số dịch vụ",
                content: `Hợp đồng ${candidate.contractNumber || candidate.contractId}, kỳ ${new Date(usagePeriod.periodStart).toLocaleDateString("vi-VN")} – ${new Date(usagePeriod.periodEnd).toLocaleDateString("vi-VN")}: chưa có đủ chỉ số cho ${service.serviceName}. Vui lòng bổ sung để hệ thống tính hóa đơn chính xác.`,
                type: "WARNING",
            };
            try {
                if (this.outboxService && (this.prisma as any)?.outboxMessage?.create) {
                    const enqueueInTx = async (tx: any) => {
                        await this.outboxService!.enqueueCommand(tx, {
                            commandId: randomUUID(),
                            commandType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
                            targetService: "notification-service",
                            idempotencyKey: deriveCommandIdempotencyKey({
                                operationScope: "BILLING_MISSING_READING_REMINDER_V1",
                                commandType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
                                actorId: candidate.providerId,
                                tenantScope: DEFAULT_TENANT_SCOPE,
                                rawKey: key,
                            }),
                            correlationId: randomUUID(),
                            aggregateType: "UsagePeriod",
                            aggregateId: usagePeriodId,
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
            } catch (error: any) {
                this.localMissingReminderKeys.delete(key);
                if (redis?.status === "ready") await redis.del(key).catch(() => undefined);
                this.logger.warn(`Không thể nhắc Provider nhập chỉ số ${service.serviceName}: ${error?.message || error}`);
            }
        }
    }

    private async clearMissingReadingReminder(candidate: any, periodId: string, servicePriceId: string) {
        const key = `sh:billing:missing-reading:${candidate.contractId}:${periodId}:${servicePriceId}`;
        this.localMissingReminderKeys.delete(key);
        try {
            if (this.redisService?.getClient().status === "ready") await this.redisService.getClient().del(key);
        } catch {
            // Reminder expiration is bounded by its TTL when Redis cannot clear it.
        }
    }

    /**
     * Build period-scoped usage snapshots from raw readings when no valid
     * ServiceUsage exists. The start reading is the latest valid reading before
     * the period; the end reading must have been recorded inside that period.
     */
    private async getOrCreatePeriodUsage(
        candidate: any,
        serviceId: string,
        periodId: string,
        periodStart: Date,
        periodEnd: Date,
    ) {
        const existing = await this.prisma.serviceUsage.findMany({
            where: { billingPeriodId: periodId },
            include: {
                startReading: { include: { meter: true } },
                endReading: { include: { meter: true } },
            },
        });
        const validExisting = existing.filter((usage) =>
            usage.startReading.status === "VALID" &&
            usage.endReading.status === "VALID" &&
            usage.startReading.meter.serviceId === serviceId &&
            usage.endReading.meter.serviceId === serviceId &&
            usage.startReading.meterId === usage.endReading.meterId &&
            (!candidate.contractId || usage.startReading.contractId === candidate.contractId) &&
            (!candidate.contractId || usage.endReading.contractId === candidate.contractId) &&
            (!candidate.roomId || usage.startReading.roomId === candidate.roomId) &&
            (!candidate.roomId || usage.endReading.roomId === candidate.roomId) &&
            Number(usage.endReading.value) >= Number(usage.startReading.value),
        );
        if (validExisting.length > 0) return { rows: validExisting, missing: false };

        const candidateMeters = await this.prisma.meter.findMany({
            where: {
                providerId: candidate.providerId,
                serviceId,
                status: "ACTIVE",
                ...(candidate.roomId ? { OR: [{ roomId: candidate.roomId }, { roomId: null }] } : {}),
            },
            select: { id: true, roomId: true },
        });
        const roomSpecificMeters = candidate.roomId
            ? candidateMeters.filter((m) => m.roomId === candidate.roomId)
            : [];
        const meters = roomSpecificMeters.length > 0 ? roomSpecificMeters : candidateMeters;
        const rows: any[] = [];
        let foundMeter = false;
        for (const meter of meters) {
            const readingScope = {
                meterId: meter.id,
                status: "VALID" as const,
                ...(candidate.contractId ? { contractId: candidate.contractId } : {}),
                ...(candidate.roomId ? { roomId: candidate.roomId } : {}),
            };
            const endReading = await this.prisma.meterReading.findFirst({
                where: {
                    ...readingScope,
                    // BillingPeriod.periodEnd is the next cycle boundary and is
                    // exclusive, matching the contract service's date windows.
                    createdAt: { gte: periodStart, lt: periodEnd },
                },
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                include: { meter: true },
            });
            if (!endReading) continue;
            foundMeter = true;
            const startReading = await this.prisma.meterReading.findFirst({
                where: { ...readingScope, createdAt: { lt: periodStart } },
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                include: { meter: true },
            });
            if (!startReading || Number(endReading.value) < Number(startReading.value)) {
                continue;
            }

            const usage = await this.prisma.serviceUsage.create({
                data: {
                    billingPeriodId: periodId,
                    startReadingId: startReading.id,
                    endReadingId: endReading.id,
                    createdAt: new Date(),
                },
                include: {
                    startReading: { include: { meter: true } },
                    endReading: { include: { meter: true } },
                },
            });
            rows.push(usage);
        }

        return { rows, missing: !foundMeter || rows.length === 0 };
    }
}
