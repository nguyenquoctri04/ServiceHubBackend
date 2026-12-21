import { Prisma, ServiceReportStatus, ServiceReportType, ServiceStatus } from "@prisma/client-catalog";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { randomUUID } from "crypto";
import { RpcException } from "@nestjs/microservices";
import { PrismaService } from "../prisma/prisma.service";
import {
    MarketplaceServiceDto,
    MarketplaceServicesQueryDto,
    MarketplaceServicesResponseDto,
    MarketplaceSortBy,
    ServiceDetailData,
    ServiceDetailProvider,
} from "@app/common/dto/customer/catalog";
import { Provider } from "../categories/types/customer.categories.type";
import { ClientProxy } from "@nestjs/microservices";
import {
    CatalogSyncEventPatterns,
    hasActiveProjectionRoute,
    OutboxService,
    SecureRpcService,
} from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { ConfigService } from "@nestjs/config";
import { pickCoverImageUrl } from "./service-media.util";
import {
    CATALOG_PROJECTION_NAMES,
    CatalogProjectionService,
} from "../projections/catalog-projection.service";

@Injectable()
export class CustomerServicesService {
    constructor(
        private readonly prisma: PrismaService,

        @Inject("IDENTITY_SERVICE")
        private readonly identityClient: ClientProxy,

        @Inject("CONTRACT_SERVICE")
        private readonly contractClient: ClientProxy,

        private readonly secureRpc: SecureRpcService,

        private readonly configService: ConfigService,

        @Optional()
        private readonly outboxService?: OutboxService,

        @Optional()
        private readonly projectionService?: CatalogProjectionService,
    ) {}

    private async fetchPopularProviders(providerIds: string[]): Promise<Provider[]> {
        if (providerIds.length === 0) return [];
        const useProjection =
            this.projectionService &&
            (await this.projectionService.isProjectionReady(
                CATALOG_PROJECTION_NAMES.PROVIDER,
            ));
        if (useProjection && this.projectionService) {
            const res = await this.projectionService.getProvidersFromProjection(providerIds);
            return res.data.map((p) => ({
                id: p.id,
                providerName: p.providerName,
                logoUrl: p.logoUrl ?? "",
            }));
        }
        return this.secureRpc.send<Provider[]>(
            this.identityClient,
            { cmd: CustomerPatterns.GET_PROVIDER_IN_POPULAR },
            { providerIds },
        );
    }

    private async fetchMarketplaceRestrictions(
        customerId: string,
        serviceIds: string[],
        providerIds: string[],
    ): Promise<{
        platformBlocked: boolean;
        blockedProviderIds: string[];
        blockedServiceIds: string[];
    }> {
        const useProjection =
            this.projectionService &&
            (await this.projectionService.isProjectionReady(
                CATALOG_PROJECTION_NAMES.RESTRICTION,
            ));
        if (useProjection && this.projectionService) {
            const res = await this.projectionService.getActiveRestrictionsFromProjection({
                customerId,
                serviceIds,
                providerIds,
            });
            const applicable = res.data.filter(
                (r) => !r.customerId || r.customerId === customerId,
            );
            const platformBlocked = applicable.some((r) => r.scopeType === "PLATFORM");
            const blockedProviderIds = applicable
                .filter((r) => r.scopeType === "PROVIDER" && r.providerId)
                .map((r) => r.providerId!);
            const blockedServiceIds = applicable
                .filter((r) => r.scopeType === "SERVICE" && r.serviceId)
                .map((r) => r.serviceId!);
            return { platformBlocked, blockedProviderIds, blockedServiceIds };
        }
        return this.secureRpc.send<{
            platformBlocked: boolean;
            blockedProviderIds: string[];
            blockedServiceIds: string[];
        }>(
            this.contractClient,
            { cmd: CustomerPatterns.GET_MARKETPLACE_RESTRICTIONS },
            { customerId, serviceIds, providerIds },
        );
    }

    private async enqueueServiceSyncEvent(
        tx: any,
        service: { id: string; providerId: string; name?: string; status: string; revision?: number },
    ) {
        if (
            !this.outboxService ||
            !tx?.outboxMessage ||
            !hasActiveProjectionRoute(CatalogSyncEventPatterns.SERVICE_SYNCED)
        ) {
            return;
        }
        await this.outboxService.enqueueEvent(tx, {
            eventType: CatalogSyncEventPatterns.SERVICE_SYNCED,
            aggregateType: "Service",
            aggregateId: service.id,
            aggregateRevision: service.revision ?? 1,
            correlationId: randomUUID(),
            providerId: service.providerId,
            payload: {
                serviceId: service.id,
                providerId: service.providerId,
                name: service.name,
                status: service.status,
                revision: service.revision ?? 1,
            },
        });
    }

    async adminListServiceReports(params: {
        status?: string;
        type?: string;
        page?: number;
        limit?: number;
    }) {
        const page = Math.max(1, Math.floor(params.page ?? 1));
        const limit = Math.min(100, Math.max(1, Math.floor(params.limit ?? 20)));
        const where: Prisma.ServiceReportWhereInput = {
            ...(params.status && params.status !== "ALL" ? { status: params.status as any } : {}),
            ...(params.type && params.type !== "ALL" ? { type: params.type as any } : {}),
        };
        const [total, data] = await this.prisma.$transaction([
            this.prisma.serviceReport.count({ where }),
            this.prisma.serviceReport.findMany({
                where,
                orderBy: { reportedAt: "desc" },
                skip: (page - 1) * limit,
                take: limit,
                include: {
                    service: {
                        select: { id: true, name: true, providerId: true, status: true },
                    },
                },
            }),
        ]);
        const customerIds = data
            .filter((report) => report.type === ServiceReportType.CUSTOMER_CLOSE)
            .map((report) => report.reporterId);
        const providerIds = data
            .filter((report) => report.type === ServiceReportType.PROVIDER_REOPEN)
            .map((report) => report.reporterId);

        const [customerNames, providers] = await Promise.all([
            customerIds.length > 0
                ? this.secureRpc.send<Record<string, string>>(
                      this.identityClient,
                      { cmd: CustomerPatterns.GET_CONVERSATION_MEMBER_NAMES },
                      { identityIds: customerIds },
                  )
                : {},
            providerIds.length > 0
                ? this.secureRpc.send<Array<{ id: string; providerName: string }>>(
                      this.identityClient,
                      { cmd: CustomerPatterns.GET_PROVIDER_SUMMARY },
                      { providerIds },
                  )
                : [],
        ]);
        const providerNames = new Map(
            providers.map((provider) => [provider.id, provider.providerName] as const),
        );

        return {
            data: data.map((report) => ({
                ...report,
                reporterName:
                    report.type === ServiceReportType.CUSTOMER_CLOSE
                        ? customerNames[report.reporterId] ?? "Khách hàng"
                        : providerNames.get(report.reporterId) ?? "Nhà cung cấp",
            })),
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
        };
    }

