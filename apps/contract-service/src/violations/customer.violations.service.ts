import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ClientProxy, RpcException } from "@nestjs/microservices";
import { createHash, randomUUID } from "node:crypto";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import {
    BillingEventPatterns,
    CommandPatterns,
    ComplianceEventPatterns,
    ContractEventPatterns,
    DEFAULT_TENANT_SCOPE,
    DomainIdempotencyService,
    NotificationPatterns,
    OutboxService,
    ProviderBillingPatterns,
    ProviderIdentityPatterns,
    SecureRpcService,
    ViolationEventPatterns,
    canonicalJson,
    deriveCommandIdempotencyKey,
    scrubPiiPermanently,
} from "@app/common";
import { ContractProjectionProducerService } from "../projections/contract-projection-producer.service";
import { AppealStatus, Prisma, RestrictionScopeType, ViolationActionType } from "@prisma/client-contract";
import { PrismaService } from "../prisma/prisma.service";

function restrictionEndAt(now: Date, days: number): Date {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(now);
    const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    // endAt is exclusive, so access is restored at 00:00 VN after the final banned day.
    return new Date(Date.UTC(value("year"), value("month") - 1, value("day") + days) - 7 * 60 * 60 * 1000);
}

@Injectable()
export class CustomerViolationsService {
    private readonly logger = new Logger(CustomerViolationsService.name);
    constructor(
        private readonly prisma: PrismaService,
        @Inject("CATALOG_SERVICE") private readonly catalogClient: ClientProxy,
        @Inject("IDENTITY_SERVICE") private readonly identityClient: ClientProxy,
        @Inject("NOTIFICATION_SERVICE") private readonly notificationClient: ClientProxy,
        @Inject("BILLING_SERVICE") private readonly billingClient: ClientProxy,
        private readonly secureRpc: SecureRpcService,
        private readonly outboxService: OutboxService,
        private readonly idempotency: DomainIdempotencyService,
        @Optional() private readonly syncProducer?: ContractProjectionProducerService,
    ) { }

    private async dispatchNotificationOrDisputeCommand(
        commandType:
            | typeof CommandPatterns.DISPATCH_IN_APP_NOTIFICATION
            | typeof CommandPatterns.OPEN_DISPUTE_CONVERSATION
            | typeof CommandPatterns.CLOSE_DISPUTE_CONVERSATION,
        rpcCmd: string,
        aggregateId: string,
        payload: Record<string, any>,
        operationKey: string,
    ): Promise<any> {
        if (
            typeof (this.outboxService as any)?.enqueueCommand === "function" &&
            (this.prisma as any)?.outboxMessage?.create &&
            typeof (this.prisma as any)?.$transaction === "function"
        ) {
            await this.prisma.$transaction(async (tx: any) => {
                await this.outboxService.enqueueCommand(tx, {
                    commandId: randomUUID(),
                    commandType,
                    targetService: "notification-service",
                    idempotencyKey: deriveCommandIdempotencyKey({
                        operationScope: "CUST_VIOLATION_CMD_V1",
                        commandType,
                        actorId: "system",
                        tenantScope: DEFAULT_TENANT_SCOPE,
                        rawKey: operationKey,
                    }),
                    correlationId: randomUUID(),
                    aggregateType: "ViolationCase",
                    aggregateId,
                    payload,
                });
            });
            return { queued: true, commandType };
        }
        return this.secureRpc.send(this.notificationClient, { cmd: rpcCmd }, payload);
    }

    async getViolationRules() {
        const response = await this.prisma.violationRule.findMany({
            where: {
                AND: [{ targetType: "PROVIDER" }, { isActive: true }],
            },
            select: {
                id: true,
                name: true,
            },
        });

        return response;
    }

