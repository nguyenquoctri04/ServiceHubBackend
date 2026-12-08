import { Inject, Injectable, HttpException, NotFoundException } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { NotificationPatterns, SecureRpcService } from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import {
    AccountSettings,
    ProviderCatalogDetailRpcResult,
    ProviderDetail,
    ProviderIdentityDetailRpcResult,
} from "@app/common/dto/customer/identity";

@Injectable()
export class CustomerIdentitiesService {
    constructor(
        @Inject("IDENTITY_SERVICE")
        private readonly identityClient: ClientProxy,

        @Inject("CATALOG_SERVICE")
        private readonly catalogClient: ClientProxy,

        @Inject("CONTRACT_SERVICE")
        private readonly contractClient: ClientProxy,

        @Inject("SIGNATURE_SERVICE")
        private readonly signatureClient: ClientProxy,

        @Inject("NOTIFICATION_SERVICE")
        private readonly notificationClient: ClientProxy,

        private readonly secureRpc: SecureRpcService,
    ) {}

    /** GET /api/customer/identity/identities/me — profile + IdentityDocument */
    async getMyProfile(identityId: string) {
        try {
            return await this.secureRpc.send(
                this.identityClient,
                { cmd: "identities.getMyProfile" },
                { id: identityId },
            );
        } catch (err: any) {
            const msg = err?.message || err?.response?.message || "Lỗi lấy thông tin cá nhân";
            const status =
                typeof err?.statusCode === "number" ? err.statusCode
                : typeof err?.status === "number" ? err.status
                : 400;
            throw new HttpException(msg, status);
        }
    }

    /** GET provider detail for public service-detail page */
    async getProviderDetail(
        providerId: string,
        customerId?: string,
    ): Promise<ProviderDetail> {

        const { blocked } = await this.secureRpc.send<{ blocked: boolean }>(
            this.contractClient,
            { cmd: CustomerPatterns.CHECK_PROVIDER_ACCESS },
            { providerId, customerId },
        );

        if (blocked) {
            throw new NotFoundException("Không tìm thấy nhà cung cấp.");
        }

        let identityResult: ProviderIdentityDetailRpcResult;
        try {
            identityResult =
                await this.secureRpc.send<ProviderIdentityDetailRpcResult>(
                    this.identityClient,
                    { cmd: CustomerPatterns.GET_PROVIDER_DETAIL_FOR_CUSTOMER },
                    { providerId },
                );
        } catch (err: any) {
            throw new NotFoundException(
                err?.message || "Không tìm thấy nhà cung cấp.",
            );
        }

        const catalogResult =
            await this.secureRpc.send<ProviderCatalogDetailRpcResult>(
                this.catalogClient,
                { cmd: CustomerPatterns.GET_PROVIDER_SERVICES_AND_PROPERTIES },
                { providerId, customerId },
            );

        return {
            provider: identityResult.provider,
            services: catalogResult.services,
            properties: catalogResult.properties,
            legalDocuments: identityResult.legalDocuments,
            stats: {
                serviceCount: catalogResult.serviceCount,
                propertyCount: catalogResult.propertyCount,
                verifiedDocumentCount: identityResult.verifiedDocumentCount,
            },
        };
    }

    async getCustomerInformation(customerId: string): Promise<AccountSettings> {
        const [identityInformation, digitalSignature] = await Promise.all([
            this.secureRpc.send(
                this.identityClient,
                { cmd: CustomerPatterns.GET_CUSTOMER_INFORMATION },
                { customerId },
            ),

            // Signature Service có thể không chạy trong môi trường dev —
            // dùng allSettled để tránh block toàn bộ request khi service offline
            this.secureRpc
                .send(
                    this.signatureClient,
                    { cmd: CustomerPatterns.GET_DIGITAL_SIGNATURE_IN_SETTING },
                    { identityId: customerId },
                )
                .catch(() => null),
        ]);

        return {
            identity: identityInformation.identity,

            personalInfo: identityInformation.personalInfo,

            contactInfo: identityInformation.contactInfo,

            identityVerification: identityInformation.identityVerification,

            bankAccount: identityInformation.bankAccount,

            digitalSignature,
        };
    }

