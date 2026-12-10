import { Controller } from "@nestjs/common";
import { CustomerIdentitiesService } from "./customer.identities.service";
import { MessagePattern, Payload } from "@nestjs/microservices";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";

@Controller()
export class CustomerIdentitiesController {
    constructor(private readonly service: CustomerIdentitiesService) {}

    @MessagePattern({ cmd: CustomerPatterns.GET_PROVIDER_IN_POPULAR })
    async getProvidersInPopularByIds(
        @Payload() payload: { providerIds: string[] },
    ) {
        return this.service.getProvidersInPopularByIds(payload.providerIds);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_PROVIDER_SUMMARY })
    async getProviderDetails(@Payload() payload: { providerIds: string[] }) {
        return this.service.getSummaryProviders(payload.providerIds);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_PROVIDER_DETAIL_FOR_CUSTOMER })
    async getProviderDetailForCustomer(
        @Payload() payload: { providerId: string },
    ) {
        return this.service.getProviderDetailForCustomer(payload.providerId);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_PROVIDER_IDENTITY_ID_FOR_CHAT })
    async getProviderIdentityIdForChat(@Payload() payload: { providerId: string }) {
        return this.service.getProviderIdentityIdForChat(payload.providerId);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_CONVERSATION_MEMBER_NAMES })
    async getConversationMemberNames(
        @Payload() payload: {
            identityIds: string[];
            providerIdentityIds?: string[];
        },
    ) {
        return this.service.getConversationMemberNames(
            payload.identityIds,
            payload.providerIdentityIds ?? [],
        );
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_CUSTOMER_INFORMATION })
    async getCustomerInformation(
        @Payload()
        payload: {
            customerId: string;
        },
    ) {
        return this.service.getCustomerInformation(payload.customerId);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_CUSTOMER_REFUND_PAYOUT_PROFILE })
    async getCustomerRefundPayoutProfile(@Payload() payload: { customerId: string }) {
        return this.service.getCustomerRefundPayoutProfile(payload.customerId);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_BANKS })
    async getBanks() {
        return this.service.getBanks();
    }

    @MessagePattern({ cmd: CustomerPatterns.UPDATE_CUSTOMER_BANK_ACCOUNT })
    async updateCustomerBankAccount(
        @Payload() payload: { customerId: string; bankId: number; numberCard: string },
    ) {
        return this.service.updateCustomerBankAccount(payload);
    }

    @MessagePattern({ cmd: CustomerPatterns.LOOKUP_CUSTOMER_BANK_ACCOUNT })
    async lookupCustomerBankAccount(
        @Payload() payload: {
            customerId: string;
            bankId: number;
            numberCard: string;
        },
    ) {
        return this.service.lookupCustomerBankAccount(payload);
    }

    @MessagePattern({ cmd: CustomerPatterns.LOOKUP_CUSTOMER_BANK_ACCOUNT_LEGACY })
    async lookupCustomerBankAccountLegacy(
        @Payload() payload: {
            customerId: string;
            bankId: number;
            numberCard: string;
        },
    ) {
        return this.service.lookupCustomerBankAccountLegacy(payload);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_SIGNATURE_INFOR })
    async getSignatureInfo(
        @Payload()
        payload: {
            identityId: string;
        },
    ) {
        return this.service.getSignatureInfo(payload.identityId);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_PROVIDERS_FULL })
    async getProvidersFull(@Payload() payload: { providerIds: string[] }) {
        return this.service.getProvidersFull(payload.providerIds);
    }
}
