import { Inject, Injectable, Optional } from "@nestjs/common";
import { pickCoverImageUrl } from "../services/service-media.util";
import { ClientProxy } from "@nestjs/microservices";
import { DegradedMeta, SecureRpcService } from "@app/common";
import {
    CATALOG_PROJECTION_NAMES,
    CatalogProjectionService,
} from "../projections/catalog-projection.service";

import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { PrismaService } from "../prisma/prisma.service";
import {
    Category,
    PopularService,
    PopularServicePrice,
    Provider,
    ServicePriceMapping,
} from "./types/customer.categories.type";
import { MarketplaceCategoryDto } from "@app/common/dto/customer/catalog";

@Injectable()
export class CustomerCategoriesService {
    constructor(
        private readonly prisma: PrismaService,

        @Inject("CONTRACT_SERVICE")
        private readonly contractClient: ClientProxy,

        @Inject("IDENTITY_SERVICE")
        private readonly identityClient: ClientProxy,

        private readonly secureRpc: SecureRpcService,

        @Optional()
        private readonly projectionService?: CatalogProjectionService,
    ) {}

    async getHomeCategories() {
        /*
         * ============================================================
         * 1. Lấy tất cả Category
         * ============================================================
         */

        const categories = await this.prisma.category.findMany({
            orderBy: {
                name: "asc",
            },
            select: {
                id: true,
                name: true,
                _count: {
                    select: {
                        services: {
                            where: {
                                status: "ACTIVE",
                                serviceType: "NORMAL",
                            },
                        },
                    },
                },
            },
        });

        const categoryResult: Category[] = categories.map((category) => ({
            id: category.id,
            name: category.name,
            totalService: category._count.services,
        }));

        /*
         * ============================================================
         * 2. Lấy ServicePrice mapping
         *
         * ServicePrice
         *      ↓
         * Service
         *      ↓
         * Provider
         *
         * Catalog Service tự lấy dữ liệu này từ DB của mình.
         * ============================================================
         */

        const prices = await this.prisma.servicePrice.findMany({
            where: {
                service: {
                    status: "ACTIVE",
                    serviceType: "NORMAL",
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

        const servicePriceMappings: ServicePriceMapping[] = prices.map(
            (price) => ({
                servicePriceId: price.id,
                serviceId: price.serviceId,
                providerId: price.service.providerId,
            }),
        );

        /*
         * Không có ServicePrice => không thể tìm popular service.
         */

        if (servicePriceMappings.length === 0) {
            return {
                categories: categoryResult,
                popularServices: [],
            };
        }

        /*
         * ============================================================
         * 3. Lấy danh sách ServicePrice / Service được sử dụng nhiều nhất
         *
         * Ưu tiên đọc từ Local Read Model (CatalogProjectionService — Wave 4A)
         * khi checkpoint đạt COMPLETED; chỉ fallback sang RPC tới Contract Service
         * trước khi projection sẵn sàng.
         *
         * Gateway không tham gia bước này nữa.
         * ============================================================
         */

        const serviceCountMap = new Map<
            string,
            {
                serviceId: string;
                providerId: string;
                count: number;
            }
        >();
        let degradedMeta: DegradedMeta | undefined;

        const uniqueServiceIds = Array.from(
            new Set(servicePriceMappings.map((item) => item.serviceId)),
        );
        const providerByServiceId = new Map(
            servicePriceMappings.map((item) => [item.serviceId, item.providerId] as const),
        );

        const usePopularityProjection =
            this.projectionService &&
            (await this.projectionService.isProjectionReady(CATALOG_PROJECTION_NAMES.POPULARITY));

        if (usePopularityProjection && this.projectionService) {
            const projRes = await this.projectionService.getPopularServicesFromProjection(
                uniqueServiceIds,
                20,
            );
            degradedMeta = projRes._meta;
            for (const row of projRes.data) {
                if (row.activeContractCount <= 0 && row.totalUsageCount <= 0) {
                    continue;
                }
                serviceCountMap.set(row.serviceId, {
                    serviceId: row.serviceId,
                    providerId: providerByServiceId.get(row.serviceId) || "",
                    count: row.activeContractCount > 0 ? row.activeContractCount : row.totalUsageCount,
                });
            }
        } else {
            const servicePriceIds = servicePriceMappings.map(
                (item) => item.servicePriceId,
            );

            const popular = await this.secureRpc.send<PopularServicePrice[]>(
                this.contractClient,
                {
                    cmd: CustomerPatterns.GET_POPULAR_SERVICES,
                },
                {
                    servicePriceIds,
                    limit: 20,
                },
            );

            if (!popular || popular.length === 0) {
                return {
                    categories: categoryResult,
                    popularServices: [],
                };
            }

            /*
             * ============================================================
             * 4. Mapping:
             *
             * servicePriceId
             *      ↓
             * serviceId
             *      ↓
             * providerId
             * ============================================================
             */

            const servicePriceMap = new Map<string, ServicePriceMapping>(
                servicePriceMappings.map((item) => [item.servicePriceId, item]),
            );

            /*
             * ============================================================
             * 5. Gom nhiều ServicePrice về cùng một Service
             *
             * Ví dụ:
             *
             * Service A
             * ├── Price A1 → 20
             * └── Price A2 → 10
             *
             * Service A = 30
             * ============================================================
             */

            for (const item of popular) {
                const mapping = servicePriceMap.get(item.servicePriceId);

                if (!mapping) {
                    continue;
                }

                const current = serviceCountMap.get(mapping.serviceId);

                if (current) {
                    current.count += item.count;
                } else {
                    serviceCountMap.set(mapping.serviceId, {
                        serviceId: mapping.serviceId,
                        providerId: mapping.providerId,
                        count: item.count,
                    });
                }
            }
        }

        /*
         * ============================================================
         * 6. Sắp xếp Service theo số lượt sử dụng
         * ============================================================
         */

        const sortedServices = Array.from(serviceCountMap.values()).sort(
            (a, b) => b.count - a.count,
        );

        if (sortedServices.length === 0) {
            return {
                categories: categoryResult,
                popularServices: [],
                ...(degradedMeta ? { _meta: degradedMeta } : {}),
            };
        }

        /*
         * ============================================================
         * 7. Lấy Service detail trực tiếp từ Catalog DB
         *
         * Không cần gọi RPC vì Catalog Service đang sở hữu dữ liệu
         * Service.
         * ============================================================
         */

        const serviceIds = sortedServices.map((item) => item.serviceId);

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

        if (services.length === 0) {
            return {
                categories: categoryResult,
                popularServices: [],
                ...(degradedMeta ? { _meta: degradedMeta } : {}),
            };
        }

        /*
         * ============================================================
         * 8. Lấy Provider IDs
         * ============================================================
         */

        const providerIds = [
            ...new Set(services.map((service) => service.providerId)),
        ];

        /*
         * ============================================================
         * 9. Lấy thông tin Provider (ưu tiên CatalogProviderProjection — Wave 4A,
         * fallback RPC tới Identity Service khi projection chưa COMPLETED).
         *
         * Gateway không còn gọi Identity Service.
         * ============================================================
         */

        let providers: Provider[] = [];
        const useProviderProjection =
            providerIds.length > 0 &&
            this.projectionService &&
            (await this.projectionService.isProjectionReady(CATALOG_PROJECTION_NAMES.PROVIDER));

        if (useProviderProjection && this.projectionService) {
            const provRes = await this.projectionService.getProvidersFromProjection(providerIds);
            providers = provRes.data.map((p) => ({
                id: p.id,
                providerName: p.providerName,
                logoUrl: p.logoUrl ?? "",
            }));
            if (provRes._meta) {
                degradedMeta = degradedMeta ?? provRes._meta;
            }
        } else if (providerIds.length > 0) {
            providers = await this.secureRpc.send<Provider[]>(
                this.identityClient,
                {
                    cmd: CustomerPatterns.GET_PROVIDER_IN_POPULAR,
                },
                {
                    providerIds,
                },
            );
        }

        /*
         * ============================================================
         * 10. Tạo Map Service
         * ============================================================
         */

        const serviceMap = new Map(
            services.map((service) => [
                service.id,
                {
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
                },
            ]),
        );

        /*
         * ============================================================
         * 11. Tạo Map Provider
         * ============================================================
         */

        const providerMap = new Map(
            providers.map((provider) => [provider.id, provider]),
        );

        /*
         * ============================================================
         * 12. Ghép dữ liệu
         *
         * Giữ nguyên thứ tự popular.
         *
         * Cuối cùng chỉ lấy 3 Service.
         * ============================================================
         */

        const popularServices: Array<
            PopularService & {
                provider: string;
            }
        > = sortedServices
            .map((item) => {
                const service = serviceMap.get(item.serviceId);

                if (!service) {
                    return null;
                }

                const provider = providerMap.get(service.providerId);

                return {
                    ...service,
                    provider: provider?.providerName ?? "",
                };
            })
            .filter(
                (
                    service,
                ): service is PopularService & {
                    provider: string;
                } => service !== null,
            )
            .slice(0, 3);

        /*
         * ============================================================
         * 13. Trả kết quả
         * ============================================================
         */

        return {
            categories: categoryResult,
            popularServices,
            ...(degradedMeta ? { _meta: degradedMeta } : {}),
        };
    }

    async getCategories(): Promise<MarketplaceCategoryDto[]> {
        const categories = await this.prisma.category.findMany({
            select: {
                id: true,
                name: true,
            },
            orderBy: {
                name: "asc",
            },
        });

        return [
            {
                id: "all",
                name: "Tất cả",
            },
            ...categories,
        ];
    }
}
