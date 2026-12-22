import { Controller } from "@nestjs/common";
import { MessagePattern, Payload } from "@nestjs/microservices";
import { CustomerViolationsService } from "./customer.violations.service";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";

@Controller()
export class CustomerViolationsController {
    constructor(private readonly service: CustomerViolationsService) { }

    @MessagePattern({ cmd: CustomerPatterns.GET_VIOLATION_RULES })
    async getViolationRules() {
        return this.service.getViolationRules();
    }

    @MessagePattern({ cmd: CustomerPatterns.CREATE_VIOLATION_REPORT })
    async createViolationReport(
        @Payload()
        payload: {
            customerId: string;
            contractId: string;
            serviceId: string;
            violationRuleId: string;
            description: string;
            occurredAt: string;
            evidenceUrls?: string[];
            idempotencyKey: string;
        },
    ) {
        return this.service.createViolationReport(payload);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_VIOLATION_REPORTS })
    async getViolationReports(
        @Payload() payload: { customerId: string; view?: string; status?: string },
    ) {
        return this.service.getViolationReports(payload);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_VIOLATION_REPORT })
    async getViolationReport(
        @Payload() payload: { customerId: string; violationCaseId: string },
    ) {
        return this.service.getViolationReport(payload);
    }

    @MessagePattern({ cmd: CustomerPatterns.CANCEL_VIOLATION_REPORT })
    async cancelViolationReport(
        @Payload() payload: { customerId: string; violationCaseId: string; idempotencyKey: string },
    ) {
        return this.service.cancelViolationReport(payload);
    }

    @MessagePattern({ cmd: CustomerPatterns.CREATE_VIOLATION_APPEAL })
    async createViolationAppeal(
        @Payload() payload: { customerId: string; violationCaseId: string; reason: string; idempotencyKey: string },
    ) {
        return this.service.createViolationAppeal(payload);
    }

    @MessagePattern({ cmd: CustomerPatterns.ADMIN_LIST_VIOLATION_APPEALS })
    async listAdminViolationAppeals() {
        return this.service.listAdminViolationAppeals();
    }

    @MessagePattern({ cmd: CustomerPatterns.ADMIN_REVIEW_VIOLATION_APPEAL })
    async reviewAdminViolationAppeal(@Payload() payload: { appealId: string; adminId: string; decision: "APPROVED" | "REJECTED"; resolutionNote?: string }) {
        return this.service.reviewAdminViolationAppeal(payload);
    }

    @MessagePattern({ cmd: CustomerPatterns.ADMIN_GET_VIOLATION_DISPUTE_RESOLUTION })
    async getAdminDisputeResolution(@Payload() payload: { violationCaseId: string }) {
        return this.service.getAdminDisputeResolution(payload.violationCaseId);
    }

    @MessagePattern({ cmd: CustomerPatterns.ADMIN_RESOLVE_VIOLATION_DISPUTE })
    async resolveAdminDispute(@Payload() payload: {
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
        restrictionScopeType?: "PLATFORM" | "PROVIDER" | "SERVICE";
        restrictionDays?: number;
        terminateContract?: boolean;
    }) {
        return this.service.resolveAdminDispute(payload);
    }
}