    async createViolationReport(data: {
        customerId: string;
        contractId: string;
        serviceId: string;
        violationRuleId: string;
        description: string;
        occurredAt: string;
        evidenceUrls?: string[];
        idempotencyKey: string;
    }) {
        const requestHash = createHash("sha256").update(canonicalJson({
            customerId: data.customerId,
            contractId: data.contractId,
            serviceId: data.serviceId,
            violationRuleId: data.violationRuleId,
            description: data.description,
            occurredAt: data.occurredAt,
            evidenceUrls: [...new Set(data.evidenceUrls ?? [])],
        })).digest("hex");
        const replay = await this.idempotency.replayExisting({
            prisma: this.prisma,
            scope: "contract.customer.violation-report.create.v1",
            actorId: data.customerId,
            key: data.idempotencyKey,
            requestHash,
        });
        if (replay) return replay.body;

        const contract = await this.prisma.contract.findFirst({
            where: {
                id: data.contractId,
                customerId: data.customerId,
                status: { in: ["ACTIVE", "EXPIRED"] },
            },
            select: {
                id: true,
                providerId: true,
                customerId: true,
                status: true,
                endDate: true,
                services: { select: { servicePriceId: true } },
            },
        });

        if (!contract) {
            throw new RpcException({
                statusCode: 403,
                message: "Chỉ được báo cáo vi phạm khi bạn có hợp đồng đang hoạt động.",
            });
        }

        if (contract.status === "EXPIRED") {
            const todayInVietnam = new Intl.DateTimeFormat("en-CA", {
                timeZone: "Asia/Ho_Chi_Minh",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
            }).format(new Date());
            const endDate = contract.endDate?.toISOString().slice(0, 10);
            const lastAllowedDate = endDate
                ? new Date(`${endDate}T00:00:00.000Z`)
                : null;
            lastAllowedDate?.setUTCDate(lastAllowedDate.getUTCDate() + 7);
            const lastAllowedDateText = lastAllowedDate?.toISOString().slice(0, 10);

            if (!endDate || todayInVietnam < endDate || todayInVietnam > lastAllowedDateText!) {
                throw new RpcException({
                    statusCode: 403,
                    message: "Chỉ được báo cáo vi phạm trong vòng 7 ngày sau ngày kết thúc hợp đồng.",
                });
            }
        }

        const servicePriceIds = [
            ...new Set(contract.services.map((item) => item.servicePriceId)),
        ];
        const priceDetails = servicePriceIds.length
            ? await this.secureRpc.send<any[]>(
                this.catalogClient,
                { cmd: CustomerPatterns.GET_SERVICE_PRICE_DETAILS },
                { servicePriceIds },
            )
            : [];
        const serviceBelongsToContract = priceDetails.some(
            (price) =>
                price.service?.id === data.serviceId &&
                price.service?.providerId === contract.providerId,
        );

        if (!serviceBelongsToContract) {
            throw new RpcException({
                statusCode: 403,
                message: "Dịch vụ này không thuộc hợp đồng đang hoạt động của bạn.",
            });
        }

        const rule = await this.prisma.violationRule.findFirst({
            where: {
                id: data.violationRuleId,
                targetType: "PROVIDER",
                isActive: true,
            },
            select: { id: true },
        });

        if (!rule) {
            throw new RpcException({
                statusCode: 400,
                message: "Loại vi phạm không hợp lệ hoặc đã ngừng sử dụng.",
            });
        }

        if (!data.description.trim()) {
            throw new RpcException({
                statusCode: 400,
                message: "Vui lòng nhập nội dung vi phạm.",
            });
        }

        const occurredAt = new Date(data.occurredAt);
        if (Number.isNaN(occurredAt.getTime()) || occurredAt > new Date()) {
            throw new RpcException({
                statusCode: 400,
                message: "Thời điểm xảy ra vi phạm không hợp lệ.",
            });
        }

        const evidenceUrls = [...new Set(data.evidenceUrls ?? [])];
        if (evidenceUrls.length > 5) {
            throw new RpcException({
                statusCode: 400,
                message: "Bạn chỉ được gửi tối đa 5 hình ảnh bằng chứng.",
            });
        }
        if (
            evidenceUrls.some((fileUrl) => {
                try {
                    return new URL(fileUrl).hostname !== "res.cloudinary.com";
                } catch {
                    return true;
                }
            })
        ) {
            throw new RpcException({
                statusCode: 400,
                message: "Ảnh bằng chứng phải được tải lên hệ thống trước khi gửi.",
            });
        }

        const result = await this.idempotency.executeShortAtomicTx({
            prisma: this.prisma,
            scope: "contract.customer.violation-report.create.v1",
            actorId: data.customerId,
            key: data.idempotencyKey,
            requestHash,
            ttlSeconds: 60 * 60 * 24,
            handler: async (tx) => {
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`violation-report:${contract.id}:${contract.customerId}`}, 0)) IS NULL AS "lockResult"`;

            const existingReport = await tx.violationCase.findFirst({
                where: {
                    contractId: contract.id,
                    reportedBy: contract.customerId,
                    status: "REPORTED",
                },
                select: { id: true },
            });

            if (existingReport) {
                throw new RpcException({
                    statusCode: 409,
                    message: "Hợp đồng này đang có báo cáo vi phạm chờ xử lý.",
                });
            }

            const violation = await tx.violationCase.create({
                data: {
                    violationRuleId: rule.id,
                    contractId: contract.id,
                    providerId: contract.providerId,
                    reportedBy: contract.customerId,
                    serviceId: data.serviceId,
                    status: "REPORTED",
                    description: data.description.trim(),
                    occurredAt,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                    evidence: {
                        create: evidenceUrls.map((fileUrl) => ({ fileUrl })),
                    },
                },
                include: { violationRule: true, evidence: true },
            });
            return { statusCode: 200, body: violation };
            },
        });

        return result.body;
    }

    async getViolationReports(data: {
        customerId: string;
        view?: string;
        status?: string;
    }) {
        const validStatuses = new Set(["REPORTED", "REJECTED", "RESOLVED", "CANCELLED"]);
        if (data.status && data.status !== "ALL" && !validStatuses.has(data.status)) {
            throw new RpcException({ statusCode: 400, message: "Trạng thái báo cáo không hợp lệ." });
        }
        const where: any = {
            OR: [
                { reportedBy: data.customerId },
                { contract: { is: { customerId: data.customerId } } },
            ],
        };

        if (data.view === "REPORTED_BY_ME") {
            where.reportedBy = data.customerId;
            delete where.OR;
        } else if (data.view === "REPORTED_AGAINST_ME") {
            where.reportedBy = { not: data.customerId };
            where.contract = { is: { customerId: data.customerId } };
            delete where.OR;
        } else if (data.view && data.view !== "ALL") {
            throw new RpcException({ statusCode: 400, message: "Bộ lọc báo cáo không hợp lệ." });
        }

        if (data.status && data.status !== "ALL") {
            where.status = data.status;
        }

        const cases = await this.prisma.violationCase.findMany({
            where,
            select: {
                id: true,
                violationRuleId: true,
                contractId: true,
                providerId: true,
                reportedBy: true,
                serviceId: true,
                status: true,
                description: true,
                occurredAt: true,
                isAutoGenerated: true,
                triggerExecutionId: true,
                aiAnalysisStatus: true,
                createdAt: true,
                updatedAt: true,
                violationRule: { select: { id: true, name: true, description: true, targetType: true } },
                contract: { select: { id: true, contractNumber: true, customerId: true, providerId: true } },
                evidence: { select: { id: true, fileUrl: true } },
                actions: { select: { id: true, actionType: true, reason: true, amount: true, createdAt: true } },
                appeals: { select: { id: true, appellantId: true, reason: true, status: true, resolutionNote: true, createdAt: true, reviewedAt: true } },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        });

        return cases.map((item) => this.toCustomerReport(item, data.customerId));
    }

    async getViolationReport(data: { customerId: string; violationCaseId: string }) {
        const item = await this.prisma.violationCase.findFirst({
            where: {
                id: data.violationCaseId,
                OR: [
                    { reportedBy: data.customerId },
                    { contract: { is: { customerId: data.customerId } } },
                ],
            },
            select: {
                id: true,
                violationRuleId: true,
                contractId: true,
                providerId: true,
                reportedBy: true,
                serviceId: true,
                status: true,
                description: true,
                occurredAt: true,
                isAutoGenerated: true,
                triggerExecutionId: true,
                aiAnalysisStatus: true,
                createdAt: true,
                updatedAt: true,
                violationRule: { select: { id: true, name: true, description: true, targetType: true } },
                contract: { select: { id: true, contractNumber: true, customerId: true, providerId: true } },
                evidence: { select: { id: true, fileUrl: true } },
                actions: { select: { id: true, actionType: true, reason: true, amount: true, createdAt: true } },
                appeals: { select: { id: true, appellantId: true, reason: true, status: true, resolutionNote: true, createdAt: true, reviewedAt: true } },
            },
        });

        if (!item) throw new RpcException({ statusCode: 404, message: "Không tìm thấy báo cáo vi phạm." });
        return this.toCustomerReport(item, data.customerId);
    }

    async cancelViolationReport(data: { customerId: string; violationCaseId: string; idempotencyKey: string }) {
        const requestHash = createHash("sha256").update(canonicalJson({ customerId: data.customerId, violationCaseId: data.violationCaseId })).digest("hex");
        const scope = "contract.customer.violation-report.cancel.v1";
        const replay = await this.idempotency.replayExisting({ prisma: this.prisma, scope, actorId: data.customerId, key: data.idempotencyKey, requestHash });
        if (replay) return replay.body;
        const item = await this.prisma.violationCase.findFirst({
            where: { id: data.violationCaseId, reportedBy: data.customerId },
            select: { id: true, status: true, contractId: true },
        });
        if (!item) throw new RpcException({ statusCode: 404, message: "Không tìm thấy báo cáo do bạn gửi." });

        const result = await this.idempotency.executeShortAtomicTx({
            prisma: this.prisma, scope, actorId: data.customerId, key: data.idempotencyKey, requestHash, ttlSeconds: 86400,
            handler: async (tx) => {
            if (item.status === "REPORTED") {
                const cancelled = await tx.violationCase.updateMany({
                    where: { id: item.id, reportedBy: data.customerId, status: "REPORTED" },
                    data: { status: "CANCELLED", updatedAt: new Date() },
                });
                if (cancelled.count !== 1) {
                    throw new RpcException({ statusCode: 409, message: "Báo cáo đã được xử lý nên không thể hủy." });
                }
                await tx.violationAppeal.updateMany({
                    where: { violationCaseId: item.id, status: AppealStatus.PENDING },
                    data: { status: AppealStatus.CANCELLED, updatedAt: new Date() },
                });
                await this.outboxService.publishLocal(tx, {
                    aggregateType: "ViolationCase",
                    aggregateId: item.id,
                    aggregateRevision: 1,
                    eventType: ViolationEventPatterns.CASE_RESOLVED,
                    payload: { violationCaseId: item.id, contractId: item.contractId, status: "CANCELLED" },
                });
            } else if (item.status !== "CANCELLED") {
            throw new RpcException({ statusCode: 409, message: "Chỉ có thể hủy báo cáo đang chờ xử lý." });
        }

            return { statusCode: 200, body: { success: true, status: "CANCELLED" } };
            },
        });
        return result.body;
    }

    async createViolationAppeal(data: {
        customerId: string;
        violationCaseId: string;
        reason: string;
        idempotencyKey: string;
    }) {
        const reason = data.reason?.trim();
        if (!reason || reason.length > 4000) {
            throw new RpcException({ statusCode: 400, message: "Lý do yêu cầu xem lại phải có từ 1 đến 4000 ký tự." });
        }

        const requestHash = createHash("sha256").update(canonicalJson({ customerId: data.customerId, violationCaseId: data.violationCaseId, reason })).digest("hex");
        const scope = "contract.customer.violation-appeal.create.v1";
        const replay = await this.idempotency.replayExisting({ prisma: this.prisma, scope, actorId: data.customerId, key: data.idempotencyKey, requestHash });
        if (replay) return replay.body;

        const violation = await this.prisma.violationCase.findFirst({
            where: {
                id: data.violationCaseId,
                reportedBy: { not: data.customerId },
                contract: { is: { customerId: data.customerId } },
                violationRule: { is: { targetType: { in: ["CUSTOMER", "BOTH"] } } },
            },
            include: {
                contract: { select: { id: true, customerId: true, providerId: true } },
            },
        });
        if (!violation) {
            throw new RpcException({ statusCode: 404, message: "Không tìm thấy báo cáo bạn có thể yêu cầu xem lại." });
        }

        if (violation.status !== "REPORTED") {
            throw new RpcException({ statusCode: 409, message: "Chỉ có thể yêu cầu không đồng ý khi báo cáo chưa được xử lý." });
        }

        const result = await this.idempotency.executeShortAtomicTx({
            prisma: this.prisma, scope, actorId: data.customerId, key: data.idempotencyKey, requestHash, ttlSeconds: 86400,
            handler: async (tx) => {
            const currentCase = await tx.violationCase.findFirst({
                where: {
                    id: violation.id,
                    reportedBy: { not: data.customerId },
                    contract: { is: { customerId: data.customerId } },
                    status: "REPORTED",
                },
                select: { id: true, status: true },
            });
            if (!currentCase) {
                throw new RpcException({ statusCode: 409, message: "Báo cáo đã được xử lý; không thể yêu cầu mở tranh chấp." });
            }

            const existing = await tx.violationAppeal.findFirst({
                where: {
                    violationCaseId: violation.id,
                    appellantId: data.customerId,
                    status: { in: [AppealStatus.PENDING, AppealStatus.APPROVED] },
                },
            });
            if (existing) return { statusCode: 200, body: { success: true, appeal: existing, conversation: null } };

            const now = new Date();
            const appeal = await tx.violationAppeal.create({
                data: {
                    violationCaseId: violation.id,
                    appellantId: data.customerId,
                    reason,
                    status: AppealStatus.PENDING,
                    createdAt: now,
                    updatedAt: now,
                },
            });
            return { statusCode: 200, body: { success: true, appeal, conversation: null } };
            },
        });
        return result.body;
    }

    async listAdminViolationAppeals() {
        const appeals = await this.prisma.violationAppeal.findMany({
            where: { status: { in: [AppealStatus.PENDING, AppealStatus.APPROVED, AppealStatus.REJECTED] } },
            include: {
                violationCase: {
                    select: {
                        id: true,
                        violationRuleId: true,
                        contractId: true,
                        providerId: true,
                        reportedBy: true,
                        serviceId: true,
                        status: true,
                        description: true,
                        occurredAt: true,
                        isAutoGenerated: true,
                        triggerExecutionId: true,
                        aiAnalysisStatus: true,
                        createdAt: true,
                        updatedAt: true,
                        violationRule: { select: { name: true, targetType: true } },
                        contract: { select: { contractNumber: true, customerId: true, providerId: true } },
                        evidence: { select: { id: true, fileUrl: true } },
                    },
                },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        });
        const providerIds = [...new Set(appeals.map((appeal) => appeal.violationCase.contract.providerId))];
        const providerProfiles = await Promise.all(providerIds.map((providerId) => this.secureRpc.send<any>(
            this.identityClient,
            { cmd: ProviderIdentityPatterns.GET_BY_ID },
            providerId,
        )));
        const providerIdentityByProviderId = new Map(providerProfiles.filter((provider) => provider?.identityId).map((provider) => [provider.id, provider.identityId]));
        const ids = [...new Set(appeals.flatMap((appeal) => [
            appeal.violationCase.reportedBy,
            appeal.appellantId,
            appeal.violationCase.contract.customerId,
            providerIdentityByProviderId.get(appeal.violationCase.contract.providerId),
        ]).filter((id): id is string => Boolean(id)))];
        const [names, identities] = ids.length ? await Promise.all([
            this.secureRpc.send<Record<string, string>>(
                this.identityClient,
                { cmd: CustomerPatterns.GET_CONVERSATION_MEMBER_NAMES },
                {
                    identityIds: ids,
                    providerIdentityIds: providerProfiles
                        .map((provider) => provider?.identityId)
                        .filter((id): id is string => Boolean(id)),
                },
            ),
            this.secureRpc.send<Array<{ id: string; email: string }>>(
                this.identityClient,
                { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH },
                { identityIds: ids },
            ),
        ]) : [{}, [] as Array<{ id: string; email: string }>];
        const emails = new Map(identities.map((identity) => [identity.id, identity.email]));
        return appeals.map((appeal) => ({
            ...appeal,
            reporterName: names?.[appeal.violationCase.reportedBy] ?? "Người báo cáo",
            appellantName: names?.[appeal.appellantId] ?? "Người yêu cầu",
            reporterEmail: emails.get(appeal.violationCase.reportedBy) ?? null,
            appellantEmail: emails.get(appeal.appellantId) ?? null,
            reporterRole: appeal.violationCase.reportedBy === appeal.violationCase.contract.customerId ? "CUSTOMER" : "PROVIDER",
            appellantRole: appeal.appellantId === appeal.violationCase.contract.customerId ? "CUSTOMER" : "PROVIDER",
            customerEmail: emails.get(appeal.violationCase.contract.customerId) ?? null,
            providerEmail: emails.get(providerIdentityByProviderId.get(appeal.violationCase.contract.providerId)) ?? null,
        }));
    }

    private async getAdminDisputeCase(violationCaseId: string, allowFinalized = false) {
        const item = await this.prisma.violationCase.findUnique({
            where: { id: violationCaseId },
            include: {
                violationRule: { select: { id: true, name: true, description: true, targetType: true } },
                contract: { select: { id: true, contractNumber: true, customerId: true, providerId: true, status: true, roomId: true, revision: true } },
                appeals: { where: { status: AppealStatus.APPROVED }, orderBy: [{ reviewedAt: "desc" }, { createdAt: "desc" }] },
            },
        });
        if (!item) throw new RpcException({ statusCode: 404, message: "Không tìm thấy báo cáo vi phạm." });
        if (!item.appeals.length) throw new RpcException({ statusCode: 409, message: "Báo cáo chưa có yêu cầu tranh chấp được admin duyệt." });
        const isFinalized = Boolean(item.appeals[0]?.finding || item.appeals[0]?.resolutionNote);
        if (item.status !== "REPORTED" && !(allowFinalized && isFinalized)) {
            throw new RpcException({ statusCode: 409, message: "Báo cáo đã được xử lý; không thể giải quyết tranh chấp này." });
        }
        return item;
    }

    async getAdminDisputeResolution(violationCaseId: string) {
        const item = await this.getAdminDisputeCase(violationCaseId, true);
        const paidInvoices = await this.secureRpc.send<any[]>(
            this.billingClient,
            { cmd: ProviderBillingPatterns.ADMIN_PAID_INVOICES_BY_CONTRACT },
            { contractId: item.contractId },
        );
        return {
            violationCase: {
                id: item.id,
                serviceId: item.serviceId,
                status: item.status,
                description: item.description,
                violationRule: item.violationRule,
                contract: item.contract,
            },
            approvedAppeal: item.appeals[0],
            refundBasis: {
                invoices: paidInvoices,
            },
            actionOptions: Object.values(ViolationActionType),
            accused: item.appeals[0]?.liablePartyType === "CUSTOMER"
                ? { role: "CUSTOMER", userId: item.contract.customerId }
                : item.appeals[0]?.liablePartyType === "PROVIDER"
                    ? { role: "PROVIDER", userId: item.contract.providerId }
                    : null,
            isFinalized: Boolean(item.appeals[0]?.finding || item.appeals[0]?.resolutionNote),
            finding: item.appeals[0]?.finding ?? null,
            liablePartyType: item.appeals[0]?.liablePartyType ?? null,
            finalResolution: item.appeals[0]?.resolutionNote ?? null,
        };
    }

    async resolveAdminDispute(data: {
        violationCaseId: string;
        adminId: string;
        actionType?: string;
        finding?: "VIOLATION_CONFIRMED" | "NO_VIOLATION";
        liablePartyType?: "CUSTOMER" | "PROVIDER";
        reason: string;
        amount?: number;
        invoiceId?: string;
        refundMode?: "PERCENTAGE" | "AMOUNT";
        ratePercent?: number;
        createRestriction?: boolean;
        restrictionScopeType?: RestrictionScopeType;
        restrictionDays?: number;
        terminateContract?: boolean;
    }) {
        const reason = data.reason?.trim();
        if (!reason || reason.length > 4000) {
            throw new RpcException({ statusCode: 400, message: "Vui lòng nhập căn cứ kết luận tranh chấp, tối đa 4000 ký tự." });
        }
        if (!data.actionType && !data.finding) {
            throw new RpcException({ statusCode: 400, message: "Vui lòng chọn giải pháp hoặc kết luận tranh chấp." });
        }

        const item = await this.getAdminDisputeCase(data.violationCaseId);
        const expectedLiableParty = data.liablePartyType ??
            (item.violationRule.targetType === "CUSTOMER" || item.violationRule.targetType === "PROVIDER"
                ? item.violationRule.targetType
                : undefined);
        // A provider penalty is represented as a refund to the customer, never a customer invoice.
        const isProviderFine = data.actionType === ViolationActionType.FINE && expectedLiableParty === "PROVIDER";
        const restrictionDays = Math.floor(data.restrictionDays ?? 30);
        if ((data.actionType === ViolationActionType.RESTRICT || data.createRestriction) &&
            (!Number.isFinite(restrictionDays) || restrictionDays < 1 || restrictionDays > 365)) {
            throw new RpcException({ statusCode: 400, message: "Thời hạn cấm phải từ 1 đến 365 ngày." });
        }

        // Nhánh 1: Xử lý trực tiếp giải pháp trong chat (AI Copilot / AdminDisputeResolutionPanel)
        if (data.actionType) {
            const validActions = Object.values(ViolationActionType) as string[];
            if (!validActions.includes(data.actionType)) {
                throw new RpcException({ statusCode: 400, message: "Giải pháp xử lý tranh chấp không hợp lệ." });
            }
            if (item.appeals[0]?.finding || item.appeals[0]?.resolutionNote) {
                throw new RpcException({ statusCode: 409, message: "Tranh chấp này đã được admin chốt giải pháp." });
            }
            if (data.actionType === ViolationActionType.FINE && !isProviderFine &&
                (data.amount === undefined || !Number.isFinite(data.amount) || data.amount <= 0)) {
                throw new RpcException({ statusCode: 400, message: "Giải pháp phạt tiền cần số tiền lớn hơn 0." });
            }
            let refundAmount: number | undefined;
            if (data.actionType === ViolationActionType.REFUND || isProviderFine) {
                if (!data.invoiceId || !data.refundMode) {
                    throw new RpcException({ statusCode: 400, message: "Hoàn tiền cần chọn hóa đơn và cách tính." });
                }
                const eligibleInvoices = await this.secureRpc.send<any[]>(
                    this.billingClient,
                    { cmd: ProviderBillingPatterns.ADMIN_PAID_INVOICES_BY_CONTRACT },
                    { contractId: item.contractId },
                );
                const selectedInvoice = eligibleInvoices.find((invoice) => invoice.id === data.invoiceId);
                if (!selectedInvoice) {
                    throw new RpcException({ statusCode: 400, message: "Hóa đơn đã chọn không thuộc hợp đồng hoặc không còn khoản thu có thể hoàn." });
                }
                if (data.refundMode === "PERCENTAGE") {
                    if (!Number.isFinite(data.ratePercent) || data.ratePercent! <= 0 || data.ratePercent! > 100) {
                        throw new RpcException({ statusCode: 400, message: "Tỷ lệ hoàn phải từ 0,01% đến 100%." });
                    }
                    const paidAmount = Number(selectedInvoice.paidAmount);
                    if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
                        throw new RpcException({ statusCode: 409, message: "Không xác định được số tiền đã thu của hóa đơn đã chọn." });
                    }
                    refundAmount = Math.round(paidAmount * data.ratePercent! / 100);
                } else {
                    refundAmount = data.amount;
                    if (!Number.isSafeInteger(refundAmount) || refundAmount! <= 0) {
                        throw new RpcException({ statusCode: 400, message: "Số tiền hoàn phải là số nguyên lớn hơn 0." });
                    }
                }
                if (!refundAmount || !Number.isSafeInteger(refundAmount) || refundAmount <= 0) {
                    throw new RpcException({ statusCode: 400, message: "Số tiền hoàn tính được phải lớn hơn 0." });
                }
                if (refundAmount > Number(selectedInvoice.availableRefundAmount)) {
                    throw new RpcException({
                        statusCode: 400,
                        message: `Số tiền hoàn (${refundAmount.toLocaleString("vi-VN")} ₫) vượt quá số tiền còn có thể hoàn của hóa đơn (${Number(selectedInvoice.availableRefundAmount).toLocaleString("vi-VN")} ₫).`,
                    });
                }
            }
            if ((data.actionType === ViolationActionType.TERMINATE_CONTRACT || data.terminateContract) && item.contract.status !== "ACTIVE") {
                throw new RpcException({ statusCode: 409, message: "Chỉ có thể chấm dứt hợp đồng đang hoạt động." });
            }

            const now = new Date();
            const actionType = isProviderFine ? ViolationActionType.REFUND : data.actionType as ViolationActionType;
            const resolvedFinding = data.finding ?? (actionType === ViolationActionType.NO_ACTION ? "NO_VIOLATION" : "VIOLATION_CONFIRMED");
            const ruleTarget = item.violationRule.targetType;
            const resolvedLiableParty = resolvedFinding === "NO_VIOLATION"
                ? null
                : (data.liablePartyType ?? (ruleTarget === "CUSTOMER" || ruleTarget === "PROVIDER" ? ruleTarget : null));
            if (resolvedFinding === "VIOLATION_CONFIRMED" && !resolvedLiableParty) {
                throw new RpcException({ statusCode: 400, message: "Hãy chọn khách hàng hoặc nhà cung cấp là bên chịu trách nhiệm." });
            }
            if ((ruleTarget === "CUSTOMER" || ruleTarget === "PROVIDER") &&
                resolvedLiableParty && resolvedLiableParty !== ruleTarget) {
                throw new RpcException({ statusCode: 400, message: "Bên chịu trách nhiệm không khớp với đối tượng của loại vi phạm." });
            }
            if (actionType === ViolationActionType.FINE && resolvedLiableParty !== "CUSTOMER") {
                throw new RpcException({
                    statusCode: 409,
                    message: resolvedLiableParty === "PROVIDER"
                        ? "Billing hiện chỉ hỗ trợ hóa đơn phạt khách hàng. Không thể lập hóa đơn phạt provider để tránh thu nhầm khách hàng."
                        : "Chưa xác định được bên chịu phạt. Hãy kết luận rõ đối tượng vi phạm trước khi lập hóa đơn.",
                });
            }
            if (actionType !== ViolationActionType.NO_ACTION && resolvedFinding === "NO_VIOLATION") {
                throw new RpcException({ statusCode: 400, message: "Không thể áp dụng chế tài khi kết luận không có vi phạm." });
            }

            const result = await this.prisma.$transaction(async (tx) => {
                const latest = await tx.violationCase.findUnique({
                    where: { id: item.id },
                    include: {
                        appeals: {
                            where: { status: AppealStatus.APPROVED },
                            orderBy: { reviewedAt: "desc" },
                            take: 1,
                        },
                    },
                });
                if (!latest || latest.status !== "REPORTED" || !latest.appeals.length) {
                    throw new RpcException({ statusCode: 409, message: "Báo cáo đã được xử lý hoặc tranh chấp không còn được duyệt." });
                }
                if (latest.appeals[0].finding || latest.appeals[0].resolutionNote) {
                    throw new RpcException({ statusCode: 409, message: "Tranh chấp vừa được admin khác chốt giải pháp." });
                }

                const action = await tx.violationAction.create({
                    data: {
                        violationCaseId: item.id,
                        performedBy: data.adminId,
                        actionType,
                        reason,
                        amount: actionType === ViolationActionType.FINE
                            ? new Prisma.Decimal(data.amount!)
                            : actionType === ViolationActionType.REFUND
                                ? new Prisma.Decimal(refundAmount!)
                                : null,
                        invoiceId: actionType === ViolationActionType.REFUND ? data.invoiceId : null,
                        ratePercent: actionType === ViolationActionType.REFUND && data.refundMode === "PERCENTAGE"
                            ? new Prisma.Decimal(data.ratePercent!)
                            : null,
                        ...(resolvedLiableParty ? { liablePartyType: resolvedLiableParty } : {}),
                        createdAt: now,
                    },
                });

                if (actionType === ViolationActionType.REFUND) {
                    await this.outboxService.publishLocal(tx, {
                        aggregateType: "ViolationCase",
                        aggregateId: item.id,
                        aggregateRevision: 1,
                        eventType: BillingEventPatterns.VIOLATION_REFUND_APPROVED,
                        payload: {
                            violationCaseId: item.id,
                            invoiceId: data.invoiceId,
                            contractId: item.contractId,
                            providerId: item.providerId,
                            customerId: item.contract.customerId,
                            adminId: data.adminId,
                            ...(data.refundMode === "PERCENTAGE"
                                ? { ratePercent: data.ratePercent }
                                : {}),
                            refundAmount,
                            refundMode: data.refundMode,
                            reason,
                        },
                    });
                }

                if (actionType === ViolationActionType.FINE) {
                    await this.outboxService.publishLocal(tx, {
                        aggregateType: "ViolationCase",
                        aggregateId: item.id,
                        aggregateRevision: 1,
                        eventType: ViolationEventPatterns.FINE_IMPOSED,
                        payload: {
                            violationCaseId: item.id,
                            contractId: item.contractId,
                            providerId: item.providerId,
                            customerId: item.contract.customerId,
                            liablePartyType: resolvedLiableParty,
                            liablePartyId: item.contract.customerId,
                            fineAmount: Number(data.amount),
                            reason,
                        },
                    });
                }

                if (actionType === ViolationActionType.TERMINATE_CONTRACT || data.terminateContract) {
                    const contract = await tx.contract.update({
                        where: { id: item.contractId },
                        data: { status: "TERMINATED", updatedAt: now, revision: { increment: 1 } },
                    });
                    await this.outboxService.publishLocal(tx, {
                        aggregateType: "Contract",
                        aggregateId: contract.id,
                        aggregateRevision: contract.revision,
                        eventType: ContractEventPatterns.TERMINATED,
                        payload: {
                            contractId: contract.id,
                            contractNumber: contract.contractNumber,
                            providerId: item.providerId,
                            customerId: item.contract.customerId,
                            roomId: contract.roomId,
                            reason,
                            violationCaseId: item.id,
                        },
                    });
                }

                if (actionType === ViolationActionType.RESTRICT || data.createRestriction) {
                    const scopeType = data.restrictionScopeType ?? RestrictionScopeType.PROVIDER;
                    if (scopeType === RestrictionScopeType.SERVICE && !item.serviceId) {
                        throw new RpcException({ statusCode: 400, message: "Không thể hạn chế theo dịch vụ vì báo cáo không gắn với dịch vụ cụ thể." });
                    }

                    const createdRestriction = await tx.restriction.create({
                        data: {
                            violationActionId: action.id,
                            providerId: resolvedLiableParty === "PROVIDER" ? item.providerId :
                                scopeType === RestrictionScopeType.PROVIDER ? item.providerId : null,
                            customerId: resolvedLiableParty === "CUSTOMER" ? item.contract.customerId : null,
                            serviceId: scopeType === RestrictionScopeType.SERVICE ? item.serviceId : null,
                            scopeType,
                            reason,
                            startAt: now,
                            endAt: restrictionEndAt(now, restrictionDays),
                            createdBy: data.adminId,
                            createdAt: now,
                            updatedAt: now,
                        },
                    });
                    if (this.syncProducer && createdRestriction) {
                        await this.syncProducer.enqueueRestrictionSynced(tx, createdRestriction);
                    }
                    if (
                        resolvedLiableParty === "PROVIDER" &&
                        (scopeType === RestrictionScopeType.PLATFORM || scopeType === RestrictionScopeType.PROVIDER)
                    ) {
                        await this.outboxService.publishLocal(tx, {
                            aggregateType: "ViolationCase",
                            aggregateId: item.id,
                            aggregateRevision: 1,
                            eventType: ComplianceEventPatterns.PROVIDER_LOCK_APPROVED,
                            payload: {
                                decisionId: action.id,
                                approvedBy: data.adminId,
                                approvedAt: now.toISOString(),
                                contractId: item.contractId,
                                providerId: item.providerId,
                                violationCaseId: item.id,
                                restrictionId: createdRestriction.id,
                                reason,
                            },
                        });
                    }
                }

                const nextStatus = actionType === ViolationActionType.NO_ACTION ? "REJECTED" : "RESOLVED";

                // Closed-Loop Learning: Compare Admin decision against AI Dossier proposal
                let nextAiDossierData: Record<string, any> | undefined;
                let nextAiStatus: string | undefined;
                if (latest.aiDossier && typeof latest.aiDossier === "object") {
                    const dossierObj = { ...(latest.aiDossier as Record<string, any>) };
                    const proposed = dossierObj.settlement?.proposedByAi;
                    const finalAmount = actionType === ViolationActionType.FINE ? Number(data.amount ?? 0) : null;
                    const proposedAmount = proposed?.suggestedPenaltyAmount !== undefined && proposed?.suggestedPenaltyAmount !== null
                        ? Number(proposed.suggestedPenaltyAmount)
                        : null;

                    const isSameAction = proposed?.suggestedActionType === actionType;
                    const isSameAmount =
                        actionType !== ViolationActionType.FINE ||
                        (finalAmount !== null && proposedAmount !== null && Math.abs(finalAmount - proposedAmount) < 1);
                    const humanDecisionStatus = isSameAction && isSameAmount ? "HUMAN_ACCEPTED" : "HUMAN_MODIFIED";

                    dossierObj.dossierStatus = humanDecisionStatus;
                    dossierObj.aiAnalysisStatus = humanDecisionStatus;
                    dossierObj.settlement = {
                        ...(dossierObj.settlement || {}),
                        humanOverride: {
                            finalActionType: actionType,
                            finalPenaltyAmount: finalAmount,
                            overrideReason: reason,
                            reviewedBy: data.adminId,
                            reviewedAt: now.toISOString(),
                        },
                    };
                    nextAiDossierData = dossierObj;
                    nextAiStatus = humanDecisionStatus;
                }

                await tx.violationCase.update({
                    where: { id: item.id },
                    data: {
                        status: nextStatus,
                        updatedAt: now,
                        ...(nextAiDossierData
                            ? {
                                aiDossier: nextAiDossierData as Prisma.InputJsonValue,
                                aiAnalysisStatus: nextAiStatus,
                                aiDossierUpdatedAt: now,
                            }
                            : {}),
                    },
                });

                // Closed-loop learning: store permanently scrubbed precedent when HUMAN_ACCEPTED & no active LegalHold
                if (nextAiStatus === "HUMAN_ACCEPTED" && typeof (tx as any).legalHold?.count === "function" && typeof (tx as any).documentVector?.createMany === "function") {
                    const activeHolds = await (tx as any).legalHold.count({
                        where: {
                            status: "ACTIVE",
                            OR: [{ contractId: item.contractId }, { violationCaseId: item.id }],
                        },
                    });
                    if (activeHolds === 0) {
                        const fineAmountForPrecedent = actionType === ViolationActionType.FINE ? Number(data.amount ?? 0) : null;
                        const scrubbedPrecedent = scrubPiiPermanently(
                            `Quy tắc: ${item.violationRule?.name || "OTHER"}. Mô tả: ${item.description}. Quyết định: ${actionType}${fineAmountForPrecedent ? ` (${fineAmountForPrecedent} VNĐ)` : ""}. Lý do: ${reason}`,
                        );
                        await (tx as any).documentVector.createMany({
                            data: [
                                {
                                    docType: "FEW_SHOT_DISPUTE",
                                    refId: item.violationRule?.id || item.violationRuleId,
                                    providerId: null,
                                    customerId: null,
                                    revision: 1,
                                    chunkKey: `PRECEDENT_${item.id.slice(0, 8)}`,
                                    normalizedKey: `precedent_${item.id.slice(0, 8)}`,
                                    contentChunk: scrubbedPrecedent,
                                    normalizedChunk: scrubbedPrecedent.toLowerCase(),
                                },
                            ],
                            skipDuplicates: true,
                        });
                    }
                }
                await tx.violationAppeal.update({
                    where: { id: latest.appeals[0].id },
                    data: {
                        finding: resolvedFinding,
                        liablePartyType: resolvedLiableParty,
                        resolutionNote: reason,
                        updatedAt: now,
                    },
                });
                return { action, status: nextStatus, finding: resolvedFinding, liablePartyType: resolvedLiableParty };
            }, { isolationLevel: "Serializable" });

            let conversationClosed = true;
            try {
                await this.dispatchNotificationOrDisputeCommand(
                    CommandPatterns.CLOSE_DISPUTE_CONVERSATION,
                    NotificationPatterns.CLOSE_DISPUTE_CONVERSATION,
                    item.id,
                    { violationCaseId: item.id },
                    `close-dispute-res:${item.id}`,
                );
            } catch (error: any) {
                conversationClosed = false;
                this.logger.warn("Không thể đóng nhóm tranh chấp " + item.id + ": " + (error?.message || error));
            }
            return { success: true, ...result, conversationClosed };
        }

        // Nhánh 2: Admin chốt kết luận sự thật từ trang Quản lý tranh chấp (sau đó sang ViolationManagement để áp dụng chế tài)
        if (!["VIOLATION_CONFIRMED", "NO_VIOLATION"].includes(data.finding!)) {
            throw new RpcException({ statusCode: 400, message: "Kết luận tranh chấp không hợp lệ." });
        }

        const ruleTarget = item.violationRule.targetType;
        const liablePartyType = data.finding === "NO_VIOLATION"
            ? null
            : ruleTarget === "BOTH"
                ? data.liablePartyType
                : ruleTarget;
        if (data.finding === "VIOLATION_CONFIRMED" && !liablePartyType) {
            throw new RpcException({ statusCode: 400, message: "Chọn bên chịu trách nhiệm theo kết luận tranh chấp." });
        }

        const now = new Date();
        const result = await this.prisma.$transaction(async (tx) => {
            const latest = await tx.violationCase.findUnique({
                where: { id: item.id },
                include: {
                    appeals: {
                        where: { status: AppealStatus.APPROVED },
                        orderBy: { reviewedAt: "desc" },
                        take: 1,
                    },
                },
            });
            if (!latest || latest.status !== "REPORTED" || !latest.appeals.length) {
                throw new RpcException({ statusCode: 409, message: "Báo cáo đã được xử lý hoặc tranh chấp không còn được duyệt." });
            }
            if (latest.appeals[0].finding || latest.appeals[0].resolutionNote) {
                throw new RpcException({ statusCode: 409, message: "Tranh chấp vừa được admin khác chốt giải pháp." });
            }

            const nextStatus = data.finding === "NO_VIOLATION" ? "REJECTED" : "REPORTED";
            await tx.violationCase.update({
                where: { id: item.id },
                data: { status: nextStatus, updatedAt: now },
            });
            await tx.violationAppeal.update({
                where: { id: latest.appeals[0].id },
                data: { finding: data.finding, liablePartyType, resolutionNote: reason, updatedAt: now },
            });
            return { finding: data.finding, liablePartyType, status: nextStatus };
        }, { isolationLevel: "Serializable" });

        let conversationClosed = true;
        try {
            await this.dispatchNotificationOrDisputeCommand(
                CommandPatterns.CLOSE_DISPUTE_CONVERSATION,
                NotificationPatterns.CLOSE_DISPUTE_CONVERSATION,
                item.id,
                { violationCaseId: item.id },
                `close-dispute-finding:${item.id}`,
            );
        } catch (error: any) {
            conversationClosed = false;
            this.logger.warn("Không thể đóng nhóm tranh chấp " + item.id + ": " + (error?.message || error));
        }
        return { success: true, ...result, conversationClosed };
    }
    async reviewAdminViolationAppeal(data: { appealId: string; adminId: string; decision: "APPROVED" | "REJECTED"; resolutionNote?: string }) {
        const resolutionNote = data.resolutionNote?.trim() ?? "";
        if (data.decision === "REJECTED" && !resolutionNote) {
            throw new RpcException({ statusCode: 400, message: "Vui lòng nhập lý do từ chối yêu cầu." });
        }
        if (resolutionNote.length > 4000) {
            throw new RpcException({ statusCode: 400, message: "Lý do phản hồi không được vượt quá 4000 ký tự." });
        }
        const appeal = await this.prisma.violationAppeal.findUnique({
            where: { id: data.appealId },
            include: { violationCase: { include: { contract: { select: { providerId: true } } } } },
        });
        if (!appeal) throw new RpcException({ statusCode: 404, message: "Không tìm thấy yêu cầu tranh chấp." });
        if (appeal.status !== AppealStatus.PENDING) {
            if (appeal.status === AppealStatus.APPROVED && data.decision === "APPROVED") return { success: true, appeal, conversation: await this.openApprovedDispute(appeal, data.adminId) };
            if (appeal.status === AppealStatus.REJECTED && data.decision === "REJECTED") {
                await this.notifyAppealRejected(appeal.appellantId, appeal.resolutionNote ?? resolutionNote);
                return { success: true, appeal, conversation: null };
            }
            throw new RpcException({ statusCode: 409, message: "Yêu cầu này đã được admin xử lý." });
        }

        if (data.decision === "APPROVED" && appeal.violationCase.status !== "REPORTED") {
            const now = new Date();
            const resolutionNote = "Báo cáo đã được xử lý trước khi admin duyệt mở tranh chấp.";
            const result = await this.prisma.violationAppeal.updateMany({
                where: { id: appeal.id, status: AppealStatus.PENDING },
                data: { status: AppealStatus.REJECTED, reviewedBy: data.adminId, reviewedAt: now, resolutionNote, updatedAt: now },
            });
            if (result.count !== 1) throw new RpcException({ statusCode: 409, message: "Yêu cầu vừa được xử lý bởi admin khác." });
            await this.notifyAppealRejected(appeal.appellantId, resolutionNote);
            return { success: true, appeal: await this.prisma.violationAppeal.findUnique({ where: { id: appeal.id } }), conversation: null };
        }

        const now = new Date();
        const updated = await this.prisma.$transaction(async (tx) => {
            const result = await tx.violationAppeal.updateMany({
                where: {
                    id: appeal.id,
                    status: AppealStatus.PENDING,
                    ...(data.decision === "APPROVED" ? { violationCase: { is: { status: "REPORTED" } } } : {}),
                },
                data: { status: data.decision, reviewedBy: data.adminId, reviewedAt: now, resolutionNote: data.decision === "REJECTED" ? resolutionNote : null, updatedAt: now },
            });
            if (result.count !== 1) throw new RpcException({ statusCode: 409, message: "Yêu cầu vừa được xử lý bởi admin khác." });
            return tx.violationAppeal.findUnique({ where: { id: appeal.id } });
        });

        if (data.decision === "REJECTED") {
            await this.notifyAppealRejected(appeal.appellantId, resolutionNote);
            return { success: true, appeal: updated, conversation: null };
        }

        const conversation = await this.openApprovedDispute(appeal, data.adminId);
        return { success: true, appeal: updated, conversation };
    }

    private notifyAppealRejected(userId: string, resolutionNote: string) {
        return this.dispatchNotificationOrDisputeCommand(
            CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
            NotificationPatterns.CREATE_IN_APP,
            userId,
            {
                userId,
                title: "Yêu cầu giải quyết tranh chấp bị từ chối",
                content: `Admin đã từ chối yêu cầu không đồng ý của bạn. Lý do: ${resolutionNote}`,
            },
            `appeal-rejected:${userId}:${resolutionNote.slice(0, 32)}`,
        );
    }

    private async openApprovedDispute(appeal: any, adminId: string) {
        const violationCase = await this.prisma.violationCase.findFirst({
            where: { id: appeal.violationCaseId, status: "REPORTED" },
            select: { id: true },
        });
        if (!violationCase) {
            throw new RpcException({ statusCode: 409, message: "Báo cáo đã được xử lý; không thể mở nhóm tranh chấp." });
        }
        const provider = await this.secureRpc.send<any>(this.identityClient, { cmd: ProviderIdentityPatterns.GET_BY_ID }, appeal.violationCase.contract.providerId);
        if (!provider?.identityId) throw new RpcException({ statusCode: 503, message: "Không xác định được tài khoản nhà cung cấp để mở nhóm tranh chấp." });
        const reporterUserId = appeal.violationCase.reportedBy;
        const reportedUserId = appeal.appellantId;
        const [names] = await Promise.all([
            this.secureRpc.send<Record<string, string>>(
                this.identityClient,
                { cmd: CustomerPatterns.GET_CONVERSATION_MEMBER_NAMES },
                {
                    identityIds: [reporterUserId, reportedUserId],
                    providerIdentityIds: [provider.identityId],
                },
            ),
        ]);
        const reporterRole = reporterUserId === provider.identityId ? "PROVIDER" : "CUSTOMER";
        const reportedRole = reportedUserId === provider.identityId ? "PROVIDER" : "CUSTOMER";
        return this.dispatchNotificationOrDisputeCommand(
            CommandPatterns.OPEN_DISPUTE_CONVERSATION,
            NotificationPatterns.OPEN_DISPUTE_CONVERSATION,
            appeal.violationCaseId,
            {
                violationCaseId: appeal.violationCaseId,
                createdByUserId: adminId,
                adminUserId: adminId,
                reporterUserId,
                reportedUserId,
                reporterRole,
                reportedRole,
                reporterName: names?.[reporterUserId] ?? "Người báo cáo",
                reportedName: names?.[reportedUserId] ?? "Người bị báo cáo",
            },
            `open-dispute:${appeal.violationCaseId}:${appeal.id}`,
        );
    }

    private toCustomerReport(item: any, customerId: string) {
        const reportedByMe = item.reportedBy === customerId;
        const myAppeals = item.appeals?.filter((appeal: any) => appeal.appellantId === customerId) ?? [];
        const pendingAppeal = myAppeals.some((appeal: any) => [AppealStatus.PENDING, AppealStatus.APPROVED].includes(appeal.status));
        return {
            id: item.id,
            contractId: item.contractId,
            contractNumber: item.contract?.contractNumber ?? null,
            serviceId: item.serviceId,
            violationRule: item.violationRule,
            description: item.description,
            occurredAt: item.occurredAt,
            status: item.status,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            reportView: reportedByMe ? "REPORTED_BY_ME" : "REPORTED_AGAINST_ME",
            canCancel: reportedByMe && item.status === "REPORTED",
            canRequestReview: !reportedByMe && item.status === "REPORTED" && !pendingAppeal,
            appealDeadlineAt: null,
            evidence: item.evidence,
            actions: item.actions,
            appeals: item.appeals?.map(({ appellantId, ...appeal }: any) => ({
                ...appeal,
                isMyAppeal: appellantId === customerId,
            })) ?? [],
        };
    }
}