    async adminGetServiceReportDetail(reportId: string) {
        const now = new Date();
        const report = await this.prisma.serviceReport.findUnique({
            where: { id: reportId },
            include: {
                service: {
                    include: {
                        category: true,
                        images: { orderBy: { displayOrder: "asc" } },
                        prices: {
                            where: {
                                effectiveFrom: { lte: now },
                                OR: [
                                    { effectiveTo: null },
                                    { effectiveTo: { gte: now } },
                                ],
                            },
                            orderBy: { createdAt: "desc" },
                            take: 1,
                        },
                        requirements: {
                            where: { status: "ACTIVE" },
                            include: {
                                additionalService: {
                                    include: {
                                        prices: {
                                            where: {
                                                effectiveFrom: { lte: now },
                                                OR: [
                                                    { effectiveTo: null },
                                                    { effectiveTo: { gte: now } },
                                                ],
                                            },
                                            orderBy: { createdAt: "desc" },
                                            take: 1,
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        });

        if (!report) {
            throw new RpcException({
                statusCode: 404,
                message: "Không tìm thấy báo cáo dịch vụ.",
            });
        }

        const service = report.service;
        const provider = await this.fetchProvider(service.providerId);

        return {
            id: service.id,
            name: service.name,
            description: service.description,
            address: service.address,
            status: service.status,
            requiresContract: service.requiresContract,
            image: pickCoverImageUrl(service.images),
            images: service.images.map((image) => image.imageUrl),
            distanceKm: null,
            category: { id: service.category.id, name: service.category.name },
            provider,
            prices: service.prices.map((price) => ({
                id: price.id,
                price: Number(price.price),
                unit: price.unit,
            })),
            requiredServices: service.requirements.map((requirement) => ({
                id: requirement.additionalService.id,
                name: requirement.additionalService.name,
                description: requirement.additionalService.description,
                price:
                    requirement.additionalService.prices[0]?.price != null
                        ? Number(requirement.additionalService.prices[0].price)
                        : null,
                unit: requirement.additionalService.prices[0]?.unit ?? null,
            })),
        };
    }

    async adminReviewServiceReport(input: {
        reportId: string;
        decision: "APPROVE" | "REJECT";
        rejectionReason?: string;
    }) {
        const rejectionReason = input.rejectionReason?.trim();
        if (input.decision !== "APPROVE" && input.decision !== "REJECT") {
            throw new RpcException({ statusCode: 400, message: "Quyết định xử lý báo cáo không hợp lệ." });
        }
        if (input.decision === "REJECT" && !rejectionReason) {
            throw new RpcException({ statusCode: 400, message: "Vui lòng nhập lý do từ chối báo cáo." });
        }

        return this.prisma.$transaction(async (tx) => {
            const report = await tx.serviceReport.findUnique({
                where: { id: input.reportId },
                include: { service: { select: { id: true, name: true, description: true } } },
            });
            if (!report) {
                throw new RpcException({ statusCode: 404, message: "Không tìm thấy báo cáo dịch vụ." });
            }
            if (report.status !== ServiceReportStatus.PENDING) {
                throw new RpcException({ statusCode: 409, message: "Báo cáo này đã được xử lý." });
            }

            const approved = input.decision === "APPROVE";
            const isCustomerReport = report.type === ServiceReportType.CUSTOMER_CLOSE;
            const serviceStatus = isCustomerReport
                ? (approved ? ServiceStatus.REJECT : ServiceStatus.ACTIVE)
                : (approved ? ServiceStatus.ACTIVE : ServiceStatus.REJECT);
            const now = new Date();

            const updated = await tx.serviceReport.updateMany({
                where: { id: report.id, status: ServiceReportStatus.PENDING },
                data: {
                    status: approved ? ServiceReportStatus.APPROVED : ServiceReportStatus.REJECTED,
                    rejectionReason: approved ? null : rejectionReason,
                    handledAt: now,
                },
            });
            if (updated.count !== 1) {
                throw new RpcException({ statusCode: 409, message: "Báo cáo này vừa được xử lý bởi quản trị viên khác." });
            }

            const updatedService = await tx.service.update({
                where: { id: report.serviceId },
                data: { status: serviceStatus, revision: { increment: 1 }, updatedAt: now },
            });
            if (updatedService) {
                await this.enqueueServiceSyncEvent(tx, updatedService);
            }

            if (approved) {
                const text = [report.service.name, report.service.description]
                    .filter((value): value is string => Boolean(value?.trim()))
                    .join("\n");
                if (text) {
                    await tx.toxicTrainingData.create({
                        data: { text, label: isCustomerReport ? 1 : 0 },
                    });
                }
            }

            return {
                ...report,
                status: approved ? ServiceReportStatus.APPROVED : ServiceReportStatus.REJECTED,
                rejectionReason: approved ? null : rejectionReason,
                handledAt: now,
                service: { ...report.service, status: serviceStatus },
            };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    }

    async createServiceReport(payload: {
        serviceId: string;
        reporterId: string;
        reason: string;
        providerId?: string;
        type?: ServiceReportType;
    }) {
        const {
            serviceId,
            reporterId,
            reason,
            providerId,
            type = ServiceReportType.CUSTOMER_CLOSE,
        } = payload;

        if (!Object.values(ServiceReportType).includes(type)) {
            throw new RpcException({ statusCode: 400, message: "Loại báo cáo dịch vụ không hợp lệ." });
        }

        if (type === ServiceReportType.CUSTOMER_CLOSE) {
            const service = await this.prisma.service.findUnique({
                where: { id: serviceId },
                select: { id: true, providerId: true },
            });
            if (!service) {
                throw new RpcException({ statusCode: 404, message: "Không tìm thấy dịch vụ." });
            }

            const restrictions = await this.secureRpc.send<{
                platformBlocked: boolean;
                blockedProviderIds: string[];
                blockedServiceIds: string[];
            }>(
                this.contractClient,
                { cmd: CustomerPatterns.GET_MARKETPLACE_RESTRICTIONS },
                {
                    customerId: reporterId,
                    serviceIds: [serviceId],
                    providerIds: [service.providerId],
                },
            );
            if (restrictions.platformBlocked) {
                throw new RpcException({ statusCode: 403, message: "Tài khoản của bạn hiện không thể gửi báo cáo." });
            }
        }

        try {
            return await this.prisma.$transaction(async (tx) => {
                // Serialize reports from the same user so parallel requests cannot exceed the limit.
                await tx.$queryRaw`WITH report_lock AS MATERIALIZED (
                    SELECT pg_advisory_xact_lock(hashtext(${reporterId}))
                ) SELECT TRUE AS acquired FROM report_lock`;

                // Serialize reports for the same service and prevent two open reviews at once.
                const lockedServices = await tx.$queryRaw<Array<{ id: string }>>`
                    SELECT id FROM service WHERE id = ${serviceId}::uuid FOR UPDATE`;
                if (lockedServices.length === 0) {
                    throw new RpcException({ statusCode: 404, message: "Không tìm thấy dịch vụ." });
                }

                const service = await tx.service.findUnique({
                    where: { id: serviceId },
                    select: { id: true, status: true, providerId: true },
                });
                if (!service) {
                    throw new RpcException({ statusCode: 404, message: "Không tìm thấy dịch vụ." });
                }
                if (type === ServiceReportType.CUSTOMER_CLOSE && service.status !== ServiceStatus.ACTIVE) {
                    throw new RpcException({
                        statusCode: 409,
                        message: "Chỉ có thể báo cáo dịch vụ đang hoạt động.",
                    });
                }
                if (type === ServiceReportType.PROVIDER_REOPEN) {
                    if (!providerId || providerId !== service.providerId) {
                        throw new RpcException({ statusCode: 403, message: "Bạn không có quyền gửi yêu cầu cho dịch vụ này." });
                    }
                    if (service.status !== ServiceStatus.PENDING) {
                        throw new RpcException({ statusCode: 409, message: "Chỉ có thể yêu cầu mở lại dịch vụ đang chờ duyệt." });
                    }
                }

                const previousReport = await tx.serviceReport.findFirst({
                    where: {
                        reporterId,
                        serviceId,
                        type,
                        status: ServiceReportStatus.PENDING,
                    },
                    select: { id: true },
                });
                if (previousReport) {
                    throw new RpcException({
                        statusCode: 409,
                        message: "Bạn đã báo cáo dịch vụ này trước đó.",
                    });
                }

                if (type === ServiceReportType.PROVIDER_REOPEN) {
                    const handledProviderReport = await tx.serviceReport.findFirst({
                        where: {
                            reporterId,
                            serviceId,
                            type: ServiceReportType.PROVIDER_REOPEN,
                            status: { in: [ServiceReportStatus.APPROVED, ServiceReportStatus.REJECTED] },
                        },
                        select: { id: true },
                    });
                    if (!handledProviderReport) {
                        throw new RpcException({
                            statusCode: 409,
                            message: "Nhà cung cấp chỉ có thể gửi lại yêu cầu sau khi báo cáo trước đã được xử lý.",
                        });
                    }
                }

                const openReport = await tx.serviceReport.findFirst({
                    where: { serviceId, status: "PENDING" },
                    select: { id: true },
                });
                if (openReport) {
                    throw new RpcException({
                        statusCode: 409,
                        message: type === ServiceReportType.CUSTOMER_CLOSE
                            ? "Dịch vụ này đang được xem xét báo cáo."
                            : "Yêu cầu mở lại dịch vụ này đang được xem xét.",
                    });
                }

                const pendingReportCount = await tx.serviceReport.count({
                    where: {
                        reporterId,
                        type: ServiceReportType.CUSTOMER_CLOSE,
                        status: "PENDING",
                    },
                });
                if (type === ServiceReportType.CUSTOMER_CLOSE && pendingReportCount >= 10) {
                    throw new RpcException({
                        statusCode: 409,
                        message: "Bạn đang có 10 báo cáo chờ xử lý. Vui lòng chờ các báo cáo được xử lý.",
                    });
                }

                const report = await tx.serviceReport.create({
                    data: { reporterId, serviceId, type, reason: reason.trim() },
                });

                const updatedService = await tx.service.update({
                    where: { id: serviceId },
                    data: { status: ServiceStatus.REVIEW, revision: { increment: 1 }, updatedAt: new Date() },
                });
                if (updatedService) {
                    await this.enqueueServiceSyncEvent(tx, updatedService);
                }

                return report;
            }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        } catch (error) {
            if (error instanceof RpcException) throw error;

            if (
                type === ServiceReportType.CUSTOMER_CLOSE &&
                error instanceof Prisma.PrismaClientKnownRequestError &&
                error.code === "P2002"
            ) {
                throw new RpcException({
                    statusCode: 409,
                    message: type === ServiceReportType.CUSTOMER_CLOSE
                        ? "Bạn đã báo cáo dịch vụ này trước đó."
                        : "Bạn đã gửi yêu cầu mở lại dịch vụ này trước đó.",
                });
            }

            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") {
                throw new RpcException({
                    statusCode: 409,
                    message: "Yêu cầu báo cáo đang bị tranh chấp. Vui lòng thử lại.",
                });
            }

            throw error;
        }
    }

    async getMyServiceReports(reporterId: string) {
        return this.prisma.serviceReport.findMany({
            where: {
                reporterId,
                type: ServiceReportType.CUSTOMER_CLOSE,
            },
            orderBy: { reportedAt: "desc" },
            select: {
                id: true,
                serviceId: true,
                reason: true,
                status: true,
                rejectionReason: true,
                reportedAt: true,
                handledAt: true,
                service: {
                    select: {
                        name: true,
                        status: true,
                    },
                },
            },
        });
    }

    async getActiveServicesForPopular() {
        return this.prisma.service.findMany({
            where: {
                status: "ACTIVE",
                serviceType: "NORMAL",
            },

            select: {
                id: true,
                providerId: true,
            },
        });
    }

    async getPopularServicesByIds(serviceIds: string[]) {
        if (serviceIds.length === 0) {
            return [];
        }

        const now = new Date();

        const services = await this.prisma.service.findMany({
            where: {
                id: {
                    in: serviceIds,
                },
                status: "ACTIVE",
                serviceType: "NORMAL",
            },

            include: {
                category: true,

                images: {
                    orderBy: {
                        displayOrder: "asc",
                    },
                    take: 1,
                },

                prices: {
                    where: {
                        effectiveFrom: {
                            lte: now,
                        },

                        OR: [
                            {
                                effectiveTo: null,
                            },
                            {
                                effectiveTo: {
                                    gte: now,
                                },
                            },
                        ],
                    },

                    orderBy: {
                        effectiveFrom: "desc",
                    },

                    take: 1,
                },
            },
        });

        return services.map((service) => ({
            id: service.id,
            providerId: service.providerId,

            title: service.name,

            category: service.category.name,

            image: pickCoverImageUrl(service.images) ?? "",

            price: service.prices[0]?.price
                ? Number(service.prices[0].price)
                : 0,

            priceUnit: service.prices[0]?.unit ?? "",

            location: service.address,
        }));
    }

    async getServicePriceMappings() {
        const prices = await this.prisma.servicePrice.findMany({
            where: {
                service: {
                    status: "ACTIVE",
                },
            },
            select: {
                id: true,
                serviceId: true,
                service: {
                    select: {
                        providerId: true,
                    },
                },
            },
        });

        return prices.map((price) => ({
            servicePriceId: price.id,
            serviceId: price.serviceId,
            providerId: price.service.providerId,
        }));
    }

    async getMarketplaceServices(param: {
        query: MarketplaceServicesQueryDto;
        customerId: string | null;
    }): Promise<MarketplaceServicesResponseDto> {
        const {
            categoryId,
            search,
            page = 1,
            pageSize = 9,
            longitude,
            latitude,
            sortBy = MarketplaceSortBy.NEAREST,
        } = param.query;

        const skip = (page - 1) * pageSize;

        const isNearest =
            sortBy === MarketplaceSortBy.NEAREST &&
            latitude != null &&
            longitude != null;

        const baseWhere: Prisma.ServiceWhereInput = {
            status: "ACTIVE",
            serviceType: "NORMAL",

            ...(categoryId &&
                categoryId !== "all" && {
                    categoryId,
                }),

            ...(search?.trim() && {
                OR: [
                    {
                        name: {
                            contains: search.trim(),
                            mode: "insensitive",
                        },
                    },
                    {
                        description: {
                            contains: search.trim(),
                            mode: "insensitive",
                        },
                    },
                ],
            }),
        };

        /**
         * Chỉ lấy service thỏa mãn toàn bộ điều kiện:
         *
         * 1. Service ACTIVE
         * 2. Provider ACTIVE
         * 3. Identity của provider ACTIVE
         * 4. Nếu user đăng nhập:
         *    - không bị PLATFORM restriction
         *    - không bị PROVIDER restriction
         *    - không bị SERVICE restriction
         */
        const eligibleServiceIds = await this.getEligibleServiceIds(
            baseWhere,
            param.customerId,
        );

        if (eligibleServiceIds.length === 0) {
            return {
                services: [],
                pagination: {
                    page,
                    pageSize,
                    total: 0,
                    totalPages: 0,
                },
            };
        }

        /**
         * Đây là danh sách service hợp lệ cuối cùng.
         *
         * Quan trọng:
         * Filter eligibility được áp dụng TRƯỚC pagination.
         */
        const where: Prisma.ServiceWhereInput = {
            ...baseWhere,
            id: {
                in: eligibleServiceIds,
            },
        };

        let services: any[];
        let total: number;

        if (isNearest) {
            /**
             * eligibleServiceIds đã là toàn bộ service hợp lệ,
             * nên total phải tính trên chính danh sách này.
             */
            total = eligibleServiceIds.length;

            services = await this.findNearestServices(
                {
                    serviceIds: eligibleServiceIds,
                },
                {
                    lat: latitude!,
                    lng: longitude!,
                },
                skip,
                pageSize,
            );
        } else {
            [total, services] = await this.prisma.$transaction([
                this.prisma.service.count({
                    where,
                }),

                this.prisma.service.findMany({
                    where,
                    skip,
                    take: pageSize,
                    orderBy: {
                        createdAt: "desc",
                    },
                    include: {
                        category: {
                            select: {
                                name: true,
                            },
                        },
                        images: {
                            take: 1,
                            orderBy: {
                                displayOrder: "asc",
                            },
                            select: {
                                imageUrl: true,
                            },
                        },
                        prices: {
                            take: 1,
                            orderBy: {
                                price: "asc",
                            },
                            select: {
                                price: true,
                            },
                        },
                    },
                }),
            ]);
        }

        const totalPages = Math.ceil(total / pageSize);

        /**
         * Enrich provider information.
         * Đây KHÔNG phải bước kiểm tra eligibility nữa.
         */
        const providerIds = [
            ...new Set(services.map((service) => service.providerId)),
        ];

        const providers =
            providerIds.length > 0
                ? await this.fetchPopularProviders(providerIds)
                : [];

        const providerMap = new Map(
            providers.map((provider) => [provider.id, provider]),
        );

        const mapped = services.map((item) =>
            isNearest
                ? {
                      id: item.id,
                      title: item.name,
                      description: item.description,
                      category: item.categoryName,
                      image: item.image ?? null,
                      price: Number(item.price ?? 0),
                      address: item.address,
                      distance: Number(item.distanceKm.toFixed(2)),
                      provider: providerMap.get(item.providerId),
                  }
                : {
                      id: item.id,
                      title: item.name,
                      description: item.description,
                      category: item.category.name,
                      image: pickCoverImageUrl(item.images),
                      price: Number(item.prices[0]?.price ?? 0),
                      address: item.address,
                      distance: null,
                      provider: providerMap.get(item.providerId),
                  },
        );

        return {
            services: mapped,
            pagination: {
                page,
                pageSize,
                total,
                totalPages,
            },
        };
    }

    private async getEligibleServiceIds(
        where: Prisma.ServiceWhereInput,
        customerId: string | null,
    ): Promise<string[]> {
        /**
         * Bước 1:
         * Lấy toàn bộ service candidate theo các filter của marketplace.
         *
         * Lúc này mới chỉ kiểm tra:
         * - Service ACTIVE
         * - category
         * - search
         */
        const candidates = await this.prisma.service.findMany({
            where,
            select: {
                id: true,
                providerId: true,
            },
        });

        if (candidates.length === 0) {
            return [];
        }

        /**
         * Bước 2:
         * Lấy provider IDs duy nhất.
         */
        const providerIds = [
            ...new Set(candidates.map((service) => service.providerId)),
        ];

        /**
         * Bước 3:
         * Identity-service kiểm tra:
         *
         * Provider.status = ACTIVE
         * Identity.status = ACTIVE
         */
        const activeProviders = await this.fetchPopularProviders(providerIds);

        const activeProviderIds = new Set(
            activeProviders.map((provider) => provider.id),
        );

        /**
         * Chỉ giữ service thuộc provider hợp lệ.
         */
        let eligible = candidates.filter((service) =>
            activeProviderIds.has(service.providerId),
        );

        if (eligible.length === 0) {
            return [];
        }

        /**
         * Bước 4:
         * Nếu chưa đăng nhập thì đến đây là đủ.
         *
         * Service:
         * ACTIVE
         *
         * Provider:
         * ACTIVE
         *
         * Identity:
         * ACTIVE
         */
        if (!customerId) {
            return eligible.map((service) => service.id);
        }

        /**
         * Bước 5:
         * User đã đăng nhập → kiểm tra restriction.
         */
        const serviceIds = eligible.map((service) => service.id);

        const eligibleProviderIds = [
            ...new Set(eligible.map((service) => service.providerId)),
        ];

        const restrictions = await this.fetchMarketplaceRestrictions(
            customerId,
            serviceIds,
            eligibleProviderIds,
        );

        /**
         * User bị PLATFORM restriction:
         * Không được hiển thị bất kỳ service nào.
         */
        if (restrictions.platformBlocked) {
            return [];
        }

        const blockedProviderIds = new Set(restrictions.blockedProviderIds);

        const blockedServiceIds = new Set(restrictions.blockedServiceIds);

        /**
         * Loại:
         *
         * 1. Provider bị cấm đối với user
         * 2. Service bị cấm đối với user
         */
        eligible = eligible.filter(
            (service) =>
                !blockedProviderIds.has(service.providerId) &&
                !blockedServiceIds.has(service.id),
        );

        return eligible.map((service) => service.id);
    }

    private async findNearestServices(
        where: {
            serviceIds: string[];
        },
        origin: {
            lat: number;
            lng: number;
        },
        skip: number,
        take: number,
    ) {
        if (where.serviceIds.length === 0) {
            return [];
        }

        /**
         * Chuyển danh sách UUID thành SQL parameter an toàn.
         *
         * Prisma.join() sẽ tạo:
         *
         * s.id IN ($1, $2, $3, ...)
         */
        const serviceIdCondition = Prisma.sql`
        s.id IN (
            ${Prisma.join(
                where.serviceIds.map(
                    (serviceId) => Prisma.sql`${serviceId}::uuid`,
                ),
            )}
        )
    `;

        /**
         * Điểm gốc là vị trí hiện tại của user.
         */
        const originGeo = Prisma.sql`
        geography(
            ST_MakePoint(
                ${origin.lng}::float8,
                ${origin.lat}::float8
            )
        )
    `;

        const rows = await this.prisma.$queryRaw<
            Array<{
                id: string;
                name: string;
                description: string | null;
                address: string | null;
                providerId: string;
                categoryName: string;
                image: string | null;
                price: Prisma.Decimal | null;
                distanceKm: number;
            }>
        >`
        SELECT
            s.id,
            s.name,
            s.description,
            s.address,
            s.provider_id AS "providerId",
            c.name AS "categoryName",

            (
                SELECT si.image_url
                FROM service_image si
                WHERE si.service_id = s.id
                  AND si.image_url NOT LIKE '%/video/upload/%'
                ORDER BY si.display_order ASC
                LIMIT 1
            ) AS "image",

            (
                SELECT sp.price
                FROM service_price sp
                WHERE sp.service_id = s.id
                ORDER BY sp.price ASC
                LIMIT 1
            ) AS "price",

            ST_Distance(
                geography(
                    ST_MakePoint(
                        s.longitude::float8,
                        s.latitude::float8
                    )
                ),
                ${originGeo}
            ) / 1000.0 AS "distanceKm"

        FROM service s

        JOIN category c
            ON c.id = s.category_id

        WHERE
            ${serviceIdCondition}

        ORDER BY
            geography(
                ST_MakePoint(
                    s.longitude::float8,
                    s.latitude::float8
                )
            ) <-> ${originGeo}

        LIMIT ${take}
        OFFSET ${skip}
    `;

        return rows;
    }

    async getDetail(
        serviceId: string,
        customerId: string | null,
    ): Promise<ServiceDetailData | null> {
        const now = new Date();

        const service = await this.prisma.service.findFirst({
            where: { id: serviceId, status: "ACTIVE" },
            include: {
                category: true,
                billingRule: {
                    select: {
                        billingFrequency: true,
                        billingIntervalValue: true,
                        billingIntervalUnit: true,
                    },
                },
                images: { orderBy: { displayOrder: "asc" } },
                prices: {
                    where: {
                        effectiveFrom: { lte: now },
                        OR: [
                            { effectiveTo: null },
                            { effectiveTo: { gte: now } },
                        ],
                    },
                    orderBy: { createdAt: "desc" },
                    take: 1,
                },
                requirements: {
                    where: { status: "ACTIVE" },
                    include: {
                        additionalService: {
                            include: {
                                prices: {
                                    where: {
                                        effectiveFrom: { lte: now },
                                        OR: [
                                            { effectiveTo: null },
                                            { effectiveTo: { gte: now } },
                                        ],
                                    },
                                    orderBy: { createdAt: "desc" },
                                    take: 1,
                                },
                            },
                        },
                    },
                },
            },
        });

        if (!service) return null;

        // (2) Nhà cung cấp phải ACTIVE — ưu tiên đọc Projection khi sẵn sàng.
        const activeProviders = await this.fetchPopularProviders([service.providerId]);
        if (activeProviders.length === 0) return null;

        // (3) Đã đăng nhập -> kiểm tra service/provider có bị cấm với
        // khách này không (ưu tiên CatalogRestrictionProjection khi sẵn sàng).
        if (customerId) {
            const useRestrictionProj =
                this.projectionService &&
                (await this.projectionService.isProjectionReady(
                    CATALOG_PROJECTION_NAMES.RESTRICTION,
                ));
            if (useRestrictionProj) {
                const restrictions = await this.fetchMarketplaceRestrictions(
                    customerId,
                    [service.id],
                    [service.providerId],
                );
                if (
                    restrictions.platformBlocked ||
                    restrictions.blockedProviderIds.includes(service.providerId) ||
                    restrictions.blockedServiceIds.includes(service.id)
                ) {
                    return null;
                }
            } else {
                const { blocked } = await this.secureRpc.send<{ blocked: boolean }>(
                    this.contractClient,
                    { cmd: CustomerPatterns.CHECK_SERVICE_ACCESS },
                    {
                        serviceId: service.id,
                        providerId: service.providerId,
                        customerId,
                    },
                );
                if (blocked) return null;
            }
        }

        const provider = await this.fetchProvider(service.providerId);

        return {
            id: service.id,
            name: service.name,
            description: service.description,
            address: service.address,
            requiresContract: service.requiresContract,
            image: pickCoverImageUrl(service.images),
            images: service.images.map((img) => img.imageUrl),
            distanceKm: null,
            category: { id: service.category.id, name: service.category.name },
            billingRule: {
                billingFrequency: service.billingRule.billingFrequency,
                billingIntervalValue: service.billingRule.billingIntervalValue,
                billingIntervalUnit: service.billingRule.billingIntervalUnit,
            },
            provider,
            prices: service.prices.map((p) => ({
                id: p.id,
                price: Number(p.price),
                unit: p.unit,
            })),
            requiredServices: service.requirements.map((req) => ({
                id: req.additionalService.id,
                name: req.additionalService.name,
                description: req.additionalService.description,
                price:
                    req.additionalService.prices[0]?.price != null
                        ? Number(req.additionalService.prices[0].price)
                        : null,
                unit: req.additionalService.prices[0]?.unit ?? null,
            })),
        };
    }

    async getRelated(
        serviceId: string,
        customerId: string | null,
        latitude?: number,
        longitude?: number,
    ): Promise<MarketplaceServiceDto[]> {
        const current = await this.prisma.service.findFirst({
            where: {
                id: serviceId,
                status: "ACTIVE",
            },
            select: {
                id: true,
                categoryId: true,
            },
        });

        if (!current) {
            return [];
        }

        /**
         * Lấy các service cùng category, sau đó áp dụng toàn bộ
         * điều kiện visibility:
         *
         * 1. Service ACTIVE
         * 2. Provider ACTIVE
         * 3. Identity của provider ACTIVE
         * 4. Nếu user login:
         *    - không bị PLATFORM restriction
         *    - không bị PROVIDER restriction
         *    - không bị SERVICE restriction
         */
        const eligibleServiceIds = await this.getEligibleServiceIds(
            {
                status: "ACTIVE",
                serviceType: "NORMAL",
                categoryId: current.categoryId,
                id: {
                    not: serviceId,
                },
            },
            customerId,
        );

        if (eligibleServiceIds.length === 0) {
            return [];
        }

        const hasLocation = latitude != null && longitude != null;

        const candidates = hasLocation
            ? await this.findRelatedWithDistance(
                  serviceId,
                  current.categoryId,
                  eligibleServiceIds,
                  latitude!,
                  longitude!,
              )
            : await this.findRelatedWithoutDistance(
                  serviceId,
                  current.categoryId,
                  eligibleServiceIds,
              );

        if (candidates.length === 0) {
            return [];
        }

        return this.enrichRelatedRows(candidates);
    }

    private async findRelatedWithoutDistance(
        serviceId: string,
        categoryId: string,
        eligibleServiceIds: string[],
    ): Promise<Array<{ id: string; distanceKm?: number }>> {
        if (eligibleServiceIds.length === 0) {
            return [];
        }

        /**
         * eligibleServiceIds đã được filter:
         * - Service ACTIVE
         * - Provider ACTIVE
         * - Identity ACTIVE
         * - restriction
         *
         * Vì vậy query này chỉ còn nhiệm vụ random 3 service.
         */
        const where = {
            status: "ACTIVE" as const,
            serviceType: "NORMAL" as const,
            categoryId,
            id: {
                in: eligibleServiceIds,
                not: serviceId,
            },
        };

        const total = await this.prisma.service.count({
            where,
        });

        if (total === 0) {
            return [];
        }

        const take = Math.min(3, total);
        const offset = Math.floor(Math.random() * (total - take + 1));

        return this.prisma.service.findMany({
            where,
            skip: offset,
            take,
            orderBy: {
                id: "asc",
            },
            select: {
                id: true,
            },
        });
    }

    private async findRelatedWithDistance(
        serviceId: string,
        categoryId: string,
        eligibleServiceIds: string[],
        lat: number,
        lng: number,
    ): Promise<Array<{ id: string; distanceKm: number }>> {
        if (eligibleServiceIds.length === 0) {
            return [];
        }

        /**
         * Điểm gốc của user.
         *
         * PostGIS:
         * ST_MakePoint(longitude, latitude)
         */
        const originGeo = Prisma.sql`
        geography(
            ST_MakePoint(
                ${lng}::float8,
                ${lat}::float8
            )
        )
    `;

        /**
         * Khoảng cách tính theo km.
         */
        const distanceExpr = Prisma.sql`
        ST_Distance(
            geography(
                ST_MakePoint(
                    s.longitude::float8,
                    s.latitude::float8
                )
            ),
            ${originGeo}
        ) / 1000.0
    `;

        /**
         * Chỉ query các service đã được eligibility filter.
         *
         * Điều kiện 10km được áp dụng thêm ở đây.
         */
        const serviceIdsCondition = Prisma.sql`
        s.id IN (
            ${Prisma.join(
                eligibleServiceIds.map((id) => Prisma.sql`${id}::uuid`),
            )}
        )
    `;

        const whereClause = Prisma.sql`
        s.status = 'ACTIVE'
        AND s.service_type = 'NORMAL'
        AND s.category_id = ${categoryId}::uuid
        AND s.id != ${serviceId}::uuid
        AND ${serviceIdsCondition}
        AND ${distanceExpr} <= 20
    `;

        /**
         * Đếm sau khi đã áp dụng:
         * - eligibility
         * - cùng category
         * - bỏ service hiện tại
         * - trong bán kính 10km
         */
        const countRows = await this.prisma.$queryRaw<Array<{ total: bigint }>>`
            SELECT COUNT(*)::bigint AS total
            FROM service s
            WHERE ${whereClause}
        `;

        const total = Number(countRows[0]?.total ?? 0);

        if (total === 0) {
            return [];
        }

        const take = Math.min(3, total);

        const offset = Math.floor(Math.random() * (total - take + 1));

        const rows = await this.prisma.$queryRaw<
            Array<{
                id: string;
                distanceKm: number;
            }>
        >`
            SELECT
                s.id,
                ${distanceExpr} AS "distanceKm"

            FROM service s

            WHERE ${whereClause}

            ORDER BY s.id

            OFFSET ${offset}
            LIMIT ${take}
        `;

        return rows;
    }

    private async enrichRelatedRows(
        rows: Array<{
            id: string;
            distanceKm?: number;
        }>,
    ): Promise<MarketplaceServiceDto[]> {
        const ids = rows.map((row) => row.id);

        if (ids.length === 0) {
            return [];
        }

        const distanceById = new Map(
            rows.map((row) => [row.id, row.distanceKm ?? null]),
        );

        const now = new Date();

        /**
         * Chỉ load đúng 3 service đã random ở bước trước.
         */
        const services = await this.prisma.service.findMany({
            where: {
                id: {
                    in: ids,
                },
                status: "ACTIVE",
                serviceType: "NORMAL",
            },
            include: {
                category: true,

                images: {
                    orderBy: {
                        displayOrder: "asc",
                    },
                    take: 1,
                },

                prices: {
                    where: {
                        effectiveFrom: {
                            lte: now,
                        },
                        OR: [
                            {
                                effectiveTo: null,
                            },
                            {
                                effectiveTo: {
                                    gte: now,
                                },
                            },
                        ],
                    },
                    orderBy: {
                        effectiveFrom: "desc",
                    },
                },
            },
        });

        if (services.length === 0) {
            return [];
        }

        /**
         * Enrich provider information.
         *
         * Không dùng RPC này để quyết định eligibility nữa.
         * Eligibility đã được xử lý bởi getEligibleServiceIds().
         */
        const providerIds = [
            ...new Set(services.map((service) => service.providerId)),
        ];

        const providers =
            providerIds.length > 0
                ? await this.fetchPopularProviders(providerIds)
                : [];

        const providerMap = new Map(
            providers.map((provider) => [provider.id, provider]),
        );

        const serviceById = new Map(
            services.map((service) => [service.id, service]),
        );

        /**
         * Prisma findMany({ id: { in: ids } }) không đảm bảo
         * thứ tự giống ids.
         *
         * Vì vậy phải map lại theo ids ban đầu để giữ thứ tự random.
         */
        return ids
            .map((id) => serviceById.get(id))
            .filter(
                (service): service is NonNullable<typeof service> => !!service,
            )
            .map((service) => {
                const provider = providerMap.get(service.providerId);

                /**
                 * Service hợp lệ phải có provider hợp lệ.
                 *
                 * Về lý thuyết provider luôn tồn tại vì đã được
                 * getEligibleServiceIds() kiểm tra.
                 *
                 * Nhưng check thêm ở đây giúp tránh trả dữ liệu
                 * không đầy đủ nếu RPC/provider có vấn đề.
                 */
                if (!provider) {
                    return null;
                }

                const lowestPrice =
                    service.prices.length > 0
                        ? service.prices.reduce((lowest, current) =>
                              current.price.comparedTo(lowest.price) < 0
                                  ? current
                                  : lowest,
                          )
                        : null;

                return {
                    id: service.id,
                    title: service.name,
                    description: service.description,
                    category: service.category.name,
                    image: pickCoverImageUrl(service.images),
                    price: Number(lowestPrice?.price ?? 0),
                    address: service.address,
                    distance: distanceById.get(service.id) ?? null,
                    provider,
                };
            })
            .filter(
                (service): service is NonNullable<typeof service> => !!service,
            );
    }

    private async fetchProvider(providerId: string) {
        const providers = await this.secureRpc.send<ServiceDetailProvider[]>(
            this.identityClient,
            { cmd: CustomerPatterns.GET_PROVIDER_SUMMARY },
            { providerIds: [providerId] },
        );

        const provider = providers[0];

        return (
            provider ?? {
                id: providerId,
                providerName: "",
                logoUrl: null,
                description: null,
                businessType: "INDIVIDUAL",
                companyName: null,
                address: null,
                website: null,
            }
        );
    }

    async getProviderServicesAndProperties(
        providerId: string,
        customerId?: string,
    ) {
        const MAX_FEATURED = 4;
        const now = new Date();

        // "stats tính toàn bộ" -> không lọc gì, độc lập với danh sách trả về.
        const [serviceCount, propertyCount] = await Promise.all([
            this.prisma.service.count({ where: { providerId } }),
            this.prisma.property.count({ where: { providerId } }),
        ]);

        const services = await this.prisma.service.findMany({
            where: { providerId, status: "ACTIVE" },
            include: {
                category: { select: { name: true } },
                images: { orderBy: { displayOrder: "asc" }, take: 1 },
                prices: {
                    where: {
                        effectiveFrom: { lte: now },
                        OR: [
                            { effectiveTo: null },
                            { effectiveTo: { gte: now } },
                        ],
                    },
                    orderBy: { price: "asc" },
                },
            },
        });

        const properties = await this.prisma.property.findMany({
            where: { providerId, status: "ACTIVE" },
            include: {
                roomTypes: { select: { _count: { select: { rooms: true } } } },
            },
        });

        const { usageCounts, blockedServiceIds } =
            services.length > 0
                ? await this.secureRpc.send<{
                      usageCounts: Array<{ serviceId: string; count: number }>;
                      blockedServiceIds: string[];
                  }>(
                      this.contractClient,
                      { cmd: CustomerPatterns.GET_PROVIDER_SERVICE_INSIGHTS },
                      {
                          items: services.map((s) => ({
                              serviceId: s.id,
                              servicePriceIds: s.prices.map((p) => p.id),
                          })),
                          customerId,
                      },
                  )
                : { usageCounts: [], blockedServiceIds: [] as string[] };

        const blockedSet = new Set(blockedServiceIds);
        let platformBlocked = false;
        if (customerId && services.length > 0) {
            const marketplaceRestrictions = await this.fetchMarketplaceRestrictions(
                customerId,
                services.map((service) => service.id),
                [providerId],
            );
            platformBlocked = marketplaceRestrictions.platformBlocked;
            marketplaceRestrictions.blockedServiceIds.forEach((id) => blockedSet.add(id));
            if (marketplaceRestrictions.blockedProviderIds.includes(providerId)) {
                services.forEach((service) => blockedSet.add(service.id));
            }
        }

        const featuredServiceIds = new Set(
            usageCounts
                .filter((c) => c.count > 0)
                .sort((a, b) => b.count - a.count)
                .slice(0, MAX_FEATURED)
                .map((c) => c.serviceId),
        );

        return {
            serviceCount,
            propertyCount,
            services: services
                // Loại dịch vụ đang bị Restriction (scopeType=SERVICE) với
                // đúng customer này.
                .filter((s) => !platformBlocked && !blockedSet.has(s.id))
                .map((s) => ({
                    id: s.id,
                    name: s.name,
                    description: s.description ?? undefined,
                    categoryName: s.category.name,
                    address: s.address,
                    imageUrl: pickCoverImageUrl(s.images) ?? undefined,
                    price: s.prices[0]?.price ? Number(s.prices[0].price) : 0,
                    unit: s.prices[0]?.unit ?? "",
                    serviceType: s.serviceType,
                    isFeature: featuredServiceIds.has(s.id),
                    status: "ACTIVE" as const,
                })),
            properties: properties.map((p) => ({
                id: p.id,
                propertyName: p.propertyName,
                description: p.description ?? undefined,
                address: p.address,
                roomTypeCount: p.roomTypes.length,
                roomCount: p.roomTypes.reduce(
                    (sum, rt) => sum + rt._count.rooms,
                    0,
                ),
                status: "ACTIVE" as const,
            })),
        };
    }

    async validateServicePrice(servicePriceId: string) {
        const now = new Date();

        const servicePrice = await this.prisma.servicePrice.findFirst({
            where: {
                id: servicePriceId,
                effectiveFrom: { lte: now },
                OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }],
                service: { status: "ACTIVE" },
            },
            select: {
                id: true,
                price: true,
                unit: true,
                service: {
                    select: {
                        id: true,
                        name: true,
                        providerId: true,
                        requiresPrepayment: true,
                        billingRule: { select: { billingFrequency: true } },
                    },
                },
            },
        });

        if (!servicePrice) return null;

        return {
            servicePriceId: servicePrice.id,
            serviceId: servicePrice.service.id,
            serviceName: servicePrice.service.name,
            providerId: servicePrice.service.providerId,
            requiresPrepayment: true,
            billingFrequency: servicePrice.service.billingRule.billingFrequency,
            price: Number(servicePrice.price),
            unit: servicePrice.unit,
        };
    }

    /**
     * Trả đúng snapshot ServicePrice tại thời điểm đặt — KHÔNG lọc theo
     * effectiveFrom/effectiveTo hiện tại, vì đây là dữ liệu lịch sử (giá
     * lúc khách đặt có thể đã hết hiệu lực ở hiện tại).
     */
    async getServicePriceDetails(servicePriceIds: string[]) {
        if (servicePriceIds.length === 0) return [];

        const pricesWithService = await this.prisma.servicePrice.findMany({
            where: { id: { in: servicePriceIds } },
            include: {
                tiers: { orderBy: { fromValue: "asc" } },
                service: {
                    include: {
                        category: true,
                        billingRule: true,
                        images: { orderBy: { displayOrder: "asc" } },
                        requirements: {
                            where: { status: "ACTIVE" },
                            select: { additionalServiceId: true },
                        },
                    },
                },
            },
        });

        return pricesWithService.map((p) => ({
            servicePriceId: p.id,
            price: Number(p.price),
            unit: p.unit,
            tiers: p.tiers.map((tier) => ({
                fromValue: tier.fromValue === null ? null : Number(tier.fromValue),
                toValue: tier.toValue === null ? null : Number(tier.toValue),
                price: Number(tier.price),
            })),
            effectiveFrom: p.effectiveFrom.toISOString(),
            effectiveTo: p.effectiveTo?.toISOString() ?? null,
            service: {
                id: p.service.id,
                name: p.service.name,
                description: p.service.description,
                status: p.service.status,
                address: p.service.address,
                latitude: Number(p.service.latitude),
                longitude: Number(p.service.longitude),
                requiresPrepayment: true,
                requiresContract: p.service.requiresContract,
                providerId: p.service.providerId,
                categoryId: p.service.categoryId,
                billingRuleId: p.service.billingRuleId,
                serviceType: p.service.serviceType,
                roomTypeId: p.service.roomTypeId,
                requirements: p.service.requirements.map((requirement) => ({
                    additionalServiceId: requirement.additionalServiceId,
                })),
                category: {
                    id: p.service.category.id,
                    name: p.service.category.name,
                    description: p.service.category.description,
                },
                billingRule: {
                    id: p.service.billingRule.id,
                    calculationMethod: p.service.billingRule.calculationMethod,
                    billingFrequency: p.service.billingRule.billingFrequency,
                    billingIntervalValue:
                        p.service.billingRule.billingIntervalValue,
                    billingIntervalUnit:
                        p.service.billingRule.billingIntervalUnit,
                    prorationMethod: p.service.billingRule.prorationMethod,
                    usageSource: p.service.billingRule.usageSource,
                },
                images: p.service.images.map((img) => ({
                    id: img.id,
                    imageUrl: img.imageUrl,
                    displayOrder: img.displayOrder,
                })),
            },
        }));
    }
}
