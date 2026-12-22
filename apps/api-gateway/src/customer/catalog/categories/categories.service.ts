import { Inject, Injectable } from "@nestjs/common";
import { GatewayProxyService } from '../../../proxy/gateway-proxy.service';
import { ClientProxy } from "@nestjs/microservices";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";

@Injectable()
export class CustomerCategoriesService {
    constructor(
        @Inject("CATALOG_SERVICE")
        private readonly catalogClient: ClientProxy,

        private readonly proxy: GatewayProxyService,
    ) {}

    async fetchHome() {
        return this.proxy.send(
            this.catalogClient,
            {
                cmd: CustomerPatterns.GET_HOME_CATEGORIES,
            },
            {},
        );
    }

    fetchCategories() {
        return this.proxy.send(
            this.catalogClient,
            { cmd: CustomerPatterns.GET_CATEGORIES },
            {},
        );
    }
}
