import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { GatewayProxyService } from '../../../proxy/gateway-proxy.service';
import { Inject, Injectable } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { CreateCustomerViolationDto } from "./dto/create-customer-violation.dto";
import { AuditEmitterService } from "../../../shared/audit-emitter.service";

@Injectable()
export class CustomerViolationsService {
    constructor(
        @Inject("CONTRACT_SERVICE")
        private readonly contractClient: ClientProxy,

        private readonly proxy: GatewayProxyService,

        private readonly auditEmitter: AuditEmitterService,
    ) {}

    async getViolationRules() {
        return this.proxy.send(
            this.contractClient,
            { cmd: CustomerPatterns.GET_VIOLATION_RULES },
            {},
        );
    }

    async createViolationReport(
        customerId: string,
        dto: CreateCustomerViolationDto,
        idempotencyKey: string,
    ) {
        const result = await this.proxy.send(
            this.contractClient,
            { cmd: CustomerPatterns.CREATE_VIOLATION_REPORT },
            { ...dto, customerId, idempotencyKey },
        );

        // Fire-and-forget audit emit sau khi tạo báo cáo vi phạm thành công
        this.auditEmitter.emit({
            userId: customerId,
            serviceName: "contract-service",
            action: "CREATE_VIOLATION",
            entityType: "Violation",
            entityId:
                (result as any)?.id ??
                (result as any)?.violationCaseId ??
                (result as any)?.data?.id,
            description: `Khách hàng báo cáo vi phạm: ${dto.description}`,
        });

        return result;
    }

    async getViolationReports(
        customerId: string,
        query: { view?: string; status?: string },
    ) {
        return this.proxy.send(
            this.contractClient,
            { cmd: CustomerPatterns.GET_VIOLATION_REPORTS },
            { ...query, customerId },
        );
    }

    async getViolationReport(customerId: string, violationCaseId: string) {
        return this.proxy.send(
            this.contractClient,
            { cmd: CustomerPatterns.GET_VIOLATION_REPORT },
            { customerId, violationCaseId },
        );
    }

    async cancelViolationReport(customerId: string, violationCaseId: string, idempotencyKey: string) {
        return this.proxy.send(
            this.contractClient,
            { cmd: CustomerPatterns.CANCEL_VIOLATION_REPORT },
            { customerId, violationCaseId, idempotencyKey },
        );
    }

    async createViolationAppeal(
        customerId: string,
        violationCaseId: string,
        dto: { reason: string },
        idempotencyKey: string,
    ) {
        return this.proxy.send(
            this.contractClient,
            { cmd: CustomerPatterns.CREATE_VIOLATION_APPEAL },
            { customerId, violationCaseId, reason: dto.reason, idempotencyKey },
        );
    }
}
