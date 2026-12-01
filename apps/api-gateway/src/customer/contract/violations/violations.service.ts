import { SecureRpcService } from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { Inject, Injectable } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { CreateCustomerViolationDto } from "./dto/create-customer-violation.dto";

@Injectable()
export class CustomerViolationsService {
    constructor(
        @Inject("CONTRACT_SERVICE")
        private readonly contractClient: ClientProxy,

        private readonly secureRpc: SecureRpcService,
    ) {}

    async getViolationRules() {
        return this.secureRpc.send(
            this.contractClient,
            { cmd: CustomerPatterns.GET_VIOLATION_RULES },
            {},
        );
    }

    async createViolationReport(
        customerId: string,
        dto: CreateCustomerViolationDto,
    ) {
        return this.secureRpc.send(
            this.contractClient,
            { cmd: CustomerPatterns.CREATE_VIOLATION_REPORT },
            { ...dto, customerId },
        );
    }

    async getViolationReports(
        customerId: string,
        query: { view?: string; status?: string },
    ) {
        return this.secureRpc.send(
            this.contractClient,
            { cmd: CustomerPatterns.GET_VIOLATION_REPORTS },
            { ...query, customerId },
        );
    }

    async getViolationReport(customerId: string, violationCaseId: string) {
        return this.secureRpc.send(
            this.contractClient,
            { cmd: CustomerPatterns.GET_VIOLATION_REPORT },
            { customerId, violationCaseId },
        );
    }

    async cancelViolationReport(customerId: string, violationCaseId: string) {
        return this.secureRpc.send(
            this.contractClient,
            { cmd: CustomerPatterns.CANCEL_VIOLATION_REPORT },
            { customerId, violationCaseId },
        );
    }

    async createViolationAppeal(
        customerId: string,
        violationCaseId: string,
        dto: { reason: string },
    ) {
        return this.secureRpc.send(
            this.contractClient,
            { cmd: CustomerPatterns.CREATE_VIOLATION_APPEAL },
            { customerId, violationCaseId, reason: dto.reason },
        );
    }
}
