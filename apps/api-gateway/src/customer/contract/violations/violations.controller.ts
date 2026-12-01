import {
    CUSTOMER_VIOLATIONS,
    CUSTOMER_VIOLATION_REPORTS_ROUTE,
    CUSTOMER_VIOLATION_REPORT_DETAIL_ROUTE,
    CUSTOMER_VIOLATION_REPORT_CANCEL_ROUTE,
    CUSTOMER_VIOLATION_REPORT_APPEAL_ROUTE,
} from "@app/common/constants/customer.endpoint";
import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { CustomerViolationsService } from "./violations.service";
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from "@app/common";
import { CreateCustomerViolationDto } from "./dto/create-customer-violation.dto";
import { CreateCustomerViolationAppealDto } from "./dto/create-customer-violation-appeal.dto";
import { CustomerViolationReportsQueryDto } from "./dto/customer-violation-reports-query.dto";

@Controller(CUSTOMER_VIOLATIONS)
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("CUSTOMER")
export class CustomerViolationsController {
    constructor(private readonly service: CustomerViolationsService) {}

    @Get()
    async getViolationRules() {
        return this.service.getViolationRules();
    }

    @Post(CUSTOMER_VIOLATION_REPORTS_ROUTE)
    async createViolationReport(
        @CurrentUser("id") customerId: string,
        @Body() dto: CreateCustomerViolationDto,
    ) {
        return this.service.createViolationReport(customerId, dto);
    }

    @Get(CUSTOMER_VIOLATION_REPORTS_ROUTE)
    async getViolationReports(
        @CurrentUser("id") customerId: string,
        @Query() query: CustomerViolationReportsQueryDto,
    ) {
        return this.service.getViolationReports(customerId, query);
    }

    @Get(CUSTOMER_VIOLATION_REPORT_DETAIL_ROUTE)
    async getViolationReport(
        @CurrentUser("id") customerId: string,
        @Param("id") violationCaseId: string,
    ) {
        return this.service.getViolationReport(customerId, violationCaseId);
    }

    @Patch(CUSTOMER_VIOLATION_REPORT_CANCEL_ROUTE)
    async cancelViolationReport(
        @CurrentUser("id") customerId: string,
        @Param("id") violationCaseId: string,
    ) {
        return this.service.cancelViolationReport(customerId, violationCaseId);
    }

    @Post(CUSTOMER_VIOLATION_REPORT_APPEAL_ROUTE)
    async createViolationAppeal(
        @CurrentUser("id") customerId: string,
        @Param("id") violationCaseId: string,
        @Body() dto: CreateCustomerViolationAppealDto,
    ) {
        return this.service.createViolationAppeal(customerId, violationCaseId, dto);
    }
}
