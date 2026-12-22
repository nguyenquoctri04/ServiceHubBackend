import { Prisma } from "@prisma/client-contract";
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Inject,
    Injectable,
    Logger,
    NotFoundException,
    Optional,
    ServiceUnavailableException,
} from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { CreateServiceBookingCommand } from "@app/common/dto/customer/contract";
import { createHash, randomUUID } from "crypto";
import { ClientProxy, RpcException } from "@nestjs/microservices";
import { SecureRpcService, OutboxService, ContractEventPatterns, CommandPatterns, DomainIdempotencyService, canonicalJson } from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ContractRealtimeService } from "./contract-realtime.service";
import { CONTRACT_PROJECTION_NAMES, ContractProjectionService } from "../projections/contract-projection.service";
import { ContractProjectionProducerService } from "../projections/contract-projection-producer.service";
import { SagaOrchestratorService } from "../sagas/saga-orchestrator.service";

function addBillingInterval(start: Date, amount: number, unit: string): Date {
    const result = new Date(start);
    if (unit === "DAY") result.setUTCDate(result.getUTCDate() + amount);
    else if (unit === "WEEK") result.setUTCDate(result.getUTCDate() + amount * 7);
    else if (unit === "YEAR") result.setUTCFullYear(result.getUTCFullYear() + amount);
    else {
        const day = result.getUTCDate();
        result.setUTCDate(1);
        result.setUTCMonth(result.getUTCMonth() + amount);
        const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
        result.setUTCDate(Math.min(day, lastDay));
    }
    return result;
}

function vietnamDateKey(value: Date): string {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Ho_Chi_Minh",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(value);
    const dateParts = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
}

function currentBillingWindow(start: Date, now: Date, interval: number, unit: string) {
    const safeInterval = Math.max(1, Math.min(3650, Math.floor(interval || 1)));
    let periodStart = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
    let periodEnd = addBillingInterval(periodStart, safeInterval, unit);
    let guard = 0;
    // Billing periods are calendar dates in Vietnam. Compare date keys in the
    // same timezone instead of UTC instants, so a period starting today is due
    // from 00:00 Asia/Ho_Chi_Minh rather than 07:00 local time.
    while (vietnamDateKey(periodEnd) <= vietnamDateKey(now) && guard++ < 5000) {
        periodStart = periodEnd;
        periodEnd = addBillingInterval(periodStart, safeInterval, unit);
    }
    // periodEnd is the exclusive boundary (the next cycle's start date).
    return { periodStart, periodEnd };
}

