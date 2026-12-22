import {
    CUSTOMER_CONTRACT_ENDPOINT,
    CUSTOMER_CONTRACTS,
} from "@app/common/constants/customer.endpoint";
import {
    Body,
    Controller,
    Get,
    Param,
    Post,
    Query,
    Req,
    UseGuards,
} from "@nestjs/common";
import { CustomerContractsService } from "./contracts.service";
import { CurrentUser, JwtAuthGuard, RequireFreshAuth } from "@app/common";
import { FreshAuthGuard } from "../../../auth/fresh-auth.guard";
import { IdempotencyGuard } from "@app/common/guards/idempotency.guard";
import type { Request } from "express";
import {
    CreateServiceBookingDto,
    GetCustomerServicesDto,
} from "@app/common/dto/customer/contract";
import { CurrentUserPayload } from "apps/api-gateway/src/provider/provider.controller";

@Controller(CUSTOMER_CONTRACTS)
export class CustomerContractsController {
    constructor(private readonly service: CustomerContractsService) {}

    @UseGuards(JwtAuthGuard, FreshAuthGuard, IdempotencyGuard)
    @RequireFreshAuth()
    @Post(CUSTOMER_CONTRACT_ENDPOINT.CREATE_SERVICE_BOOKING)
    async createServiceBooking(
        @CurrentUser() user: CurrentUserPayload,
        @Body() dto: CreateServiceBookingDto,
        @Req() request: Request & { idempotencyKey: string },
    ) {
        return this.service.createServiceBooking(user.id, user.email, dto, request.idempotencyKey);
    }

    @UseGuards(JwtAuthGuard)
    @Get(CUSTOMER_CONTRACT_ENDPOINT.GET_USED_SERVICES)
    async getUsedServices(
        @CurrentUser("id") customerId: string,
        @Query() query: GetCustomerServicesDto,
    ) {
        return this.service.getUsedServices(customerId, query);
    }

    @UseGuards(JwtAuthGuard)
    @Get(CUSTOMER_CONTRACT_ENDPOINT.GET_USED_SERVICES + "/:contractId/detail")
    async getUsedServiceDetail(
        @CurrentUser("id") customerId: string,
        @Param("contractId") contractId: string,
    ) {
        return this.service.getUsedServiceDetail(customerId, contractId);
    }

    @UseGuards(JwtAuthGuard)
    @Post(CUSTOMER_CONTRACT_ENDPOINT.CONFIRM_TERMS)
    async confirmContractTerms(
        @CurrentUser("id") customerId: string,
        @Param("contractId") contractId: string,
    ) {
        return this.service.confirmContractTerms(customerId, contractId);
    }

    @UseGuards(JwtAuthGuard, FreshAuthGuard)
    @RequireFreshAuth()
    @Post(CUSTOMER_CONTRACT_ENDPOINT.CANCEL_SERVICE)
    @UseGuards(IdempotencyGuard)
    async cancelService(
        @CurrentUser("id") customerId: string,
        @Param("contractId") contractId: string,
        @Req() request: Request & { idempotencyKey: string },
    ) {
        return this.service.cancelService(customerId, contractId, request.idempotencyKey);
    }

    @UseGuards(JwtAuthGuard, FreshAuthGuard)
    @RequireFreshAuth()
    @Post(CUSTOMER_CONTRACT_ENDPOINT.REQUEST_CONTRACT_RENEWAL)
    @UseGuards(IdempotencyGuard)
    async requestContractRenewal(
        @CurrentUser("id") customerId: string,
        @Param("contractId") contractId: string,
        @Body() body: { requestedEndDate: string },
        @Req() request: Request & { idempotencyKey: string },
    ) {
        return this.service.requestContractRenewal(
            customerId,
            contractId,
            body.requestedEndDate,
            request.idempotencyKey,
        );
    }

    @UseGuards(JwtAuthGuard)
    @Get(CUSTOMER_CONTRACT_ENDPOINT.VIEW_CONTRACT)
    async viewContract(
        @Param("contractId") contractId: string,
        @CurrentUser("id") identityId: string,
    ) {
        return this.service.viewContract(contractId, identityId);
    }
}
