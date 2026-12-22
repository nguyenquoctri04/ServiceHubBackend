import { Controller, NotFoundException } from "@nestjs/common";
import { CustomerContractsService } from "./customer.contracts.service";
import { MessagePattern, Payload, RpcException } from "@nestjs/microservices";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { CreateServiceBookingCommand } from "@app/common/dto/customer/contract";

@Controller()
export class CustomerContractsController {
    constructor(private readonly service: CustomerContractsService) { }

    @MessagePattern({
        cmd: CustomerPatterns.GET_POPULAR_SERVICES,
    })
    async getPopularServices(
        @Payload()
        payload: {
            servicePriceIds: string[];
            limit: number;
        },
    ) {
        return this.service.getPopularServices(
            payload.servicePriceIds,
            payload.limit,
        );
    }

    @MessagePattern({
        cmd: CustomerPatterns.GET_MARKETPLACE_RESTRICTIONS,
    })
    async getMarketplaceRestrictions(data: {
        customerId: string;
        serviceIds: string[];
        providerIds: string[];
    }) {
        return this.service.getMarketplaceRestrictions(data);
    }

    @MessagePattern({ cmd: CustomerPatterns.CHECK_SERVICE_ACCESS })
    async checkServiceAccess(
        @Payload()
        payload: {
            serviceId: string;
            providerId: string;
            customerId?: string;
        },
    ) {
        return this.service.checkServiceAccess(
            payload.serviceId,
            payload.providerId,
            payload.customerId,
        );
    }

    @MessagePattern({ cmd: CustomerPatterns.CHECK_PROVIDER_ACCESS })
    async checkProviderAccess(
        @Payload() payload: { providerId: string; customerId?: string },
    ) {
        return this.service.checkProviderAccess(
            payload.providerId,
            payload.customerId,
        );
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_PROVIDER_SERVICE_INSIGHTS })
    async getProviderServiceInsights(
        @Payload()
        payload: {
            items: Array<{ serviceId: string; servicePriceIds: string[] }>;
            customerId?: string;
        },
    ) {
        return this.service.getProviderServiceInsights(
            payload.items,
            payload.customerId,
        );
    }

    @MessagePattern({ cmd: CustomerPatterns.CREATE_SERVICE_BOOKING })
    async createServiceBooking(
        @Payload()
        command: CreateServiceBookingCommand,
    ) {
        return this.service.createServiceBooking(command);
    }

    @MessagePattern({
        cmd: CustomerPatterns.GET_CONTRACT_FILE_HASH_FOR_SIGNING,
    })
    async getContractFileHashForSigning(
        @Payload() payload: { contractFileId: string; identityId: string },
    ) {
        return this.service.getContractFileHashForSigning(
            payload.contractFileId,
            payload.identityId,
        );
    }

    @MessagePattern({
        cmd: CustomerPatterns.GET_CONTRACT_FILE_HASH_FOR_VERIFY,
    })
    async getContractFileHashForVerify(input: { contractFileId: string }) {
        return this.service.getContractFileHashForVerify(input.contractFileId);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_USED_SERVICES })
    async getUsedServices(
        @Payload()
        payload: {
            customerId: string;
            status?: string;
            page: number;
            pageSize: number;
        },
    ) {
        return this.service.getUsedServices(payload.customerId, {
            status: payload.status,
            page: payload.page,
            pageSize: payload.pageSize,
        });
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_DUE_RECURRING_BILLING_PERIODS })
    async getDueRecurringBillingPeriods() {
        return this.service.getDueRecurringBillingPeriods();
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_RECURRING_BILLING_PERIOD_FOR_DATE })
    async getRecurringBillingPeriodForDate(@Payload() payload: { contractId: string; readingDate: string }) {
        return this.service.getRecurringBillingPeriodForDate(payload.contractId, payload.readingDate);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_CONTRACT_SETTLEMENT_CONTEXT })
    async getContractSettlementContext(@Payload() payload: { contractId: string }) {
        return this.service.getContractSettlementContext(payload.contractId);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_CONTRACT_STATUSES_BY_IDS })
    async getContractStatusesByIds(
        @Payload() payload: { contractIds: string[] },
    ) {
        return this.service.getContractStatusesByIds(payload.contractIds);
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_USED_SERVICE_DETAIL })
    async getUsedServiceDetail(
        @Payload() payload: { customerId: string; contractId: string },
    ) {
        const result = await this.service.getUsedServiceDetail(
            payload.customerId,
            payload.contractId,
        );
        if (!result) {
            throw new RpcException(
                new NotFoundException("Không tìm thấy dịch vụ."),
            );
        }
        return result;
    }

    @MessagePattern({ cmd: CustomerPatterns.CONFIRM_CONTRACT_TERMS })
    async confirmContractTerms(
        @Payload() payload: { customerId: string; contractId: string },
    ) {
        return this.service.confirmContractTerms(
            payload.customerId,
            payload.contractId,
        );
    }

    @MessagePattern({ cmd: CustomerPatterns.CANCEL_CUSTOMER_CONTRACT })
    async cancelCustomerContract(
        @Payload() payload: { customerId: string; contractId: string; idempotencyKey: string },
    ) {
        return this.service.cancelService(
            payload.customerId,
            payload.contractId,
            payload.idempotencyKey,
        );
    }

    @MessagePattern({ cmd: CustomerPatterns.CREATE_CONTRACT_RENEWAL_REQUEST })
    async createContractRenewalRequest(
        @Payload() payload: {
            customerId: string;
            contractId: string;
            requestedEndDate: string;
            idempotencyKey: string;
        },
    ) {
        return this.service.requestContractRenewal(
            payload.customerId,
            payload.contractId,
            payload.requestedEndDate,
            payload.idempotencyKey,
        );
    }

    @MessagePattern({ cmd: CustomerPatterns.GET_CONTRACT_FILE_FOR_VIEWING })
    async getContractFileForViewing(
        @Payload() payload: { contractId: string; identityId: string },
    ) {
        return this.service.getContractFileForViewing(
            payload.contractId,
            payload.identityId,
        );
    }

    @MessagePattern({
        cmd: CustomerPatterns.ACTIVATE_CONTRACT_AFTER_CUSTOMER_SIGN,
    })
    async activateContractAfterCustomerSign(input: { contractFileId: string }) {
        return this.service.activateContractAfterCustomerSign(
            input.contractFileId,
        );
    }

    @MessagePattern({
        cmd: CustomerPatterns.ACTIVATE_CONTRACT_AFTER_PREPAYMENT,
    })
    async activateContractAfterPrepayment(input: { contractId: string }) {
        return this.service.activateContractAfterPrepayment(input.contractId);
    }

    @MessagePattern({
        cmd: CustomerPatterns.NOTIFY_CONTRACT_PROVIDER_SIGNED,
    })
    async notifyContractProviderSigned(input: {
        contractId: string;
        providerId: string;
        customerId: string;
    }) {
        return this.service.notifyContractProviderSigned(input);
    }
}