    async getBanks() {
        return this.secureRpc.send(
            this.identityClient,
            { cmd: CustomerPatterns.GET_BANKS },
            {},
        );
    }

    async updateBankAccount(customerId: string, dto: { bankId: number; numberCard: string }) {
        try {
            return await this.secureRpc.send(
                this.identityClient,
                { cmd: CustomerPatterns.UPDATE_CUSTOMER_BANK_ACCOUNT },
                { customerId, ...dto },
            );
        } catch (err: any) {
            const msg = err?.message || err?.response?.message || "Không thể cập nhật tài khoản ngân hàng.";
            const status = typeof err?.statusCode === "number" ? err.statusCode
                : typeof err?.status === "number" ? err.status
                : 400;
            throw new HttpException(msg, status);
        }
    }

    async lookupBankAccount(
        customerId: string,
        dto: { bankId: number; numberCard: string; requestId: string },
    ) {
        const payload = { customerId, bankId: dto.bankId, numberCard: dto.numberCard };
        try {
            const result = await this.secureRpc.send<{ accountName: string }>(
                this.identityClient,
                { cmd: CustomerPatterns.LOOKUP_CUSTOMER_BANK_ACCOUNT },
                payload,
                30000,
            );

            let delivered = false;
            try {
                await this.secureRpc.send(
                    this.notificationClient,
                    { cmd: NotificationPatterns.BANK_ACCOUNT_LOOKUP_RESULT },
                    {
                        userId: customerId,
                        requestId: dto.requestId,
                        bankId: dto.bankId,
                        numberCard: dto.numberCard,
                        accountName: result.accountName,
                    },
                    3000,
                );
                delivered = true;
            } catch {
                // HTTP response below remains a fallback if the notification socket is unavailable.
            }

            // Push the name through the authenticated socket; the HTTP value is a fallback
            // in case the browser reconnects between the lookup and socket delivery.
            return {
                requestId: dto.requestId,
                accountName: result.accountName,
                delivered,
            };
        } catch (err: any) {
            const msg = err?.message || err?.response?.message || "Không thể tra cứu tài khoản ngân hàng.";
            const status = typeof err?.statusCode === "number" ? err.statusCode
                : typeof err?.status === "number" ? err.status
                : 502;
            throw new HttpException(msg, status);
        }
    }

    async lookupBankAccountLegacy(
        customerId: string,
        dto: { bankId: number; numberCard: string; requestId: string },
    ) {
        const payload = { customerId, bankId: dto.bankId, numberCard: dto.numberCard };
        try {
            const result = await this.secureRpc.send<{ accountName: string }>(
                this.identityClient,
                { cmd: CustomerPatterns.LOOKUP_CUSTOMER_BANK_ACCOUNT_LEGACY },
                payload,
                15000,
            );

            let delivered = false;
            try {
                await this.secureRpc.send(
                    this.notificationClient,
                    { cmd: NotificationPatterns.BANK_ACCOUNT_LOOKUP_RESULT },
                    {
                        userId: customerId,
                        requestId: dto.requestId,
                        bankId: dto.bankId,
                        numberCard: dto.numberCard,
                        accountName: result.accountName,
                    },
                    3000,
                );
                delivered = true;
            } catch {
                // HTTP response remains a fallback if the notification socket is unavailable.
            }

            return {
                requestId: dto.requestId,
                accountName: result.accountName,
                delivered,
            };
        } catch (err: any) {
            const msg = err?.message || err?.response?.message || "Không thể tra cứu tài khoản ngân hàng.";
            const status = typeof err?.statusCode === "number" ? err.statusCode
                : typeof err?.status === "number" ? err.status
                : 502;
            throw new HttpException(msg, status);
        }
    }
}
