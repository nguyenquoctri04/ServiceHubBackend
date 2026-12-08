import { CUSTOMER_IDENTITIES, CUSTOMER_IDENTITY_ENDPOINT } from "@app/common/constants/customer.endpoint";
import { Body, Controller, Get, Param, Post, UseGuards } from "@nestjs/common";
import { CustomerIdentitiesService } from "./identities.service";
import { CurrentUser, JwtAuthGuard, OptionalJwtAuthGuard, Roles } from "@app/common";
import { CurrentUserPayload } from "apps/api-gateway/src/provider/provider.controller";
import { UpdateCustomerBankAccountDto } from "@app/common/dto/customer/identity/update-customer-bank-account.dto";
import { LookupCustomerBankAccountDto } from "@app/common/dto/customer/identity/lookup-customer-bank-account.dto";

@Controller(CUSTOMER_IDENTITIES)
@UseGuards(JwtAuthGuard)
export class CustomerIdentitiesController {
    constructor(private readonly service: CustomerIdentitiesService) {}

    /** GET /api/customer/identity/identities/me — lấy profile + IdentityDocument */
    @Get("me")
    async getMyProfile(@CurrentUser() user: CurrentUserPayload) {
        return this.service.getMyProfile(user.id);
    }

    @UseGuards(OptionalJwtAuthGuard)
    @Get(CUSTOMER_IDENTITY_ENDPOINT.FETCH_PROVIDER_DETAIL)
    async getProviderDetail(
        @Param("id") id: string,
        @CurrentUser("id") customerId: string | null,
    ) {
        return this.service.getProviderDetail(id, customerId ?? undefined);
    }

    @Get(CUSTOMER_IDENTITY_ENDPOINT.FETCH_CUSTOMER_INFORMATION)
    @UseGuards(JwtAuthGuard)
    async getCustomerInformation(@CurrentUser() user: CurrentUserPayload) {
        if (!user) {
            throw new Error("Tài khoản không hợp lệ");
        }

        return this.service.getCustomerInformation(user.id);
    }

    @Get(CUSTOMER_IDENTITY_ENDPOINT.BANKS)
    @Roles("CUSTOMER")
    async getBanks() {
        return this.service.getBanks();
    }

    @Post(CUSTOMER_IDENTITY_ENDPOINT.BANK_ACCOUNT)
    @Roles("CUSTOMER")
    async updateBankAccount(
        @CurrentUser() user: CurrentUserPayload,
        @Body() dto: UpdateCustomerBankAccountDto,
    ) {
        return this.service.updateBankAccount(user.id, dto);
    }

    @Post(CUSTOMER_IDENTITY_ENDPOINT.BANK_ACCOUNT_LOOKUP)
    @Roles("CUSTOMER")
    async lookupBankAccount(
        @CurrentUser() user: CurrentUserPayload,
        @Body() dto: LookupCustomerBankAccountDto,
    ) {
        return this.service.lookupBankAccount(user.id, dto);
    }

    @Post(CUSTOMER_IDENTITY_ENDPOINT.BANK_ACCOUNT_LOOKUP_LEGACY)
    @Roles("CUSTOMER")
    async lookupBankAccountLegacy(
        @CurrentUser() user: CurrentUserPayload,
        @Body() dto: LookupCustomerBankAccountDto,
    ) {
        return this.service.lookupBankAccountLegacy(user.id, dto);
    }
}