@Injectable()
export class CustomerContractsService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(CustomerContractsService.name);
    private paymentExpiryTimer?: NodeJS.Timeout;
    private isProcessingPrepaymentDeadlines = false;

    constructor(
        private readonly prisma: PrismaService,
        @Inject("CATALOG_SERVICE")
        private readonly catalogClient: ClientProxy,

        @Inject("IDENTITY_SERVICE")
        private readonly identityClient: ClientProxy,

        @Inject("SIGNATURE_SERVICE")
        private readonly signatureClient: ClientProxy,

        @Inject("BILLING_SERVICE")
        private readonly billingClient: ClientProxy,

        private readonly secureRpc: SecureRpcService,
        private readonly contractRealtime: ContractRealtimeService,
        private readonly idempotency: DomainIdempotencyService,
        private readonly outboxService: OutboxService,
        @Optional() private readonly projectionService?: ContractProjectionService,
        @Optional() private readonly syncProducer?: ContractProjectionProducerService,
        @Optional() private readonly sagaOrchestrator?: SagaOrchestratorService,
    ) { }

    private runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
        return this.syncProducer ? this.syncProducer.runInTx(fn) : fn(this.prisma);
    }

    private async resolveServicePriceDetails(servicePriceIds: string[]): Promise<any[]> {
        const uniqueIds = [...new Set(servicePriceIds.filter(Boolean))];
        if (uniqueIds.length === 0) return [];

        const byId = new Map<string, any>();
        if (
            this.projectionService &&
            (await this.projectionService.isProjectionReady(CONTRACT_PROJECTION_NAMES.CATALOG_PRICE))
        ) {
            const projRes = await this.projectionService.getCatalogPricesFromProjection(uniqueIds);
            for (const row of projRes.data || []) {
                byId.set(row.id, {
                    id: row.id,
                    servicePriceId: row.id,
                    price: Number(row.price),
                    unit: row.unit,
                    effectiveFrom: row.effectiveFrom,
                    effectiveTo: row.effectiveTo,
                    tiers: row.tiersJson ?? [],
                    service: {
                        id: row.serviceId,
                        providerId: row.providerId,
                        name: row.serviceName,
                        serviceType: row.serviceType,
                        status: row.serviceStatus,
                        billingRule: row.billingRuleJson ?? null,
                        requirements: Array.isArray(row.requirementsJson) ? row.requirementsJson : [],
                        roomTypeId: row.roomTypeId,
                        contractTemplateId: row.contractTemplateId,
                        requiresPrepayment: row.requiresPrepayment,
                        requiresContract: row.requiresContract,
                        category: row.categoryName ? { name: row.categoryName } : { name: "" },
                        address: "",
                        images: row.thumbnailUrl ? [{ imageUrl: row.thumbnailUrl, displayOrder: 0 }] : [],
                        thumbnailUrl: row.thumbnailUrl,
                    },
                });
            }
        }

        const hydrateIds = uniqueIds.filter((id) => {
            const existing = byId.get(id);
            return (
                !existing ||
                !Array.isArray(existing.service?.images) ||
                existing.service.images.length === 0 ||
                !existing.service?.category?.name ||
                !existing.service?.address
            );
        });
        if (hydrateIds.length > 0) {
            const missingIds = uniqueIds.filter((id) => !byId.has(id));
            const rpcDetails = await this.secureRpc
                .send<any[]>(
                    this.catalogClient,
                    { cmd: CustomerPatterns.GET_SERVICE_PRICE_DETAILS },
                    { servicePriceIds: hydrateIds },
                )
                .catch((err) => {
                    if (missingIds.length === hydrateIds.length && byId.size === 0) {
                        throw err;
                    }
                    return [];
                });
            for (const detail of rpcDetails || []) {
                const key = detail?.servicePriceId || detail?.id;
                if (key) byId.set(key, detail);
            }
        }
        return uniqueIds.map((id) => byId.get(id)).filter(Boolean);
    }

    private async resolveProvidersFull(providerIds: string[]): Promise<any[]> {
        const uniqueIds = [...new Set(providerIds.filter(Boolean))];
        if (uniqueIds.length === 0) return [];

        const byId = new Map<string, any>();
        if (
            this.projectionService &&
            (await this.projectionService.isProjectionReady(CONTRACT_PROJECTION_NAMES.PROVIDER))
        ) {
            const projRows = await this.projectionService.getProvidersByIdsFromProjection(uniqueIds);
            for (const row of projRows) {
                byId.set(row.id, {
                    id: row.id,
                    identityId: row.identityId,
                    providerName: row.providerName,
                    status: row.status,
                    businessType: row.businessType,
                    providerType: row.providerType,
                    companyName: row.companyName,
                    taxCode: row.taxCode,
                    address: row.address,
                    phone: row.phone,
                    representativeName: row.representativeName,
                    logoUrl: row.logoUrl,
                });
            }
        }

        const missingIds = uniqueIds.filter((id) => !byId.has(id));
        if (missingIds.length > 0) {
            const rpcProviders = await this.secureRpc.send<any[]>(
                this.identityClient,
                { cmd: CustomerPatterns.GET_PROVIDERS_FULL },
                { providerIds: missingIds },
            );
            for (const p of rpcProviders || []) {
                if (p?.id) byId.set(p.id, p);
            }
        }
        return uniqueIds.map((id) => byId.get(id)).filter(Boolean);
    }

    private toSafeIsoString(value: unknown, fallback?: unknown): string {
        for (const candidate of [value, fallback]) {
            if (candidate === undefined || candidate === null || candidate === "") {
                continue;
            }
            const parsed =
                candidate instanceof Date
                    ? candidate
                    : new Date(candidate as string | number);
            if (!Number.isNaN(parsed.getTime())) {
                return parsed.toISOString();
            }
        }
        return new Date(0).toISOString();
    }

    private async resolveContractFileSignatures(contractFileIds: string[]): Promise<any[]> {
        const uniqueIds = [...new Set(contractFileIds.filter(Boolean))];
        if (uniqueIds.length === 0) return [];

        const byId = new Map<string, any>();
        if (
            this.projectionService &&
            (await this.projectionService.isProjectionReady(CONTRACT_PROJECTION_NAMES.FILE_SIGNATURE))
        ) {
            const projRows = await this.projectionService.getSignaturesByContractFileIdsFromProjection(uniqueIds);
            for (const row of projRows) {
                if (row?.id) byId.set(row.id, row);
            }
        }

        const coveredFileIds = new Set([...byId.values()].map((row) => row.contractFileId));
        const missingFileIds = uniqueIds.filter((id) => !coveredFileIds.has(id));
        if (missingFileIds.length > 0) {
            const rpcRows = await this.secureRpc
                .send<any[]>(
                    this.signatureClient,
                    { cmd: CustomerPatterns.GET_SIGNATURES_BY_CONTRACT_FILE_IDS },
                    { contractFileIds: missingFileIds },
                )
                .catch((err) => {
                    if (byId.size > 0) return [];
                    throw err;
                });
            for (const row of rpcRows || []) {
                if (row?.id) byId.set(row.id, row);
            }
        }

        return [...byId.values()];
    }

    onModuleInit() {
        this.paymentExpiryTimer = setInterval(() => {
            if (this.isProcessingPrepaymentDeadlines) return;
            this.isProcessingPrepaymentDeadlines = true;
            void this.processPrepaymentDeadlines()
                .catch((error) => {
                    this.logger.error(
                        "Unable to process prepayment contracts",
                        error?.stack ?? String(error),
                    );
                })
                .finally(() => {
                    this.isProcessingPrepaymentDeadlines = false;
                });
        }, 60_000);
        this.paymentExpiryTimer.unref();
    }

    onModuleDestroy() {
        if (this.paymentExpiryTimer) clearInterval(this.paymentExpiryTimer);
    }

    async getPopularServices(servicePriceIds: string[], limit: number) {
        if (servicePriceIds.length === 0) {
            return [];
        }

        const contractServices = await this.prisma.contractService.findMany({
            where: {
                servicePriceId: {
                    in: servicePriceIds,
                },
                contract: {
                    status: {
                        in: ["ACTIVE", "EXPIRED"],
                    },
                },
            },
            select: {
                servicePriceId: true,
            },
        });

        const countMap = new Map<string, number>();

        for (const item of contractServices) {
            countMap.set(
                item.servicePriceId,
                (countMap.get(item.servicePriceId) ?? 0) + 1,
            );
        }

        return Array.from(countMap.entries())
            .map(([servicePriceId, count]) => ({
                servicePriceId,
                count,
            }))
            .sort((a, b) => b.count - a.count)
            .slice(0, limit);
    }

    /**
     * Billing Service gọi RPC này để lấy kỳ định kỳ đến hạn. Contract Service
     * là service duy nhất đọc/ghi BillingPeriod; không chia sẻ truy vấn DB.
     */
    async getDueRecurringBillingPeriods(now = new Date()) {
        const contracts = await this.prisma.contract.findMany({
            where: {
                status: { in: ["ACTIVE", "EXPIRED"] },
                isExecutionPaused: false,
                startDate: { lte: now },
            },
            orderBy: { id: "asc" },
            take: 2000,
            include: { services: true },
        });
        const servicePriceIds = [...new Set(contracts.flatMap((contract) =>
            contract.services.map((service) => service.servicePriceId),
        ))];
        if (servicePriceIds.length === 0) return [];

        const priceDetails = await this.resolveServicePriceDetails(servicePriceIds);
        const priceMap = new Map((priceDetails ?? []).map((price) => [price.servicePriceId, price]));
        const candidates: Array<Record<string, any>> = [];

        for (const contract of contracts) {
            const contractPriceDetails = contract.services.flatMap((service) => {
                const price = priceMap.get(service.servicePriceId);
                return price ? [price] : [];
            });
            const attachedServiceIds = new Set(
                contractPriceDetails.flatMap((price: any) =>
                    (price.service?.requirements ?? []).map((requirement: any) => requirement.additionalServiceId),
                ),
            );
            const services = contract.services.map((service) => ({
                servicePriceId: service.servicePriceId,
                quantity: service.quantity ? Number(service.quantity) : 1,
                detail: priceMap.get(service.servicePriceId),
            }));
            const recurring = services.filter((service) => service.detail?.service?.billingRule?.billingFrequency === "RECURRING");
            if (recurring.length === 0) continue;

            const primary = recurring.find((service) => !attachedServiceIds.has(service.detail?.service?.id)) ?? recurring[0];
            const cadence = primary.detail.service.billingRule;

            // Hợp đồng hết hạn vẫn cần được xuất hóa đơn cho kỳ cuối cùng.
            // Contract endDate is an exclusive boundary. Anchor an ended contract
            // to its final active date so an exact cycle boundary doesn't create a
            // zero-length/one-day extra period.
            const finalActiveDate = contract.endDate
                ? new Date(contract.endDate.getTime() - 86400000)
                : null;
            const billingAnchor = finalActiveDate && finalActiveDate < now
                ? finalActiveDate
                : now;
            const currentWindow = currentBillingWindow(
                contract.startDate,
                billingAnchor,
                Number(cadence.billingIntervalValue),
                cadence.billingIntervalUnit,
            );
            const interval = Math.max(1, Number(cadence.billingIntervalValue) || 1);
            // Materialize the current and next 11 periods in Contract DB so metered readings
            // can be assigned to the period before Billing issues its invoice.
            for (let offset = 0; offset < 12; offset++) {
                const periodStart = addBillingInterval(currentWindow.periodStart, interval * offset, cadence.billingIntervalUnit);
                const nextStart = addBillingInterval(periodStart, interval, cadence.billingIntervalUnit);
                if (contract.endDate && periodStart >= contract.endDate) break;
                const periodEnd = contract.endDate && contract.endDate < nextStart
                    ? contract.endDate
                    : nextStart;
                const existingPeriod = await this.prisma.billingPeriod.findFirst({
                    where: {
                        contractId: contract.id,
                        periodStart: { lt: periodEnd },
                        periodEnd: { gt: periodStart },
                    },
                    select: { id: true, periodStart: true, periodEnd: true },
                    orderBy: { periodStart: "asc" },
                });
                if (existingPeriod) {
                    // Upgrade previously stored inclusive-end periods to the
                    // exclusive boundary used by the current billing calendar.
                    if (existingPeriod.periodStart.getTime() === periodStart.getTime() &&
                        existingPeriod.periodEnd.getTime() !== periodEnd.getTime()) {
                        await this.runInTx(async (tx) => {
                            const updatedPeriod = await tx.billingPeriod.update({
                                where: { id: existingPeriod.id },
                                data: { periodEnd, revision: { increment: 1 }, updatedAt: now },
                            });
                            if (this.syncProducer && updatedPeriod) {
                                await this.syncProducer.enqueueBillingPeriodSynced(tx, updatedPeriod, contract);
                            }
                        });
                    }
                } else {
                    await this.runInTx(async (tx) => {
                        const createdPeriod = await tx.billingPeriod.create({
                            data: { contractId: contract.id, periodStart, periodEnd, createdAt: now, updatedAt: now },
                        });
                        if (this.syncProducer && createdPeriod) {
                            await this.syncProducer.enqueueBillingPeriodSynced(tx, createdPeriod, contract);
                        }
                    });
                }
            }

            // The main service's cadence anchors the shared contract billing periods.
            // Billing uses these periods to combine current principal charges with
            // prior-period room add-ons, or current-period charges for other contracts.
            const duePeriods = await this.prisma.billingPeriod.findMany({
                where: {
                    contractId: contract.id,
                    periodStart: {
                        lte: contract.endDate && contract.endDate < currentWindow.periodStart
                            ? contract.endDate
                            : currentWindow.periodStart,
                    },
                },
                orderBy: { periodStart: "asc" },
                select: { id: true, periodStart: true, periodEnd: true },
            });
            const allPeriods = await this.prisma.billingPeriod.findMany({
                where: {
                    contractId: contract.id,
                    periodStart: { lte: currentWindow.periodStart },
                },
                orderBy: { periodStart: "asc" },
                select: { id: true, periodStart: true, periodEnd: true },
            });
            for (const period of duePeriods) {
                const previousPeriod = allPeriods
                    .filter((item) => item.periodEnd <= period.periodStart)
                    .at(-1);
                candidates.push({
                    contractId: contract.id,
                    contractNumber: contract.contractNumber,
                    providerId: contract.providerId,
                    customerId: contract.customerId,
                    billingPeriod: period,
                    previousBillingPeriod: previousPeriod ?? null,
                    roomId: contract.roomId,
                    isInitialPeriod: period.periodStart.toISOString().slice(0, 10) === contract.startDate.toISOString().slice(0, 10),
                    services: recurring.map(({ detail, ...service }) => ({
                        ...service,
                        isPrimary: !attachedServiceIds.has(detail?.service?.id),
                    })),
                });
            }
        }
        return candidates;
    }

    /** Resolve and materialize the contract billing window represented by a provider's meter-reading date. */
    async getRecurringBillingPeriodForDate(contractId: string, readingDateInput: string) {
        const readingDate = new Date(readingDateInput);
        if (!contractId || Number.isNaN(readingDate.getTime())) {
            throw new RpcException(new BadRequestException("Ngày ghi chỉ số hoặc hợp đồng không hợp lệ."));
        }
        const date = new Date(Date.UTC(readingDate.getUTCFullYear(), readingDate.getUTCMonth(), readingDate.getUTCDate()));
        const contract = await this.prisma.contract.findUnique({
            where: { id: contractId },
            include: { services: true },
        });
        if (!contract || !["ACTIVE", "EXPIRED"].includes(contract.status)) {
            throw new RpcException(new NotFoundException("Không tìm thấy hợp đồng đang hoặc vừa kết thúc."));
        }
        const startDate = new Date(Date.UTC(contract.startDate.getUTCFullYear(), contract.startDate.getUTCMonth(), contract.startDate.getUTCDate()));
        const endDate = contract.endDate
            ? new Date(Date.UTC(contract.endDate.getUTCFullYear(), contract.endDate.getUTCMonth(), contract.endDate.getUTCDate()))
            : null;
        if (date < startDate || (endDate && date >= endDate)) {
            throw new RpcException(new BadRequestException("Ngày chỉ số nằm ngoài thời hạn hợp đồng."));
        }

        const servicePriceIds = [...new Set(contract.services.map((service) => service.servicePriceId))];
        const prices = servicePriceIds.length
            ? await this.resolveServicePriceDetails(servicePriceIds)
            : [];
        const attachedServiceIds = new Set(
            (prices ?? []).flatMap((price: any) =>
                (price.service?.requirements ?? []).map((requirement: any) => requirement.additionalServiceId),
            ),
        );
        const recurringPrices = (prices ?? []).filter((price: any) => price.service?.billingRule?.billingFrequency === "RECURRING");
        const primaryPrice = recurringPrices.find((price: any) => !attachedServiceIds.has(price.service?.id)) ?? recurringPrices[0];
        const recurringRules = primaryPrice ? [primaryPrice.service.billingRule] : [];
        if (recurringRules.length === 0) {
            throw new RpcException(new BadRequestException("Hợp đồng không có dịch vụ thanh toán định kỳ."));
        }
        const cadence = recurringRules[0];

        const interval = Math.max(1, Number(cadence.billingIntervalValue) || 1);
        const window = currentBillingWindow(contract.startDate, date, interval, cadence.billingIntervalUnit);
        const persistPeriod = async (periodStart: Date, periodEnd: Date) => {
            const existing = await this.prisma.billingPeriod.findFirst({
                where: { contractId, periodStart: { lt: periodEnd }, periodEnd: { gt: periodStart } },
                select: { id: true, periodStart: true, periodEnd: true },
                orderBy: { periodStart: "asc" },
            });
            if (existing) return existing;
            try {
                return await this.runInTx(async (tx) => {
                    const created = await tx.billingPeriod.create({
                        data: { contractId, periodStart, periodEnd, createdAt: new Date(), updatedAt: new Date() },
                        select: { id: true, periodStart: true, periodEnd: true },
                    });
                    await this.syncProducer?.enqueueBillingPeriodSynced(tx, created, contract);
                    return created;
                });
            } catch (error) {
                const raced = await this.prisma.billingPeriod.findFirst({
                    where: { contractId, periodStart: { lt: periodEnd }, periodEnd: { gt: periodStart } },
                    select: { id: true, periodStart: true, periodEnd: true },
                    orderBy: { periodStart: "asc" },
                });
                if (raced) return raced;
                throw error;
            }
        };
        const billingPeriod = await persistPeriod(window.periodStart, window.periodEnd);

        const previousStart = addBillingInterval(window.periodStart, -interval, cadence.billingIntervalUnit);
        const previousEnd = new Date(window.periodStart);
        const previousBillingPeriod = previousStart >= startDate
            ? await persistPeriod(previousStart, previousEnd)
            : null;

        return { billingPeriod, previousBillingPeriod };
    }

    /** Billing calls this RPC for a final settlement snapshot; it does not query Contract DB directly. */
    async getContractSettlementContext(contractId: string) {
        const contract = await this.prisma.contract.findUnique({
            where: { id: contractId },
            include: {
                services: true,
                billingPeriods: { orderBy: { periodStart: "desc" }, take: 1 },
            },
        });
        if (!contract || !["EXPIRED", "TERMINATED"].includes(contract.status)) {
            throw new RpcException(new NotFoundException("Không tìm thấy hợp đồng đã kết thúc để tất toán."));
        }

        const servicePriceIds = [...new Set(contract.services.map((service) => service.servicePriceId))];
        const prices = servicePriceIds.length
            ? await this.resolveServicePriceDetails(servicePriceIds)
            : [];
        const priceById = new Map((prices ?? []).map((price) => [price.servicePriceId, price]));
        const attachedServiceIds = new Set(
            (prices ?? []).flatMap((price: any) =>
                (price.service?.requirements ?? []).map((requirement: any) => requirement.additionalServiceId),
            ),
        );
        let finalBillingPeriod: { id: string; periodStart: Date; periodEnd: Date } | null =
            contract.billingPeriods[0] ?? null;
        const primaryRecurringPrice = (prices ?? []).find((price: any) =>
            price.service?.billingRule?.billingFrequency === "RECURRING" &&
            !attachedServiceIds.has(price.service?.id),
        );
        if (contract.endDate && primaryRecurringPrice) {
            const rule = primaryRecurringPrice.service.billingRule;
            const interval = Math.max(1, Number(rule.billingIntervalValue) || 1);
            const finalActiveDate = new Date(contract.endDate.getTime() - 86400000);
            const window = currentBillingWindow(contract.startDate, finalActiveDate, interval, rule.billingIntervalUnit);
            const nextStart = addBillingInterval(window.periodStart, interval, rule.billingIntervalUnit);
            const periodEnd = contract.endDate < nextStart ? contract.endDate : nextStart;
            finalBillingPeriod = await this.prisma.billingPeriod.findFirst({
                where: {
                    contractId: contract.id,
                    periodStart: { lt: periodEnd },
                    periodEnd: { gt: window.periodStart },
                },
                orderBy: { periodStart: "desc" },
                select: { id: true, periodStart: true, periodEnd: true },
            });
            if (!finalBillingPeriod) {
                finalBillingPeriod = await this.runInTx(async (tx) => {
                    const created = await tx.billingPeriod.create({
                        data: {
                            contractId: contract.id,
                            periodStart: window.periodStart,
                            periodEnd,
                            createdAt: new Date(),
                            updatedAt: new Date(),
                        },
                        select: { id: true, periodStart: true, periodEnd: true },
                    });
                    await this.syncProducer?.enqueueBillingPeriodSynced(tx, created, contract);
                    return created;
                });
            }
        }

        return {
            contractId: contract.id,
            contractNumber: contract.contractNumber,
            providerId: contract.providerId,
            customerId: contract.customerId,
            roomId: contract.roomId,
            startDate: contract.startDate,
            endDate: contract.endDate,
            services: contract.services.map((service) => ({
                servicePriceId: service.servicePriceId,
                quantity: Number(service.quantity ?? 1),
                isPrimary: !attachedServiceIds.has(priceById.get(service.servicePriceId)?.service?.id),
                price: priceById.get(service.servicePriceId) ?? null,
            })),
            finalBillingPeriod,
        };
    }

    async getContractStatusesByIds(contractIds: string[]) {
        const ids = [...new Set((contractIds ?? []).filter((id) => typeof id === "string" && id.length > 0))];
        if (ids.length === 0) return [];

        return this.prisma.contract.findMany({
            where: { id: { in: ids } },
            select: { id: true, status: true },
        });
    }

    async getMarketplaceRestrictions(params: {
        customerId: string;
        serviceIds: string[];
        providerIds: string[];
    }) {
        const { customerId, serviceIds, providerIds } = params;

        const now = new Date();

        const restrictions = await this.prisma.restriction.findMany({
            where: {
                isDeleted: false,
                startAt: {
                    lte: now,
                },
                OR: [
                    {
                        endAt: null,
                    },
                    {
                        endAt: {
                            gt: now,
                        },
                    },
                ],
                AND: [
                    {
                        OR: [
                            {
                                scopeType: "PLATFORM",
                                OR: [
                                    { customerId },
                                    { customerId: null, providerId: { in: providerIds } },
                                ],
                            },
                            {
                                scopeType: "PROVIDER",
                                providerId: { in: providerIds },
                                OR: [{ customerId: null }, { customerId }],
                            },
                            {
                                scopeType: "SERVICE",
                                serviceId: { in: serviceIds },
                                OR: [{ customerId: null }, { customerId }],
                            },
                        ],
                    },
                ],
            },
            select: {
                scopeType: true,
                providerId: true,
                customerId: true,
                serviceId: true,
            },
        });

        const blockedProviderIds = new Set<string>();
        const blockedServiceIds = new Set<string>();

        let platformBlocked = false;

        for (const restriction of restrictions) {
            switch (restriction.scopeType) {
                case "PLATFORM":
                    if (restriction.customerId === customerId) {
                        platformBlocked = true;
                    } else if (restriction.providerId) {
                        blockedProviderIds.add(restriction.providerId);
                    }
                    break;

                case "PROVIDER":
                    if (restriction.providerId) {
                        blockedProviderIds.add(restriction.providerId);
                    }
                    break;

                case "SERVICE":
                    if (restriction.serviceId) {
                        blockedServiceIds.add(restriction.serviceId);
                    }
                    break;
            }
        }

        return {
            platformBlocked,
            blockedProviderIds: [...blockedProviderIds],
            blockedServiceIds: [...blockedServiceIds],
        };
    }

    /**
     * Kiểm tra restriction còn hiệu lực ở cấp platform của customer, hoặc
     * cấp service/provider áp dụng toàn hệ thống hay riêng cho customer.
     */
    async checkServiceAccess(
        serviceId: string,
        providerId: string,
        customerId?: string,
    ): Promise<{ blocked: boolean }> {
        const now = new Date();

        const restriction = await this.prisma.restriction.findFirst({
            where: {
                isDeleted: false,
                startAt: { lte: now },
                OR: [{ endAt: null }, { endAt: { gt: now } }],
                AND: [
                    {
                        OR: [
                            ...(customerId
                                ? [
                                    {
                                        scopeType: "PLATFORM" as const,
                                        customerId,
                                    },
                                ]
                                : []),
                            {
                                scopeType: "PLATFORM",
                                providerId,
                                customerId: null,
                            },
                            {
                                scopeType: "PROVIDER",
                                providerId,
                                OR: [
                                    { customerId: null },
                                    ...(customerId ? [{ customerId }] : []),
                                ],
                            },
                            {
                                scopeType: "SERVICE",
                                serviceId,
                                OR: [
                                    { customerId: null },
                                    ...(customerId ? [{ customerId }] : []),
                                ],
                            },
                        ],
                    },
                ],
            },
            select: { id: true },
        });

        return { blocked: !!restriction };
    }

    /**
     * Provider có bị cấm với customer này không — dựa trên Restriction
     * đang còn hiệu lực (chưa xoá mềm, trong khoảng startAt..endAt).
     */
    async checkProviderAccess(
        providerId: string,
        customerId?: string,
    ): Promise<{ blocked: boolean }> {
        if (!customerId) return { blocked: false };

        const now = new Date();

        const restriction = await this.prisma.restriction.findFirst({
            where: {
                scopeType: "PROVIDER",
                providerId,
                customerId,
                isDeleted: false,
                startAt: { lte: now },
                OR: [{ endAt: null }, { endAt: { gt: now } }],
            },
            select: { id: true },
        });

        return { blocked: !!restriction };
    }

    /**
     * Gộp 2 việc trong 1 lần gọi:
     * - usageCounts: "lượt đăng ký thành công" để catalog-service tính
     *   dịch vụ nổi bật.
     * - blockedServiceIds: service nào trong danh sách đang bị cấm riêng
     *   với customer này (Restriction scopeType=SERVICE).
     */
    async getProviderServiceInsights(
        items: Array<{ serviceId: string; servicePriceIds: string[] }>,
        customerId?: string,
    ): Promise<{
        usageCounts: Array<{ serviceId: string; count: number }>;
        blockedServiceIds: string[];
    }> {
        const usageCounts = await Promise.all(
            items.map(async ({ serviceId, servicePriceIds }) => {
                if (servicePriceIds.length === 0) {
                    return { serviceId, count: 0 };
                }

                const count = await this.prisma.contractService.count({
                    where: {
                        servicePriceId: { in: servicePriceIds },
                        contract: {
                            status: { in: ["ACTIVE", "EXPIRED"] },
                            violationCases: {
                                none: {
                                    serviceId,
                                    actions: {
                                        some: {
                                            actionType: { not: "NO_ACTION" },
                                        },
                                    },
                                },
                            },
                        },
                    },
                });

                return { serviceId, count };
            }),
        );

        let blockedServiceIds: string[] = [];

        if (customerId && items.length > 0) {
            const now = new Date();

            const restrictions = await this.prisma.restriction.findMany({
                where: {
                    scopeType: "SERVICE",
                    serviceId: { in: items.map((i) => i.serviceId) },
                    customerId,
                    isDeleted: false,
                    startAt: { lte: now },
                    OR: [{ endAt: null }, { endAt: { gt: now } }],
                },
                select: { serviceId: true },
            });

            blockedServiceIds = restrictions
                .map((r) => r.serviceId)
                .filter((id): id is string => !!id);
        }

        return { usageCounts, blockedServiceIds };
    }

    async createServiceBooking(command: CreateServiceBookingCommand) {
        const {
            customerId,
            servicePriceId,
            quantity,
            requireSignature,
            providerId,
            startDate,
            endDate,
        } = command;

        const requestHash = createHash("sha256").update(canonicalJson({
            providerId, customerId, servicePriceId, quantity, requireSignature,
            startDate, endDate,
        })).digest("hex");
        const replay = await this.idempotency.replayExisting<{
            success: boolean;
            contractId: string;
            contractServiceId: string;
        }>({
            prisma: this.prisma,
            scope: "contract.customer.create-service-booking.v1",
            actorId: customerId,
            tenantId: null,
            key: command.idempotencyKey,
            requestHash,
        });
        if (replay) return replay.body;

        const useUserProj =
            this.projectionService &&
            (await this.projectionService.isProjectionReady(CONTRACT_PROJECTION_NAMES.USER_DISPLAY));
        const userDisplayRes = useUserProj && this.projectionService
            ? await this.projectionService.getUserDisplayFromProjection(customerId)
            : null;

        let isEkycVerified = userDisplayRes?.data
            ? Boolean(userDisplayRes.data.isEkycVerified)
            : false;
        if (!isEkycVerified) {
            isEkycVerified =
                (await this.secureRpc.send<{ identity?: { isEkycVerified?: boolean } }>(
                    this.identityClient,
                    { cmd: CustomerPatterns.GET_CUSTOMER_INFORMATION },
                    { customerId },
                ))?.identity?.isEkycVerified === true;
        }

        if (!isEkycVerified) {
            throw new ForbiddenException(
                "Bạn cần xác thực eKYC trước khi đăng ký dịch vụ.",
            );
        }

        const useKeyProj =
            this.projectionService &&
            (await this.projectionService.isProjectionReady(CONTRACT_PROJECTION_NAMES.IDENTITY_KEY));
        const keyProjRes = useKeyProj && this.projectionService
            ? await this.projectionService.getIdentityKeyFromProjection(customerId)
            : null;

        let keyStatus = keyProjRes?.data?.keyStatus;
        if (keyStatus !== "ACTIVE") {
            keyStatus = (await this.secureRpc.send<{ status?: string }>(
                this.signatureClient,
                { cmd: CustomerPatterns.GET_DIGITAL_SIGNATURE_IN_SETTING },
                { identityId: customerId },
            ))?.status;
        }
        if (keyStatus !== "ACTIVE") {
            throw new ForbiddenException(
                "Tài khoản cần có chữ ký số đang hoạt động trước khi đăng ký dịch vụ.",
            );
        }

        let hasRefundBank: boolean | null = userDisplayRes?.data
            ? Boolean(userDisplayRes.data.hasRefundBankProfile)
            : null;
        if (hasRefundBank !== true) {
            const refundPayoutProfile = await this.secureRpc.send<{
                bin?: string | null;
                accountNumber?: string | null;
            }>(
                this.identityClient,
                { cmd: CustomerPatterns.GET_CUSTOMER_REFUND_PAYOUT_PROFILE },
                { customerId },
            );
            hasRefundBank = Boolean(refundPayoutProfile?.bin && refundPayoutProfile?.accountNumber);
        }
        if (!hasRefundBank) {
            throw new BadRequestException(
                "Vui lòng cập nhật ngân hàng và số tài khoản trước khi đăng ký dịch vụ.",
            );
        }

        if (quantity < 1) {
            throw new BadRequestException("Số lượng không hợp lệ");
        }

        const usePriceProj =
            this.projectionService &&
            (await this.projectionService.isProjectionReady(CONTRACT_PROJECTION_NAMES.CATALOG_PRICE));
        const projPricesRes = usePriceProj && this.projectionService
            ? await this.projectionService.getCatalogPricesFromProjection([servicePriceId])
            : null;
        const projPrice = projPricesRes?.data?.[0];
        const priceCheckNow = new Date();
        const isProjPriceValid = Boolean(
            projPrice &&
            (!projPrice.serviceStatus || projPrice.serviceStatus === "ACTIVE") &&
            (!projPrice.effectiveFrom || new Date(projPrice.effectiveFrom) <= priceCheckNow) &&
            (!projPrice.effectiveTo || new Date(projPrice.effectiveTo) >= priceCheckNow),
        );

        const priceInfo = isProjPriceValid
            ? {
                serviceId: projPrice.serviceId,
                providerId: projPrice.providerId,
                serviceName: projPrice.serviceName,
                billingFrequency: (projPrice.billingRuleJson as any)?.billingFrequency,
            }
            : await this.secureRpc.send(
                this.catalogClient,
                { cmd: CustomerPatterns.VALIDATE_SERVICE_PRICE },
                { servicePriceId },
            );

        if (!priceInfo) {
            throw new BadRequestException(
                "Dịch vụ không tồn tại hoặc đã ngừng hoạt động.",
            );
        }

        const parseDateOnly = (value: string, fieldName: string): Date => {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
                throw new BadRequestException(`${fieldName} không hợp lệ.`);
            }
            const parsed = new Date(`${value}T00:00:00.000Z`);
            if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
                throw new BadRequestException(`${fieldName} không hợp lệ.`);
            }
            return parsed;
        };

        const requestedStartDate = parseDateOnly(startDate, "Ngày bắt đầu");
        const requestedEndDate = parseDateOnly(endDate, "Ngày kết thúc");
        const todayInVietnam = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Ho_Chi_Minh",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        }).format(new Date());
        if (startDate <= todayInVietnam) {
            throw new BadRequestException(
                "Ngày bắt đầu dịch vụ phải sau ngày hôm nay.",
            );
        }

        const contractEndDate =
            priceInfo.billingFrequency === "ONE_TIME"
                ? requestedStartDate
                : requestedEndDate;
        if (contractEndDate < requestedStartDate) {
            throw new BadRequestException(
                "Ngày kết thúc hợp đồng phải bằng hoặc sau ngày bắt đầu.",
            );
        }

        // providerId client gửi lên phải khớp providerId thật của service —
        // tránh trường hợp gửi sai/giả providerId trong command.
        if (priceInfo.providerId !== providerId) {
            throw new BadRequestException("Thông tin dịch vụ không hợp lệ.");
        }

        const useProviderProj =
            this.projectionService &&
            (await this.projectionService.isProjectionReady(CONTRACT_PROJECTION_NAMES.PROVIDER));
        const activeProviders = useProviderProj && this.projectionService
            ? (await this.projectionService.getActiveProvidersFromProjection([providerId])).data
            : await this.secureRpc.send(
                this.identityClient,
                { cmd: CustomerPatterns.GET_PROVIDER_IN_POPULAR },
                { providerIds: [providerId] },
            );

        if (activeProviders.length === 0) {
            throw new BadRequestException("Nhà cung cấp đã ngừng hoạt động.");
        }

        const { blocked } = await this.checkServiceAccess(
            priceInfo.serviceId,
            providerId,
            customerId,
        );

        if (blocked) {
            throw new BadRequestException("Bạn không thể đặt dịch vụ này.");
        }

        const draftContracts = await this.prisma.contract.findMany({
            where: {
                customerId,
                status: "DRAFT",
                services: { some: {} },
            },
            select: {
                services: { select: { servicePriceId: true } },
            },
        });
        const draftServicePriceIds = [...new Set(
            draftContracts.flatMap((contract) =>
                contract.services.map((service) => service.servicePriceId),
            ),
        )];
        if (draftServicePriceIds.length > 0) {
            const draftPriceDetails = await this.resolveServicePriceDetails(draftServicePriceIds);
            if (draftPriceDetails.some((price) => price.service?.id === priceInfo.serviceId)) {
                throw new ConflictException(
                    "Bạn đã có yêu cầu đăng ký dịch vụ này đang ở trạng thái nháp.",
                );
            }
        }
        const now = new Date();

        const contractNumber = `CTR-${Date.now()}-${randomUUID()
            .replace(/-/g, "")
            .slice(0, 8)
            .toUpperCase()}`;

        const result = await this.idempotency.executeShortAtomicTx({
            prisma: this.prisma,
            scope: "contract.customer.create-service-booking.v1",
            actorId: customerId,
            tenantId: null,
            key: command.idempotencyKey,
            requestHash,
            ttlSeconds: 24 * 60 * 60,
            handler: async (tx: any) => {
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${customerId}:${priceInfo.serviceId}`}, 0)) IS NULL AS "lockResult"`;
            const existingDraft = await tx.contractService.findFirst({
                where: {
                    servicePriceId,
                    contract: { customerId, status: "DRAFT" },
                },
                select: { id: true },
            });
            if (existingDraft) {
                throw new ConflictException(
                    "Bạn đã có yêu cầu đăng ký dịch vụ này đang ở trạng thái nháp.",
                );
            }

            const contract = await tx.contract.create({
                data: {
                    providerId: providerId,
                    contractNumber: contractNumber,
                    customerId: customerId,
                    startDate: requestedStartDate,
                    endDate: contractEndDate,
                    status: "DRAFT",
                    requireSignature: requireSignature,
                    createdAt: now,
                    updatedAt: now,
                },
            });

            const contractService = await tx.contractService.create({
                data: {
                    contractId: contract.id,
                    servicePriceId: servicePriceId,
                    quantity: quantity,
                    createdAt: now,
                },
            });

            await this.outboxService.publishLocal(tx, {
                eventType: ContractEventPatterns.SERVICE_REGISTRATION_REQUESTED,
                aggregateType: "Contract",
                aggregateId: contract.id,
                aggregateRevision: contract.revision,
                orderingKey: contract.id,
                payload: {
                    contractId: contract.id,
                    contractNumber: contract.contractNumber,
                    customerId: contract.customerId,
                    providerId: contract.providerId,
                    serviceName: priceInfo.serviceName,
                    requireSignature,
                    requestedAt: now.toISOString(),
                },
            });
            if (this.syncProducer && contract) {
                await this.syncProducer.enqueueContractSynced(tx, contract, [contractService]);
            }

            return {
                statusCode: 201,
                body: { success: true, contractId: contract.id, contractServiceId: contractService.id },
                operationId: contract.id,
            };
            },
        });

        return result.body;
    }

    /**
     * Cấp hash của file hợp đồng cho signature-service ký — ĐỒNG THỜI xác
     * thực identityId đang yêu cầu ký có thực sự là 1 bên trong hợp đồng
     * đó không (customer hoặc chính provider). Không cho ký hộ.
     */
    async getContractFileHashForSigning(
        contractFileId: string,
        identityId: string,
    ) {
        const file = await this.prisma.contractFile.findUnique({
            where: { id: contractFileId },
            include: { contract: true },
        });

        if (!file) {
            throw new RpcException(
                new NotFoundException("Không tìm thấy file hợp đồng."),
            );
        }

        const { isCustomer, isProvider, providerIdentityId } =
            await this.resolveContractParties(file.contract, identityId);

        if (!isCustomer && !isProvider) {
            throw new RpcException(
                new ForbiddenException("Bạn không có quyền ký hợp đồng này."),
            );
        }

        if (!file.hashContract) {
            throw new RpcException(
                new BadRequestException(
                    "File hợp đồng chưa được tính hash, không thể ký.",
                ),
            );
        }

        const actualHash = await this.computeFileHash(file.pdfUrl);

        if (actualHash !== file.hashContract) {
            throw new RpcException(
                new BadRequestException(
                    "File hợp đồng đã bị thay đổi so với hash gốc, không thể ký.",
                ),
            );
        }

        return {
            hashContract: file.hashContract,
            contractId: file.contractId,
            documentRevision: (file as any).revision ?? 1,
            providerId: file.contract.providerId,
            providerIdentityId,
            customerId: file.contract.customerId,
            isProviderSigning: isProvider,
        };
    }

    private async computeFileHash(pdfUrl: string): Promise<string> {
        let buffer: Buffer;
        const dataUriPrefix = "data:application/pdf;base64,";

        if (pdfUrl.startsWith(dataUriPrefix)) {
            const encodedPdf = pdfUrl.slice(dataUriPrefix.length);
            if (!encodedPdf || !/^[A-Za-z0-9+/]+={0,2}$/.test(encodedPdf)) {
                throw new RpcException({
                    statusCode: 400,
                    message: "Dữ liệu PDF của hợp đồng không hợp lệ.",
                });
            }
            buffer = Buffer.from(encodedPdf, "base64");
        } else {
            let host: string;
            try {
                host = new URL(pdfUrl).host;
            } catch {
                throw new RpcException({
                    statusCode: 400,
                    message: "Địa chỉ file hợp đồng không hợp lệ.",
                });
            }

            let response: Response;
            try {
                response = await fetch(pdfUrl, {
                    signal: AbortSignal.timeout(15_000),
                });
            } catch (error) {
                const fetchError = error as Error & {
                    cause?: { code?: string; message?: string };
                };
                this.logger.error(
                    `Không tải được PDF từ host ${host}: ${fetchError.cause?.code ?? fetchError.cause?.message ?? fetchError.message}`,
                );
                throw new RpcException({
                    statusCode: 503,
                    message: "Không thể kết nối kho lưu trữ file hợp đồng để xác minh chữ ký.",
                });
            }

            if (!response.ok) {
                this.logger.warn(
                    `Kho file trả HTTP ${response.status} khi tải PDF từ host ${host}.`,
                );
                throw new RpcException({
                    statusCode: 503,
                    message: "Không thể tải file hợp đồng để xác minh chữ ký.",
                });
            }

            buffer = Buffer.from(await response.arrayBuffer());
        }

        return createHash("sha256").update(buffer).digest("hex");
    }

    async getContractFileHashForVerify(contractFileId: string) {
        const contractFile = await this.prisma.contractFile.findUnique({
            where: {
                id: contractFileId,
            },
            include: {
                contract: true,
            },
        });

        if (!contractFile) {
            throw new RpcException({
                statusCode: 404,
                message: "Không tìm thấy file hợp đồng.",
            });
        }

        
        // Lấy PDF thật từ storage để xác thực hash (hỗ trợ cả data URI lẫn HTTP URL)
        let currentHash = contractFile.hashContract;
        try {
            if (contractFile.pdfUrl.startsWith("data:")) {
                const base64Part = contractFile.pdfUrl.split(",")[1];
                if (base64Part) {
                    const buffer = Buffer.from(base64Part, "base64");
                    currentHash = createHash("sha256").update(buffer).digest("hex");
                }
            } else {
                const response = await fetch(contractFile.pdfUrl);
                if (response.ok) {
                    const buffer = Buffer.from(await response.arrayBuffer());
                    currentHash = createHash("sha256").update(buffer).digest("hex");
                }
            }
        } catch {
            currentHash = contractFile.hashContract;
        }

        const { providerIdentityId } = await this.resolveContractParties(
            contractFile.contract,
            "",
        );

        return {
            contractFileId: contractFile.id,
            hashContract: currentHash,
            providerIdentityId,
            customerId: contractFile.contract.customerId,
        };
    }

    async getUsedServices(
        customerId: string,
        query: { status?: string; page: number; pageSize: number },
    ) {
        const where = this.buildUsedServicesWhere(customerId, query.status);
        const skip = (query.page - 1) * query.pageSize;

        const [total, contracts] = await this.prisma.$transaction([
            this.prisma.contract.count({ where }),
            this.prisma.contract.findMany({
                where,
                skip,
                take: query.pageSize,
                orderBy: { createdAt: "desc" },
                include: this.usedServiceInclude(),
            }),
        ]);

        return {
            data: await this.enrichContracts(contracts),
            pagination: {
                page: query.page,
                pageSize: query.pageSize,
                total,
                totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
            },
        };
    }

    async getUsedServiceDetail(customerId: string, contractId: string) {
        const contract = await this.prisma.contract.findFirst({
            where: { id: contractId, customerId }, // bỏ status: { not: "CANCELLED" }
            include: this.usedServiceInclude(),
        });

        if (!contract) return null;

        const [item] = await this.enrichContracts([contract]);
        return item;
    }

    private buildUsedServicesWhere(
        customerId: string,
        status?: string,
    ): Prisma.ContractWhereInput {
        const base: Prisma.ContractWhereInput = { customerId };

        switch (status) {
            case "PENDING_PROVIDER_APPROVAL":
                return { ...base, status: "DRAFT" };
            case "PENDING_SIGNATURE":
                return { ...base, status: "PENDING_SIGNATURE" };
            case "PENDING_PAYMENT":
                return { ...base, status: "PENDING_PAYMENT" };
            case "ACTIVE":
                return { ...base, status: "ACTIVE" };
            case "WAIT":
                return { ...base, status: "WAIT" };
            case "EXPIRED":
                return { ...base, status: "EXPIRED" };
            case "TERMINATED":
                return { ...base, status: "TERMINATED" };
            case "CANCELLED":
                return { ...base, status: "CANCELLED" };
            default:
                return base;
        }
    }

    private usedServiceInclude() {
        return {
            services: true,
            billingPeriods: { orderBy: { periodStart: "asc" as const } },
            files: true,
            terms: { include: { term: true } },
            violationCases: {
                orderBy: { createdAt: "desc" as const },
                include: {
                    violationRule: true,
                    evidence: true,
                    actions: { select: { actionType: true } },
                },
            },
            renewalRequests: {
                orderBy: { createdAt: "desc" as const },
                take: 1,
                select: { id: true, status: true, requestedEndDate: true, decisionNote: true },
            },
        };
    }

    private deriveStatus(contractStatus: string): string {
        switch (contractStatus) {
            case "DRAFT":
                return "PENDING_PROVIDER_APPROVAL";
            case "PENDING_SIGNATURE":
                return "PENDING_SIGNATURE";
            case "PENDING_PAYMENT":
                return "PENDING_PAYMENT";
            case "ACTIVE":
                return "ACTIVE";
            case "WAIT":
                return "WAIT";
            case "EXPIRED":
                return "EXPIRED";
            case "TERMINATED":
                return "TERMINATED";
            case "CANCELLED":
                return "CANCELLED";
            default:
                return "ACTIVE";
        }
    }

    /**
     * Gộp toàn bộ dữ liệu cross-service (catalog/identity/signature) cho
     * ĐÚNG trang kết quả đã lọc+phân trang xong — không enrich cho cả
     * tập chưa lọc.
     */
    private async enrichContracts(contracts: any[]) {
        if (contracts.length === 0) return [];

        const servicePriceIds = [
            ...new Set(
                contracts
                    .flatMap((c) =>
                        c.services.map((service: any) => service.servicePriceId),
                    )
                    .filter((x): x is string => !!x),
            ),
        ];
        const providerIds = [...new Set(contracts.map((c) => c.providerId))];
        const contractFileIds = contracts.flatMap((c) =>
            c.files.map((f: any) => f.id),
        );

        const [priceDetails, providers, signatures] = await Promise.all([
            this.resolveServicePriceDetails(servicePriceIds),
            this.resolveProvidersFull(providerIds),
            this.resolveContractFileSignatures(contractFileIds),
        ]);

        const priceMap = new Map(
            priceDetails.map((p) => [p.servicePriceId, p]),
        );
        const providerMap = new Map(providers.map((p) => [p.id, p]));

        const signaturesByFile = new Map<string, any[]>();
        for (const sig of signatures) {
            const list = signaturesByFile.get(sig.contractFileId) ?? [];
            list.push(sig);
            signaturesByFile.set(sig.contractFileId, list);
        }

        return contracts.map((contract) => {
            const contractService =
                contract.services.find(
                    (item: any) =>
                        priceMap.get(item.servicePriceId)?.service?.serviceType ===
                        "NORMAL",
                ) ?? contract.services[0] ?? null;
            const priceDetail = contractService
                ? priceMap.get(contractService.servicePriceId)
                : undefined;
            const provider = providerMap.get(contract.providerId);
            const file = contract.files[0] ?? null;
            const status = this.deriveStatus(contract.status);
            const contractViolations = contract.violationCases;
            const violation =
                status === "ACTIVE"
                    ? contractViolations.find(
                        (item: any) =>
                            item.reportedBy === contract.customerId &&
                            item.status === "REPORTED",
                    ) ?? contractViolations.find(
                        (item: any) =>
                            item.reportedBy === contract.customerId &&
                            item.status !== "CANCELLED",
                    ) ?? null
                    : status === "TERMINATED"
                        ? contractViolations.find((item: any) =>
                            item.actions.some(
                                (action: any) =>
                                    action.actionType === "TERMINATE_CONTRACT",
                            ),
                        ) ?? null
                        : contractViolations.find(
                            (item: any) => item.status === "REPORTED",
                        ) ?? null;
            const requiresPrepayment =
                priceDetail?.service?.billingRule?.billingFrequency === "ONE_TIME";

            return {
                id: contract.id,
                billingPeriods: contract.billingPeriods.map((period) => ({
                    id: period.id,
                    periodStart: period.periodStart.toISOString(),
                    periodEnd: period.periodEnd.toISOString(),
                })),
                service: priceDetail?.service
                    ? { ...priceDetail.service, requiresPrepayment }
                    : null,
                provider: provider ?? null,
                price: priceDetail
                    ? {
                        id: priceDetail.servicePriceId,
                        price: priceDetail.price,
                        unit: priceDetail.unit,
                        effectiveFrom: priceDetail.effectiveFrom,
                        effectiveTo: priceDetail.effectiveTo,
                    }
                    : null,
                contract: {
                    id: contract.id,
                    contractNumber: contract.contractNumber,
                    providerId: contract.providerId,
                    roomId: contract.roomId,
                    customerId: contract.customerId,
                    startDate: contract.startDate.toISOString(),
                    endDate: contract.endDate?.toISOString() ?? null,
                    status: contract.status,
                    requireSignature: contract.requireSignature,
                    requiresPrepayment,
                    paymentDeadlineAt: contract.signedAt
                        ? new Date(contract.signedAt.getTime() + 2 * 60 * 60 * 1000).toISOString()
                        : null,
                    signedAt: contract.signedAt?.toISOString() ?? null,
                    createdAt: contract.createdAt.toISOString(),
                    updatedAt: contract.updatedAt.toISOString(),
                },
                renewalRequest: contract.renewalRequests?.[0]
                    ? {
                        id: contract.renewalRequests[0].id,
                        status: contract.renewalRequests[0].status,
                        requestedEndDate: contract.renewalRequests[0].requestedEndDate.toISOString().slice(0, 10),
                        decisionNote: contract.renewalRequests[0].decisionNote,
                    }
                    : null,
                contractService: contractService
                    ? {
                        id: contractService.id,
                        contractId: contractService.contractId,
                        servicePriceId: contractService.servicePriceId,
                        quantity: contractService.quantity
                            ? Number(contractService.quantity)
                            : null,
                        createdAt: contractService.createdAt.toISOString(),
                    }
                    : null,
                contractFile: file
                    ? {
                        id: file.id,
                        contractId: file.contractId,
                        pdfUrl: file.pdfUrl,
                        hashContract: file.hashContract,
                    }
                    : null,
                signatures: file
                    ? (signaturesByFile.get(file.id) ?? []).map((s) => ({
                        id: s.id,
                        contractFileId: s.contractFileId,
                        gnupgKeyId: s.gnupgKeyId ?? s.keyFingerprint ?? "",
                        signatureFile: s.signatureFile ?? "",
                        signatureHash: s.signatureHash ?? s.hashContract ?? "",
                        ...(s.signerIdentityId ? { signerIdentityId: s.signerIdentityId } : {}),
                        ...(s.signerRole ? { signerRole: s.signerRole } : {}),
                        ...(s.verificationStatus ? { verificationStatus: s.verificationStatus } : {}),
                        signedAt: this.toSafeIsoString(
                            s.signedAt,
                            s.verifiedAt ?? s.syncedAt ?? s.sourceUpdatedAt,
                        ),
                        createdAt: this.toSafeIsoString(
                            s.createdAt,
                            s.signedAt ?? s.syncedAt ?? s.sourceUpdatedAt,
                        ),
                    }))
                    : [],
                terms: contract.terms.map((ct: any) => ({
                    id: ct.id,
                    contractId: ct.contractId,
                    termId: ct.termId,
                    createdAt: ct.createdAt.toISOString(),
                    term: {
                        id: ct.term.id,
                        content: ct.term.content,
                        status: ct.term.status,
                        createdAt: ct.term.createdAt.toISOString(),
                    },
                })),
                violation: violation
                    ? {
                        id: violation.id,
                        violationRuleId: violation.violationRuleId,
                        contractId: violation.contractId,
                        providerId: violation.providerId,
                        reportedBy: violation.reportedBy,
                        serviceId: violation.serviceId,
                        status: violation.status,
                        description: violation.description,
                        occurredAt: violation.occurredAt.toISOString(),
                        createdAt: violation.createdAt.toISOString(),
                        updatedAt: violation.updatedAt.toISOString(),
                        violationRule: {
                            id: violation.violationRule.id,
                            name: violation.violationRule.name,
                            description: violation.violationRule.description,
                            targetType: violation.violationRule.targetType,
                            isActive: violation.violationRule.isActive,
                            createdAt:
                                violation.violationRule.createdAt.toISOString(),
                            updatedAt:
                                violation.violationRule.updatedAt.toISOString(),
                        },
                        evidence: violation.evidence.map((e: any) => ({
                            id: e.id,
                            violationCaseId: e.violationCaseId,
                            fileUrl: e.fileUrl,
                        })),
                    }
                    : null,
                status,
            };
        });
    }

    private async resolveContractParties(
        contract: { customerId: string; providerId: string },
        identityId: string,
    ) {
        const isCustomer = contract.customerId === identityId;

        const providers = await this.secureRpc.send<
            Array<{ id: string; identityId: string }>
        >(
            this.identityClient,
            { cmd: CustomerPatterns.GET_PROVIDER_IN_POPULAR },
            { providerIds: [contract.providerId] },
        );

        const providerIdentityId = providers[0]?.identityId ?? null;
        const isProvider = providerIdentityId === identityId;

        return { isCustomer, isProvider, providerIdentityId };
    }

    /**
     * Xem hợp đồng — CHỈ customer hoặc provider của đúng hợp đồng đó, và
     * BẮT BUỘC file thật khớp hash đã lưu (tự tải lại PDF, tính lại
     * SHA-256, đối chiếu) — khác thì chặn hẳn, không trả pdfUrl.
     *
     * LƯU Ý: ContractFile hiện không có createdAt trong schema, nên nếu
     * 1 Contract có nhiều file (tái phát hành), việc lấy "file mới nhất"
     * qua take:1 không đảm bảo đúng thứ tự thời gian. Nếu thực tế 1
     * contract chỉ có đúng 1 file (như luồng ký hiện tại) thì không ảnh
     * hưởng; nếu có nhiều file, cần thêm createdAt vào ContractFile.
     */
    async getContractFileForViewing(contractId: string, identityId: string) {
        const contract = await this.prisma.contract.findUnique({
            where: { id: contractId },
            include: { files: { take: 1 } },
        });

        if (!contract) {
            throw new RpcException(
                new NotFoundException("Không tìm thấy hợp đồng."),
            );
        }

        const { isCustomer, isProvider } = await this.resolveContractParties(
            contract,
            identityId,
        );

        if (!isCustomer && !isProvider) {
            throw new RpcException(
                new ForbiddenException("Bạn không có quyền xem hợp đồng này."),
            );
        }

        const file = contract.files[0];

        if (!file) {
            throw new RpcException(
                new NotFoundException("Hợp đồng chưa có file."),
            );
        }

        if (!file.hashContract) {
            throw new RpcException(
                new BadRequestException(
                    "Hợp đồng chưa hoàn tất quy trình, chưa thể xác minh để xem.",
                ),
            );
        }

        const actualHash = await this.computeFileHash(file.pdfUrl);

        if (actualHash !== file.hashContract) {
            console.error("[SECURITY] Contract file integrity mismatch", {
                contractId,
                contractFileId: file.id,
            });

            throw new RpcException(
                new ConflictException(
                    "Hợp đồng đã bị thay đổi so với bản gốc, không thể hiển thị.",
                ),
            );
        }

        return {
            contractId: contract.id,
            contractFileId: file.id,
            pdfUrl: file.pdfUrl,
        };
    }

    async activateContractAfterCustomerSign(contractFileId: string) {
        const contractFile = await this.prisma.contractFile.findUnique({
            where: { id: contractFileId },
            select: { contractId: true, revision: true, hashContract: true },
        });
        if (!contractFile) {
            throw new RpcException({ statusCode: 404, message: "Không tìm thấy file hợp đồng." });
        }

        if (
            this.sagaOrchestrator &&
            (this.prisma as any)?.sagaInstance &&
            (this.prisma as any)?.outboxMessage
        ) {
            const sagaRes = await this.sagaOrchestrator.executeSigningActivationSaga({
                contractId: contractFile.contractId,
                contractFileId,
                documentRevision: (contractFile as any).revision,
                hashContract: (contractFile as any).hashContract,
            });
            if (sagaRes.activated) {
                const contract = await this.prisma.contract.findUnique({
                    where: { id: contractFile.contractId },
                    include: { services: true },
                });
                if (contract) {
                    const hasDeposit = Number((contract as any).depositAmount ?? 0) > 0;
                    if (sagaRes.status === "PENDING_PAYMENT") {
                        await this.ensureContractPaymentInvoices(contract, true, hasDeposit).catch((err) => {
                            console.warn(
                                "[activateContractAfterCustomerSign] Billing chưa sẵn sàng (cron sẽ thử lại):",
                                err?.message || err,
                            );
                        });
                    }
                    this.contractRealtime.emitStatusChanged({
                        contractId: contract.id,
                        status: sagaRes.status,
                        recipientUserIds: [contract.providerId, contract.customerId],
                    });
                }
                return {
                    contractId: contractFile.contractId,
                    status: sagaRes.status,
                    sagaId: sagaRes.sagaId,
                };
            }
        }

        return this.transitionAfterCustomerApproval(contractFile.contractId);
    }

    async confirmContractTerms(customerId: string, contractId: string) {
        const contract = await this.prisma.contract.findFirst({
            where: { id: contractId, customerId },
            select: { id: true, status: true, requireSignature: true },
        });
        if (!contract) {
            throw new RpcException(new NotFoundException("Không tìm thấy hợp đồng."));
        }
        if (contract.requireSignature) {
            throw new RpcException(new BadRequestException(
                "Hợp đồng này yêu cầu ký điện tử và không thể xác nhận theo cách này.",
            ));
        }
        return this.transitionAfterCustomerApproval(contract.id);
    }

    private async checkSignaturesComplete(contractId: string, requireSignature: boolean): Promise<{ fullySigned: boolean; providerSigned: boolean; customerSigned: boolean }> {
        if (!requireSignature) {
            return { fullySigned: true, providerSigned: true, customerSigned: true };
        }
        const file = await this.prisma.contractFile.findFirst({
            where: { contractId },
            orderBy: { id: "desc" },
        });
        if (!file) {
            return { fullySigned: false, providerSigned: false, customerSigned: false };
        }
        const verification = await this.secureRpc.send<any>(
            this.signatureClient,
            { cmd: CustomerPatterns.VERIFY_CONTRACT },
            { contractFileId: file.id },
            15000,
        ).catch((err) => {
            console.warn(`[checkSignaturesComplete] Lỗi verify chữ ký:`, err?.message || err);
            return null;
        });

        const providerSigned = !!verification?.providerSigned;
        const customerSigned = !!verification?.customerSigned;
        return {
            fullySigned: providerSigned && customerSigned,
            providerSigned,
            customerSigned,
        };
    }

    async cancelService(customerId: string, contractId: string, idempotencyKey: string) {
        const requestHash = createHash("sha256").update(canonicalJson({ customerId, contractId })).digest("hex");
        const replay = await this.idempotency.replayExisting<{ contractId: string; status: "CANCELLED" }>({
            prisma: this.prisma,
            scope: "contract.customer.cancel-service.v1",
            actorId: customerId,
            key: idempotencyKey,
            requestHash,
        });
        if (replay) return replay.body;
        const contract = await this.prisma.contract.findFirst({
            where: { id: contractId, customerId },
            select: {
                id: true,
                status: true,
                providerId: true,
                roomId: true,
                startDate: true,
                isExecutionPaused: true,
                termsParameters: true,
                revision: true,
                contractNumber: true,
                services: {
                    select: {
                        servicePriceId: true,
                        quantity: true,
                    },
                },
            },
        });
        if (!contract) {
            throw new RpcException(
                new NotFoundException("Không tìm thấy dịch vụ đã đăng ký."),
            );
        }

        const cancellableStatuses = [
            "DRAFT",
            "PENDING_SIGNATURE",
            "PENDING_PAYMENT",
            "WAIT",
        ] as const;
        if (
            !cancellableStatuses.includes(
                contract.status as (typeof cancellableStatuses)[number],
            )
        ) {
            throw new RpcException(
                new ConflictException(
                    "Chỉ có thể hủy dịch vụ đang chờ nhà cung cấp duyệt, chờ xác nhận, chờ thanh toán hoặc chờ ngày bắt đầu.",
                ),
            );
        }

        let resolvedServiceValue = Number(
            (contract.termsParameters as any)?.serviceValue ??
            (contract.termsParameters as any)?.contractValue ??
            0,
        );
        if ((!Number.isFinite(resolvedServiceValue) || resolvedServiceValue <= 0) && contract.services?.length) {
            const servicePriceIds = contract.services
                .map((s) => s.servicePriceId)
                .filter((id): id is string => Boolean(id));
            if (servicePriceIds.length > 0) {
                const prices = await this.resolveServicePriceDetails(servicePriceIds).catch(() => []);
                const priceById = new Map(prices.map((p: any) => [p.servicePriceId, Number(p.price ?? 0)]));
                resolvedServiceValue = contract.services.reduce((sum, item) => {
                    const unit = priceById.get(item.servicePriceId) ?? 0;
                    const qty = Number(item.quantity ?? 1);
                    return sum + unit * (Number.isFinite(qty) && qty > 0 ? qty : 1);
                }, 0);
            }
        }
        const isB2B = Boolean((contract.termsParameters as any)?.isB2B);
        const penaltyRate = (contract.termsParameters as any)?.penaltyRate;

        const cancelledAt = new Date();
        const result = await this.idempotency.executeShortAtomicTx({
            prisma: this.prisma,
            scope: "contract.customer.cancel-service.v1",
            actorId: customerId,
            key: idempotencyKey,
            requestHash,
            ttlSeconds: 60 * 60 * 24,
            handler: async (tx) => {
            const changed = await tx.contract.updateMany({
                where: {
                    id: contractId,
                    customerId,
                    status: contract.status,
                },
                data: {
                    status: "CANCELLED",
                    updatedAt: cancelledAt,
                    revision: { increment: 1 },
                },
            });
            if (changed.count !== 1) {
                throw new RpcException(new ConflictException(
                    "Trạng thái dịch vụ đã thay đổi. Vui lòng tải lại danh sách.",
                ));
            }

            // D-03 / §5.3: Ghi nhận TriggerExecution (TRIG_LATE_CANCELLATION) ngay trong local TX
            // khi khách hủy hợp đồng dịch vụ ngoài (roomId == null) sát giờ trước startDate.
            if (!contract.roomId && !contract.isExecutionPaused && contract.startDate && tx.triggerDefinition?.findUnique) {
                const minFreeHours = Number((contract.termsParameters as any)?.cancellationFreeHours || 2);
                const hoursBeforeStart = (contract.startDate.getTime() - cancelledAt.getTime()) / (1000 * 60 * 60);
                if (hoursBeforeStart < minFreeHours) {
                    const lateCancelTrigger = await tx.triggerDefinition.findUnique({
                        where: { code: "TRIG_LATE_CANCELLATION" },
                        include: {
                            versions: {
                                where: { status: "EFFECTIVE" },
                                orderBy: { version: "desc" },
                                take: 1,
                            },
                        },
                    });
                    const activeVersion = lateCancelTrigger?.versions?.[0];
                    if (activeVersion && tx.triggerExecution?.upsert) {
                        const executionKey = `TRIG_LATE_CANCELLATION_${contract.id}`;
                        await tx.triggerExecution.upsert({
                            where: { executionKey },
                            create: {
                                triggerVersionId: activeVersion.id,
                                contractId: contract.id,
                                executionKey,
                                idempotencyKey: `idemp_late_cancel_${contract.id}`,
                                status: "SCHEDULED",
                                nextAttemptAt: cancelledAt,
                                inputSnapshot: {
                                    contractId: contract.id,
                                    appointmentTime: contract.startDate.toISOString(),
                                    cancelledAt: cancelledAt.toISOString(),
                                    serviceValue: resolvedServiceValue,
                                    isB2B,
                                    ...(penaltyRate !== undefined ? { penaltyRate: Number(penaltyRate) } : {}),
                                    bypassBusinessHours: true,
                                },
                            },
                            update: {},
                        });
                    }
                }
            }

            await this.outboxService.publishLocal(tx, {
                eventType: ContractEventPatterns.CANCELLED,
                aggregateType: "Contract",
                aggregateId: contract.id,
                aggregateRevision: contract.revision + 1,
                orderingKey: contract.id,
                payload: {
                    contractId: contract.id,
                    contractNumber: contract.contractNumber,
                    providerId: contract.providerId,
                    customerId,
                    cancellationInitiator: "CUSTOMER",
                    reason: "Khách hàng chủ động hủy dịch vụ.",
                    cancelledAt: cancelledAt.toISOString(),
                },
            });
            return { statusCode: 200, body: { contractId, status: "CANCELLED" as const } };
            },
        });
        // Phát Socket Invalidation Event tới Provider và Customer
        this.contractRealtime.emitStatusChanged({
            contractId,
            status: "CANCELLED",
            recipientUserIds: [contract.providerId, customerId].filter(Boolean),
        });

        return result.body;
    }

    async requestContractRenewal(
        customerId: string,
        contractId: string,
        requestedEndDate: string,
        idempotencyKey: string,
    ) {
        const requestHash = createHash("sha256").update(canonicalJson({
            customerId,
            contractId,
            requestedEndDate,
        })).digest("hex");
        const idempotencyScope = "contract.customer.request-renewal.v1";
        const replay = await this.idempotency.replayExisting<{
            requestId: string;
            contractId: string;
            status: string;
            requestedEndDate: string;
        }>({
            prisma: this.prisma,
            scope: idempotencyScope,
            actorId: customerId,
            key: idempotencyKey,
            requestHash,
        });
        if (replay) return replay.body;

        if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedEndDate)) {
            throw new RpcException(new BadRequestException(
                "Ngày kết thúc gia hạn phải có định dạng YYYY-MM-DD.",
            ));
        }
        const requestedEnd = new Date(`${requestedEndDate}T00:00:00.000Z`);
        if (!Number.isFinite(requestedEnd.getTime()) || requestedEnd.toISOString().slice(0, 10) !== requestedEndDate) {
            throw new RpcException(new BadRequestException("Ngày kết thúc gia hạn không hợp lệ."));
        }

        const contract = await this.prisma.contract.findFirst({
            where: { id: contractId, customerId },
            include: {
                revisions: {
                    orderBy: { revisionNumber: "desc" },
                    take: 1,
                    select: { id: true, revisionNumber: true },
                },
            },
        });
        if (!contract) {
            throw new RpcException(new NotFoundException("Không tìm thấy hợp đồng."));
        }
        if (contract.status !== "ACTIVE" || !contract.endDate) {
            throw new RpcException(new ConflictException(
                "Chỉ có thể yêu cầu gia hạn hợp đồng đang hoạt động và có ngày kết thúc.",
            ));
        }

        const today = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Ho_Chi_Minh",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        }).format(new Date());
        const endDate = contract.endDate.toISOString().slice(0, 10);
        const daysUntilEnd = Math.floor(
            (Date.parse(`${endDate}T00:00:00.000Z`) - Date.parse(`${today}T00:00:00.000Z`)) / 86_400_000,
        );
        if (daysUntilEnd < 0 || daysUntilEnd > 7) {
            throw new RpcException(new ConflictException(
                "Chỉ có thể yêu cầu gia hạn trong 7 ngày trước ngày kết thúc hợp đồng.",
            ));
        }
        if (requestedEndDate <= endDate) {
            throw new RpcException(new BadRequestException(
                "Ngày kết thúc mới phải sau ngày kết thúc hợp đồng hiện tại.",
            ));
        }

        const outstandingInvoicesCheck = await this.secureRpc.send<{
            hasOutstandingInvoices: boolean;
            outstandingInvoiceCount: number;
        }>(
            this.billingClient,
            { cmd: CustomerPatterns.CHECK_CUSTOMER_OUTSTANDING_INVOICES },
            { customerId },
        );
        if (typeof outstandingInvoicesCheck?.hasOutstandingInvoices !== "boolean") {
            throw new RpcException(new ServiceUnavailableException(
                "Không thể xác minh trạng thái hóa đơn lúc này. Vui lòng thử lại sau.",
            ));
        }
        if (outstandingInvoicesCheck?.hasOutstandingInvoices) {
            throw new RpcException(new ConflictException(
                "Bạn cần thanh toán toàn bộ hóa đơn chưa thanh toán hoặc quá hạn trước khi yêu cầu gia hạn hợp đồng.",
            ));
        }

        const existingRequest = await this.prisma.contractRenewalRequest.findFirst({
            where: { contractId, status: { in: ["PENDING", "APPROVED"] } },
            orderBy: { createdAt: "desc" },
            include: { resultingContract: { select: { status: true } } },
        });
        if (
            existingRequest?.status === "PENDING" ||
            (existingRequest?.status === "APPROVED" &&
                existingRequest.resultingContract?.status !== "CANCELLED")
        ) {
            throw new RpcException(new ConflictException(
                "Hợp đồng đã có yêu cầu gia hạn đang xử lý hoặc đã được duyệt.",
            ));
        }

        const result = await this.idempotency.executeShortAtomicTx({
            prisma: this.prisma,
            scope: idempotencyScope,
            actorId: customerId,
            key: idempotencyKey,
            requestHash,
            ttlSeconds: 24 * 60 * 60,
            handler: async (tx) => {
                const request = await tx.contractRenewalRequest.create({
                    data: {
                        contractId,
                        customerId,
                        providerId: contract.providerId,
                        currentEndDate: contract.endDate,
                        requestedEndDate: requestedEnd,
                        expectedContractRevision: contract.revision,
                        expectedContractRevisionId: contract.revisions[0]?.id ?? null,
                        status: "PENDING",
                        createdAt: new Date(),
                    },
                });
                const body = {
                    requestId: request.id,
                    contractId,
                    status: request.status,
                    requestedEndDate: request.requestedEndDate.toISOString().slice(0, 10),
                };
                return { statusCode: 200, body, operationId: request.id };
            },
        });

        return result.body;
    }

    private async transitionAfterCustomerApproval(contractId: string) {
        const contract = await this.prisma.contract.findUnique({
            where: { id: contractId },
            include: { services: true },
        });
        if (!contract) {
            throw new RpcException(new NotFoundException("Không tìm thấy hợp đồng."));
        }
        if (contract.status === "ACTIVE") {
            return { contractId, status: contract.status };
        }
        if (contract.services.length === 0) {
            throw new RpcException(new BadRequestException(
                "Hợp đồng phải có ít nhất một dịch vụ để lập hóa đơn thanh toán.",
            ));
        }
        const hasDeposit = Number(contract.depositAmount ?? 0) > 0;
        const requiresPayment = contract.services.length > 0;
        const paymentDeadlineAt = contract.signedAt
            ? new Date(contract.signedAt.getTime() + 2 * 60 * 60 * 1000)
            : null;
        if (contract.status === "PENDING_PAYMENT" && paymentDeadlineAt) {
            await this.ensureContractPaymentInvoices(contract, true, hasDeposit);
            return {
                contractId,
                status: contract.status,
                paymentDeadlineAt: paymentDeadlineAt.toISOString(),
            };
        }
        if (contract.status !== "PENDING_SIGNATURE") {
            throw new RpcException(new ConflictException(
                "Hợp đồng không ở trạng thái chờ khách hàng xác nhận.",
            ));
        }

        const signatures = await this.checkSignaturesComplete(contractId, contract.requireSignature);

        const now = new Date();
        let nextStatus: "PENDING_SIGNATURE" | "PENDING_PAYMENT" | "ACTIVE" | "WAIT";
        if (requiresPayment) {
            // Có yêu cầu trả trước -> Sau khi ký chuyển sang PENDING_PAYMENT chờ thanh toán
            nextStatus = "PENDING_PAYMENT";
        } else {
            // Không yêu cầu trả trước -> Chỉ sang ACTIVE nếu đã đủ chữ ký 2 bên (hoặc không cần ký)
            nextStatus = signatures.fullySigned
                ? this.getContractStartStatus(contract.startDate, now)
                : "PENDING_SIGNATURE";
        }

        if (nextStatus === "ACTIVE" && contract.renewedFromContractId) {
            if (
                this.sagaOrchestrator &&
                (this.prisma as any)?.sagaInstance &&
                (this.prisma as any)?.outboxMessage
            ) {
                await this.prisma.$transaction(async (tx) => {
                    await tx.contract.updateMany({
                        where: { id: contract.id, status: "PENDING_SIGNATURE" },
                        data: { status: "WAIT", signedAt: now, updatedAt: now, revision: { increment: 1 } },
                    });
                });
                await this.sagaOrchestrator.startContractRenewalFinalizationSaga({
                    contractId: contract.id,
                    renewalRequestId: contract.renewedFromContractId,
                    providerId: contract.providerId,
                    previousContractId: contract.renewedFromContractId,
                });
                return { contractId: contract.id, status: "WAIT" };
            }
            const renewalCheck = await this.secureRpc.send<{
                canActivate: boolean;
                cancelled: boolean;
            }>(
                this.billingClient,
                { cmd: CustomerPatterns.FINALIZE_CONTRACT_RENEWAL },
                { renewalContractId: contract.id, previousContractId: contract.renewedFromContractId },
                30_000,
            );
            if (!renewalCheck?.canActivate) {
                await this.prisma.$transaction(async (tx) => {
                    const updated = await tx.contract.updateMany({
                        where: { id: contract.id, status: "PENDING_SIGNATURE" },
                        data: { status: "CANCELLED", updatedAt: now, revision: { increment: 1 } },
                    });
                    if (updated.count > 0 && this.syncProducer && tx.contract?.findUnique) {
                        const latest = await tx.contract.findUnique({
                            where: { id: contract.id },
                            include: { services: { select: { servicePriceId: true, quantity: true } } },
                        });
                        if (latest) {
                            await this.syncProducer.enqueueContractSynced(tx, latest, latest.services);
                        }
                    }
                });
                this.contractRealtime.emitStatusChanged({
                    contractId: contract.id,
                    status: "CANCELLED",
                    recipientUserIds: [contract.providerId, contract.customerId],
                });
                return { contractId: contract.id, status: "CANCELLED", reason: "Hợp đồng cũ còn hóa đơn chưa thanh toán; khoản trả trước/đặt cọc đã thanh toán được đưa vào xử lý hoàn tiền." };
            }
        }

        let updatedCount = 0;
        await this.prisma.$transaction(async (tx) => {
            const updated = await tx.contract.updateMany({
                where: { id: contractId, status: "PENDING_SIGNATURE" },
                data: {
                    status: nextStatus,
                    signedAt: now,
                    updatedAt: now,
                    revision: { increment: 1 },
                },
            });
            updatedCount = updated.count;

            // Chỉ phát sự kiện cho nhánh hợp đồng không cần thanh toán trước khi đã đủ chữ ký chuyển sang ACTIVE,
            // để Catalog Service biết và cập nhật trạng thái phòng sang Đang thuê (nếu là dịch vụ thuê phòng có roomId)
            if (updated.count > 0 && nextStatus === "ACTIVE") {
                await this.outboxService.publishLocal(tx, {
                    aggregateType: "Contract",
                    aggregateId: contract.id,
                    aggregateRevision: ((contract as any).revision ?? 1) + 1,
                    orderingKey: contract.id,
                    eventType: ContractEventPatterns.ACTIVATED,
                    payload: {
                        contractId: contract.id,
                        contractNumber: contract.contractNumber,
                        providerId: contract.providerId,
                        customerId: contract.customerId,
                        roomId: contract.roomId,
                        status: "ACTIVE",
                    },
                });
            } else if (updated.count > 0 && nextStatus !== "ACTIVE" && this.syncProducer && tx.contract?.findUnique) {
                const latestContract = await tx.contract.findUnique({
                    where: { id: contract.id },
                    include: { services: { select: { servicePriceId: true, quantity: true } } },
                });
                if (latestContract) {
                    await this.syncProducer.enqueueContractSynced(tx, latestContract, latestContract.services);
                }
            }
        });

        if (updatedCount === 0) {
            const current = await this.prisma.contract.findUnique({
                where: { id: contractId },
                select: { status: true, signedAt: true },
            });
            if (current?.status === "PENDING_PAYMENT" && current.signedAt) {
                await this.ensureContractPaymentInvoices(contract, true, hasDeposit).catch((err) => {
                    console.warn("[transitionAfterCustomerApproval] Billing chưa sẵn sàng:", err?.message || err);
                });
                return {
                    contractId,
                    status: current.status,
                    paymentDeadlineAt: new Date(current.signedAt.getTime() + 2 * 60 * 60 * 1000).toISOString(),
                };
            }
            if (current?.status === "ACTIVE") return { contractId, status: current.status };
            throw new RpcException(new ConflictException(
                "Trạng thái hợp đồng đã thay đổi. Vui lòng tải lại trang.",
            ));
        }

        if (requiresPayment) {
            await this.ensureContractPaymentInvoices({ ...contract, signedAt: now }, true, hasDeposit).catch((err) => {
                console.warn(
                    "[transitionAfterCustomerApproval] Billing Service chưa sẵn sàng (sẽ được cron processPrepaymentDeadlines thử lại):",
                    err?.message || err,
                );
            });
        }

        // Phát Socket Invalidation Event tới Provider và Customer
        this.contractRealtime.emitStatusChanged({
            contractId,
            status: nextStatus,
            recipientUserIds: [contract.providerId, contract.customerId],
        });

        return {
            contractId,
            status: nextStatus,
            paymentDeadlineAt: requiresPayment
                ? new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString()
                : null,
            signedAt: now.toISOString(),
        };
    }

    async activateContractAfterPrepayment(contractId: string) {
        const contract = await this.prisma.contract.findUnique({
            where: { id: contractId },
            select: { id: true, status: true, providerId: true, customerId: true, requireSignature: true, startDate: true, signedAt: true, revision: true, contractNumber: true, roomId: true, renewedFromContractId: true },
        });
        if (!contract) {
            throw new RpcException(new NotFoundException("Không tìm thấy hợp đồng."));
        }
        if (contract.status === "ACTIVE") {
            return { contractId, status: "ACTIVE" };
        }
        if (contract.status !== "PENDING_PAYMENT") {
            throw new RpcException(new ConflictException("Hợp đồng không ở trạng thái chờ thanh toán."));
        }

        const requiredPayments = await this.secureRpc.send<{
            complete: boolean;
            completeBeforeDeadline: boolean;
            invoiceCount: number;
            expectedCount: number;
        }>(
            this.billingClient,
            { cmd: CustomerPatterns.CHECK_CONTRACT_REQUIRED_PAYMENTS },
            {
                contractId,
                deadlineAt: contract.signedAt
                    ? new Date(contract.signedAt.getTime() + 2 * 60 * 60 * 1000).toISOString()
                    : undefined,
            },
            10_000,
        );
        if (!requiredPayments?.completeBeforeDeadline) {
            throw new RpcException(new ConflictException(
                "Chưa thể kích hoạt hợp đồng: khách hàng phải thanh toán đủ hóa đơn trả trước và hóa đơn đặt cọc (nếu có) trong vòng 2 giờ kể từ khi ký.",
            ));
        }

        // Kiểm tra điều kiện chữ ký 2 bên trước khi kích hoạt ACTIVE
        const signatures = await this.checkSignaturesComplete(contractId, contract.requireSignature);
        if (!signatures.fullySigned) {
            throw new RpcException(new BadRequestException(
                !signatures.providerSigned
                    ? "Hợp đồng chưa đủ điều kiện kích hoạt: Nhà cung cấp chưa hoàn tất ký số."
                    : "Hợp đồng chưa đủ điều kiện kích hoạt: Khách hàng chưa hoàn tất ký số."
            ));
        }

        const now = new Date();
        const nextStatus = this.getContractStartStatus(contract.startDate, now);
        if (nextStatus === "ACTIVE" && contract.renewedFromContractId) {
            if (
                this.sagaOrchestrator &&
                (this.prisma as any)?.sagaInstance &&
                (this.prisma as any)?.outboxMessage
            ) {
                await this.prisma.$transaction(async (tx) => {
                    await tx.contract.updateMany({
                        where: { id: contract.id, status: "PENDING_PAYMENT" },
                        data: { status: "WAIT", updatedAt: now, revision: { increment: 1 } },
                    });
                });
                await this.sagaOrchestrator.startContractRenewalFinalizationSaga({
                    contractId: contract.id,
                    renewalRequestId: contract.renewedFromContractId,
                    providerId: contract.providerId,
                    previousContractId: contract.renewedFromContractId,
                });
                return { contractId: contract.id, status: "WAIT" };
            }
            const renewalCheck = await this.secureRpc.send<{
                canActivate: boolean;
                cancelled: boolean;
            }>(
                this.billingClient,
                { cmd: CustomerPatterns.FINALIZE_CONTRACT_RENEWAL },
                { renewalContractId: contract.id, previousContractId: contract.renewedFromContractId },
                30_000,
            );
            if (!renewalCheck?.canActivate) {
                await this.prisma.$transaction(async (tx) => {
                    const updated = await tx.contract.updateMany({
                        where: { id: contract.id, status: "PENDING_PAYMENT" },
                        data: { status: "CANCELLED", updatedAt: now, revision: { increment: 1 } },
                    });
                    if (updated.count > 0 && this.syncProducer && tx.contract?.findUnique) {
                        const latest = await tx.contract.findUnique({
                            where: { id: contract.id },
                            include: { services: { select: { servicePriceId: true, quantity: true } } },
                        });
                        if (latest) {
                            await this.syncProducer.enqueueContractSynced(tx, latest, latest.services);
                        }
                    }
                });
                this.contractRealtime.emitStatusChanged({
                    contractId: contract.id,
                    status: "CANCELLED",
                    recipientUserIds: [contract.providerId, contract.customerId],
                });
                return { contractId: contract.id, status: "CANCELLED", reason: "Hợp đồng cũ còn hóa đơn chưa thanh toán; khoản trả trước/đặt cọc đã thanh toán được đưa vào xử lý hoàn tiền." };
            }
        }
        await this.prisma.$transaction(async (tx) => {
            const updated = await tx.contract.updateMany({
                where: { id: contractId, status: "PENDING_PAYMENT" },
                data: { status: nextStatus, updatedAt: now, revision: { increment: 1 } },
            });
            if (updated.count > 0 && nextStatus === "ACTIVE") {
                await this.outboxService.publishLocal(tx, {
                    aggregateType: "Contract",
                    aggregateId: contract.id,
                    aggregateRevision: contract.revision + 1,
                    orderingKey: contract.id,
                    eventType: ContractEventPatterns.ACTIVATED,
                    payload: {
                        contractId: contract.id,
                        contractNumber: contract.contractNumber,
                        providerId: contract.providerId,
                        customerId: contract.customerId,
                        roomId: contract.roomId,
                        status: "ACTIVE",
                    },
                });
                if (this.syncProducer && tx.contract?.findUnique) {
                    const latestContract = await tx.contract.findUnique({
                        where: { id: contract.id },
                        include: { services: { select: { servicePriceId: true, quantity: true } } },
                    });
                    if (latestContract) {
                        await this.syncProducer.enqueueContractSynced(tx, latestContract, latestContract.services);
                    }
                }
            } else if (updated.count > 0 && this.syncProducer && tx.contract?.findUnique) {
                const latestContract = await tx.contract.findUnique({
                    where: { id: contract.id },
                    include: { services: { select: { servicePriceId: true, quantity: true } } },
                });
                if (latestContract) {
                    await this.syncProducer.enqueueContractSynced(tx, latestContract, latestContract.services);
                }
            }
        });

        // Phát Socket Invalidation Event khi chuyển sang ACTIVE
        this.contractRealtime.emitStatusChanged({
            contractId,
            status: nextStatus,
            recipientUserIds: [contract.providerId, contract.customerId],
        });

        return { contractId, status: nextStatus };
    }

    async notifyContractProviderSigned(input: {
        contractId: string;
        providerId: string;
        customerId: string;
    }) {
        this.contractRealtime.emitStatusChanged({
            contractId: input.contractId,
            status: "PENDING_SIGNATURE",
            recipientUserIds: [input.providerId, input.customerId],
        });
        return { success: true };
    }

    private getContractStartStatus(startDate: Date | null | undefined, now: Date): "WAIT" | "ACTIVE" {
        if (!startDate) return "ACTIVE";
        // startDate is stored as a calendar DATE. Compare calendar dates in the app timezone.
        const today = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Ho_Chi_Minh",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        }).format(now);
        const startDay = startDate.toISOString().slice(0, 10);
        return startDay > today ? "WAIT" : "ACTIVE";
    }

    private async ensureContractPaymentInvoices(
        contract: {
            id: string;
            customerId: string;
            providerId: string;
            roomId?: string | null;
            signedAt?: Date | null;
            startDate: Date;
            endDate?: Date | null;
            depositAmount?: Prisma.Decimal | number | null;
            services: Array<{
                servicePriceId: string;
                quantity: Prisma.Decimal | null;
            }>;
        },
        requiresPrepayment: boolean,
        requiresDeposit: boolean,
    ) {
        const requiredPaymentCount = Number(requiresPrepayment) + Number(requiresDeposit);
        const useSaga = Boolean(
            this.sagaOrchestrator &&
            (this.prisma as any)?.sagaInstance &&
            (this.prisma as any)?.outboxMessage,
        );
        if (requiresDeposit) {
            if (useSaga) {
                await this.sagaOrchestrator!.startInvoiceProvisioningSaga({
                    contractId: contract.id,
                    providerId: contract.providerId,
                    customerId: contract.customerId,
                    commandType: CommandPatterns.ISSUE_DEPOSIT_INVOICE,
                    amount: Number(contract.depositAmount),
                    requiredPaymentCount,
                    idempotencyKey: `invoice-deposit:${contract.id}`,
                });
            } else {
                await this.secureRpc.send(
                    this.billingClient,
                    { cmd: CustomerPatterns.CREATE_CONTRACT_DEPOSIT_INVOICE },
                    {
                        contractId: contract.id,
                        customerId: contract.customerId,
                        providerId: contract.providerId,
                        depositAmount: Number(contract.depositAmount),
                        requiredPaymentCount,
                    },
                );
            }
        }
        if (requiresPrepayment) {
            await this.createPrepaymentInvoice(contract, requiredPaymentCount, useSaga);
        }
    }

    private async createPrepaymentInvoice(contract: {
        id: string;
        customerId: string;
        providerId: string;
        roomId?: string | null;
        signedAt?: Date | null;
        startDate: Date;
        endDate?: Date | null;
        services: Array<{
            servicePriceId: string;
            quantity: Prisma.Decimal | null;
        }>;
    }, requiredPaymentCount = 1, useSaga = false) {
        const service = contract.services[0];
        if (!service) {
            throw new RpcException(new BadRequestException(
                "Thiếu thông tin dịch vụ để tạo hóa đơn trả trước.",
            ));
        }
        const priceDetails = await this.resolveServicePriceDetails(
            contract.services.map((item) => item.servicePriceId),
        );
        const detailsByPriceId = new Map((priceDetails ?? []).map((detail) => [detail.servicePriceId, detail]));
        const attachedServiceIds = new Set(
            (priceDetails ?? []).flatMap((detail) =>
                (detail.service?.requirements ?? []).map(
                    (requirement) => requirement.additionalServiceId,
                ),
            ),
        );
        const billableServices = contract.roomId
            ? contract.services.filter((item) => {
                const detail = detailsByPriceId.get(item.servicePriceId);
                const serviceId = detail?.service?.id;
                return !serviceId || !attachedServiceIds.has(serviceId);
            })
            : contract.services;
        if (billableServices.length === 0) {
            throw new RpcException(new BadRequestException(
                "KhÃ´ng cÃ³ dá»‹ch vá»¥ chÃ­nh Ä‘á»ƒ láº­p hÃ³a Ä‘Æ¡n tráº£ trÆ°á»›c cho há»£p Ä‘á»“ng thuÃª phÃ²ng.",
            ));
        }
        const invoiceItems = billableServices.map((item) => {
            const detail = detailsByPriceId.get(item.servicePriceId);
            const frequency = detail?.service?.billingRule?.billingFrequency;
            const quantity = Number(item.quantity ?? 1);
            const unitPrice = Number(detail?.price);
            if (!detail || !["ONE_TIME", "RECURRING"].includes(frequency) ||
                !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(unitPrice) || unitPrice <= 0) {
                throw new RpcException(new BadRequestException(
                    "Thông tin giá hoặc chu kỳ thanh toán của dịch vụ không hợp lệ.",
                ));
            }
            return {
                servicePriceId: item.servicePriceId,
                quantity,
                unit: detail.unit || "lần",
                unitPrice,
            };
        });
        const primaryService = contract.services.find((item) => {
            const detail = detailsByPriceId.get(item.servicePriceId);
            return detail?.service?.id && !attachedServiceIds.has(detail.service.id);
        }) ?? contract.services[0];
        const primaryPriceDetail = primaryService ? detailsByPriceId.get(primaryService.servicePriceId) : undefined;
        const billingRule = primaryPriceDetail?.service?.billingRule;
        let billingPeriodId: string | null = null;
        if (billingRule?.billingFrequency === "RECURRING") {
            const intervalValue = Math.max(
                1,
                Math.floor(Number(billingRule.billingIntervalValue) || 1),
            );
            const periodStart = new Date(Date.UTC(
                contract.startDate.getUTCFullYear(),
                contract.startDate.getUTCMonth(),
                contract.startDate.getUTCDate(),
            ));
            const nextPeriodStart = addBillingInterval(
                periodStart,
                intervalValue,
                billingRule.billingIntervalUnit,
            );
            const unboundedPeriodEnd = new Date(nextPeriodStart);
            const periodEnd = contract.endDate && contract.endDate < unboundedPeriodEnd
                ? contract.endDate
                : unboundedPeriodEnd;
            const firstPeriod = await this.prisma.billingPeriod.findFirst({
                where: {
                    contractId: contract.id,
                    periodStart: { lt: periodEnd },
                    periodEnd: { gt: periodStart },
                },
                select: { id: true },
                orderBy: { periodStart: "asc" },
            });
            const period = firstPeriod ?? await this.runInTx(async (tx) => {
                const createdPeriod = await tx.billingPeriod.create({
                    data: {
                        contractId: contract.id,
                        periodStart,
                        periodEnd,
                        createdAt: new Date(),
                        updatedAt: new Date(),
                    },
                    select: { id: true, contractId: true, periodStart: true, periodEnd: true, revision: true, isDeleted: true, updatedAt: true },
                });
                if (this.syncProducer && createdPeriod) {
                    await this.syncProducer.enqueueBillingPeriodSynced(tx, createdPeriod, contract);
                }
                return createdPeriod;
            });
            billingPeriodId = period.id;
        }
        if (useSaga && this.sagaOrchestrator) {
            const totalAmount = invoiceItems.reduce(
                (sum, item) => sum + Number(item.unitPrice) * Number(item.quantity),
                0,
            );
            await this.sagaOrchestrator.startInvoiceProvisioningSaga({
                contractId: contract.id,
                providerId: contract.providerId,
                customerId: contract.customerId,
                commandType: CommandPatterns.ISSUE_PREPAYMENT_INVOICE,
                amount: totalAmount,
                requiredPaymentCount,
                billingPeriodId,
                items: invoiceItems,
                idempotencyKey: `invoice-prepayment:${contract.id}`,
            });
            return;
        }
        await this.secureRpc.send(
            this.billingClient,
            { cmd: CustomerPatterns.CREATE_CONTRACT_PREPAYMENT_INVOICE },
            {
                contractId: contract.id,
                customerId: contract.customerId,
                providerId: contract.providerId,
                billingPeriodId,
                items: invoiceItems,
                requiredPaymentCount,
            },
        );
    }

    async expirePendingPrepaymentContracts() {
        const now = new Date();
        const deadlineCutoff = new Date(now.getTime() - 2 * 60 * 60 * 1000);
        const expired = await this.prisma.contract.findMany({
            where: {
                status: "PENDING_PAYMENT",
                signedAt: { lte: deadlineCutoff },
            },
            select: {
                id: true,
                contractNumber: true,
                providerId: true,
                customerId: true,
                revision: true,
                signedAt: true,
            },
        });
        for (const contract of expired) {
            const paymentDeadlineAt = new Date(
                contract.signedAt!.getTime() + 2 * 60 * 60 * 1000,
            );
            const paymentCheck = await this.secureRpc.send<{
                completeBeforeDeadline: boolean;
            }>(
                this.billingClient,
                { cmd: CustomerPatterns.CHECK_CONTRACT_REQUIRED_PAYMENTS },
                { contractId: contract.id, deadlineAt: paymentDeadlineAt.toISOString() },
                10_000,
            ).catch(() => ({ completeBeforeDeadline: false }));
            // Webhook/trigger processing may lag; don't cancel when all required invoices were paid in time.
            if (paymentCheck.completeBeforeDeadline) continue;

            if (
                this.sagaOrchestrator &&
                (this.prisma as any)?.sagaInstance &&
                (this.prisma as any)?.outboxMessage
            ) {
                await this.sagaOrchestrator.startContractExpiryVoidSaga({
                    contractId: contract.id,
                    providerId: contract.providerId,
                    deadlineAt: paymentDeadlineAt.toISOString(),
                    reason: "Hết hạn thanh toán trước hoặc tiền cọc (quá 2 giờ). Hợp đồng tự động hủy qua Saga.",
                });
                continue;
            }

            await this.secureRpc.send(
                this.billingClient,
                { cmd: CustomerPatterns.DELETE_CONTRACT_PREPAYMENT_INVOICE },
                { contractId: contract.id },
            );
            const cancelledCount = await this.prisma.$transaction(async (tx) => {
                const updated = await tx.contract.updateMany({
                    where: {
                        id: contract.id,
                        status: "PENDING_PAYMENT",
                        signedAt: { lte: deadlineCutoff },
                    },
                    data: {
                        status: "CANCELLED",
                        updatedAt: now,
                        revision: { increment: 1 },
                    },
                });
                if (updated.count > 0) {
                    await this.outboxService.publishLocal(tx, {
                        eventType: ContractEventPatterns.CANCELLED,
                        aggregateType: "Contract",
                        aggregateId: contract.id,
                        aggregateRevision: contract.revision + 1,
                        orderingKey: contract.id,
                        payload: {
                            contractId: contract.id,
                            contractNumber: contract.contractNumber,
                            providerId: contract.providerId,
                            customerId: contract.customerId,
                            reason: "Hết hạn thanh toán trước hoặc tiền cọc (quá 2 giờ). Hợp đồng đã tự động hủy.",
                            cancelledAt: now.toISOString(),
                        },
                    });
                }
                return updated.count;
            });
            if (cancelledCount > 0) {
                this.contractRealtime.emitStatusChanged({
                    contractId: contract.id,
                    status: "CANCELLED",
                    recipientUserIds: [contract.providerId, contract.customerId],
                });
            }
        }
        return { count: expired.length };
    }

    private async processPrepaymentDeadlines() {
        await this.expirePendingPrepaymentContracts();
        const pending = await this.prisma.contract.findMany({
            where: {
                status: "PENDING_PAYMENT",
                signedAt: { gt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
                services: { some: {} },
            },
            include: { services: true },
        });

        await Promise.all(
            pending.map(async (contract) => {
                try {
                    const hasDeposit = Number(contract.depositAmount ?? 0) > 0;
                    await this.ensureContractPaymentInvoices(
                        contract,
                        contract.services.length > 0,
                        hasDeposit,
                    );
                } catch (error) {
                    console.error(
                        "Unable to ensure required payment invoices for contract",
                        contract.id,
                        error,
                    );
                }
            }),
        );
    }
}
