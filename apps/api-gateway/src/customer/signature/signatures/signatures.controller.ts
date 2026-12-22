import { Body, Controller, Get, Param, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { JwtAuthGuard, CurrentUser, RequireFreshAuth } from "@app/common";
import { IdempotencyGuard } from "@app/common/guards/idempotency.guard";
import { FreshAuthGuard } from "../../../auth/fresh-auth.guard";
import { SignContractFileDto } from "@app/common/dto/customer/signature";
import { CustomerSignaturesService } from "./signatures.service";
import { CUSTOMER_SIGNATURE_ENDPOINT, CUSTOMER_SIGNATURES } from "@app/common/constants/customer.endpoint";

@Controller(CUSTOMER_SIGNATURES)
export class CustomerSignaturesController {
    constructor(private readonly service: CustomerSignaturesService) {}

    @Post("sign")
    @UseGuards(JwtAuthGuard, FreshAuthGuard, IdempotencyGuard)
    @RequireFreshAuth()
    async signContract(
        @CurrentUser("id") identityId: string,
        @Body() dto: SignContractFileDto,
        @Req() request: Request & { idempotencyKey: string },
    ) {
        return this.service.signContract(identityId, dto, request.idempotencyKey);
    }
}
