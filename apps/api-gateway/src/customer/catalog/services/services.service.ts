import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { GatewayProxyService } from '../../../proxy/gateway-proxy.service';
import {
    GetRelatedServicesDto,
    MarketplaceServicesQueryDto,
    ServiceDetailData,
} from "@app/common/dto/customer/catalog";
import { Inject, Injectable } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { CurrentUserPayload } from "apps/api-gateway/src/provider/provider.controller";
import { CreateServiceReportDto } from "./dto/create-service-report.dto";

@Injectable()
export class CustomerServicesService {
    constructor(
        @Inject("CATALOG_SERVICE")
        private readonly catalogClient: ClientProxy,
        private readonly proxy: GatewayProxyService,
    ) {}

    async getServices(
        query: MarketplaceServicesQueryDto,
        user: CurrentUserPayload | null,
    ) {
        return this.proxy.send(
            this.catalogClient,
            {
                cmd: CustomerPatterns.GET_SERVICES,
            },
            { query: query, customerId: user?.id ?? null },
        );
    }

    async getCategories() {
        return this.proxy.send(
            this.catalogClient,
            {
                cmd: CustomerPatterns.GET_CATEGORIES,
            },
            {},
        );
    }

    async getDetail(
        serviceId: string,
        customerId: string | null,
    ): Promise<ServiceDetailData | null> {
        return this.proxy.send(
            this.catalogClient,
            { cmd: CustomerPatterns.GET_SERVICE_DETAIL },
            { serviceId: serviceId, customerId: customerId },
        );
    }

    async getRelated(
        serviceId: string,
        dto: GetRelatedServicesDto,
        user: CurrentUserPayload | null,
    ): Promise<ServiceDetailData[]> {
        return this.proxy.send(
            this.catalogClient,
            { cmd: CustomerPatterns.GET_RELATED_SERVICES },
            { serviceId, ...dto, customerId: user?.id ?? null },
        );
    }

    async createServiceReport(
        serviceId: string,
        reporterId: string,
        dto: CreateServiceReportDto,
    ) {
        return this.proxy.send(
            this.catalogClient,
            { cmd: CustomerPatterns.CREATE_SERVICE_REPORT },
            { serviceId, reporterId, reason: dto.reason, type: "CUSTOMER_CLOSE" },
        );
    }

    async getMyServiceReports(reporterId: string) {
        return this.proxy.send(
            this.catalogClient,
            { cmd: CustomerPatterns.GET_MY_SERVICE_REPORTS },
            { reporterId },
        );
    }
}
