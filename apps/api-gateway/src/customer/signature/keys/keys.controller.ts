import { CUSTOMER_KEYS } from "@app/common/constants/customer.endpoint";
import { Body, Controller, Post, Req, UseGuards } from "@nestjs/common";
import { CustomerKeysService } from "./keys.service";
import { CreateSignatureKeyDto, CreateSignatureKeyResponse } from "@app/common/dto/customer/signature";
import { CurrentUser, JwtAuthGuard, RequireFreshAuth } from "@app/common";
import { IdempotencyGuard } from "@app/common/guards/idempotency.guard";
import type { Request } from "express";
import { FreshAuthGuard } from "../../../auth/fresh-auth.guard";
import { CurrentUserPayload } from "apps/api-gateway/src/provider/provider.controller";

@Controller(CUSTOMER_KEYS)
export class CustomerKeysController {
    constructor(private readonly service: CustomerKeysService) {}

    @UseGuards(JwtAuthGuard, FreshAuthGuard, IdempotencyGuard)
    @RequireFreshAuth()
    @Post()
    async createKey(
        @Body() dto: CreateSignatureKeyDto,
        @CurrentUser() user: CurrentUserPayload,
        @Req() request: Request & { idempotencyKey: string },
    ): Promise<CreateSignatureKeyResponse> {
        const identityId = user.id;

        return this.service.createKey(identityId, dto, request.idempotencyKey);
    }
}
