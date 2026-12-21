import {
    BadRequestException,
    Injectable,
    NotFoundException,
    Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { IdentityProjectionProducerService } from "../projections/identity-projection-producer.service";
import { ServiceDetailProvider } from "@app/common/dto/customer/catalog";
import { RpcException } from "@nestjs/microservices";
import { CustomerInformation } from "@app/common/dto/customer/identity";
import { RedisService } from "@app/common";
import { createHash } from "node:crypto";

const CASSO_LOOKUP_TOKEN_KEY = "lookup_token";
const CASSO_TOKEN_URL = "https://openapi.casso.vn/oauth/token";
const CASSO_LOOKUP_URL = "https://openapi.casso.vn/paykit/v1/lookup";
const VIETQR_LEGACY_LOOKUP_URL = "https://api.vietqr.io/v2/lookup";

@Injectable()
export class CustomerIdentitiesService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly configService: ConfigService,
        private readonly redisService: RedisService,
        @Optional()
        private readonly syncProducer?: IdentityProjectionProducerService,
    ) {}

    async getBanks() {
        return this.prisma.bank.findMany({
            orderBy: { shortName: "asc" },
            select: {
                id: true,
                name: true,
                code: true,
                bin: true,
                shortName: true,
                logo: true,
            },
        });
    }

    private assertActiveCustomerIdentity(
        identity: { status: string; role?: { name: string } | null } | null,
    ): asserts identity is NonNullable<typeof identity> {
        const roleName = identity?.role?.name;
        if (!identity || !roleName || !["CUSTOMER", "PROVIDER"].includes(roleName) || identity.status !== "ACTIVE") {
            throw new RpcException({ statusCode: 404, message: "Không tìm thấy tài khoản khách hàng đang hoạt động." });
        }
    }

    async updateCustomerBankAccount(payload: {
        customerId: string;
        bankId: number;
        numberCard: string;
    }) {
        const numberCard = String(payload.numberCard ?? "").trim();
        if (!/^\d{6,19}$/.test(numberCard)) {
            throw new RpcException({ statusCode: 400, message: "Số tài khoản phải gồm từ 6 đến 20 chữ số." });
        }

        const [identity, bank] = await Promise.all([
            this.prisma.identity.findUnique({
                where: { id: payload.customerId },
                select: { id: true, status: true, role: { select: { name: true } } },
            }),
            this.prisma.bank.findUnique({
                where: { id: payload.bankId },
                select: { id: true, name: true, shortName: true, bin: true },
            }),
        ]);

        this.assertActiveCustomerIdentity(identity);
        if (!bank) {
            throw new RpcException({ statusCode: 400, message: "Ngân hàng không hợp lệ." });
        }

        const verificationKey = this.getVerifiedLookupKey(identity.id, bank.id, numberCard);
        let isVerified: string | null;
        try {
            isVerified = await this.redisService.get(verificationKey);
        } catch {
            throw new RpcException({
                statusCode: 503,
                message: "Không thể xác nhận kết quả tra cứu. Vui lòng thử lại.",
            });
        }
        if (isVerified !== "1") {
            throw new RpcException({
                statusCode: 409,
                message: "Vui lòng tra cứu và xác nhận tên chủ tài khoản trước khi lưu.",
            });
        }

        const runTx = <T>(fn: (tx: any) => Promise<T>): Promise<T> =>
            this.syncProducer
                ? this.syncProducer.runInTx(fn)
                : typeof (this.prisma as any).$transaction === "function"
                  ? (this.prisma as any).$transaction(fn)
                  : fn(this.prisma);

        const updated = await runTx(async (tx) => {
            const next = await tx.identity.update({
                where: { id: identity.id },
                data: {
                    bin: bank.bin,
                    nameBank: bank.name,
                    numberCard,
                    revision: { increment: 1 },
                    payoutProfileVersion: { increment: 1 },
                    updatedAt: new Date(),
                },
                select: {
                    id: true,
                    status: true,
                    isEkycVerified: true,
                    piiErasedAt: true,
                    revision: true,
                    updatedAt: true,
                    bin: true,
                    nameBank: true,
                    numberCard: true,
                },
            });
            if (this.syncProducer && next) {
                await this.syncProducer.enqueueUserDisplaySynced(tx, next);
            }
            return next;
        });
        await this.redisService.del(verificationKey).catch(() => undefined);

        return {
            bankId: bank.id,
            bin: updated.bin,
            nameBank: updated.nameBank,
            numberCard: updated.numberCard,
        };
    }

    async lookupCustomerBankAccount(payload: {
        customerId: string;
        bankId: number;
        numberCard: string;
    }): Promise<{ accountName: string }> {
        const numberCard = String(payload.numberCard ?? "").trim();
        if (!/^\d{6,19}$/.test(numberCard)) {
            throw new RpcException({
                statusCode: 400,
                message: "Số tài khoản phải gồm từ 6 đến 19 chữ số.",
            });
        }

        const [identity, bank] = await Promise.all([
            this.prisma.identity.findUnique({
                where: { id: payload.customerId },
                select: { id: true, status: true, role: { select: { name: true } } },
            }),
            this.prisma.bank.findUnique({
                where: { id: payload.bankId },
                select: { id: true, bin: true },
            }),
        ]);

        this.assertActiveCustomerIdentity(identity);
        if (!bank || !/^\d{6}$/.test(bank.bin)) {
            throw new RpcException({ statusCode: 400, message: "Ngân hàng không hợp lệ." });
        }

        try {
            const result = await this.requestAccountLookup(Number(bank.bin), numberCard);
            const verificationKey = this.getVerifiedLookupKey(
                identity.id,
                bank.id,
                numberCard,
            );
            try {
                await this.redisService.set(verificationKey, "1", 600);
            } catch {
                throw new RpcException({
                    statusCode: 503,
                    message: "Không thể lưu kết quả xác nhận tài khoản. Vui lòng thử lại.",
                });
            }
            return { accountName: result };
        } catch (error: any) {
            if (error instanceof RpcException) throw error;
            throw new RpcException({
                statusCode: 502,
                message: "Không thể tra cứu tài khoản ngân hàng lúc này. Vui lòng thử lại.",
            });
        }
    }

    async lookupCustomerBankAccountLegacy(payload: {
        customerId: string;
        bankId: number;
        numberCard: string;
    }): Promise<{ accountName: string }> {
        const numberCard = String(payload.numberCard ?? "").trim();
        if (!/^\d{6,19}$/.test(numberCard)) {
            throw new RpcException({
                statusCode: 400,
                message: "Số tài khoản phải gồm từ 6 đến 19 chữ số.",
            });
        }

        const [identity, bank] = await Promise.all([
            this.prisma.identity.findUnique({
                where: { id: payload.customerId },
                select: { id: true, status: true, role: { select: { name: true } } },
            }),
            this.prisma.bank.findUnique({
                where: { id: payload.bankId },
                select: { id: true, bin: true },
            }),
        ]);

        this.assertActiveCustomerIdentity(identity);
        if (!bank || !/^\d{6}$/.test(bank.bin)) {
            throw new RpcException({ statusCode: 400, message: "Ngân hàng không hợp lệ." });
        }

        const clientId = this.configService.get<string>("LOOKUP_CLIENT_ID");
        const apiKey = this.configService.get<string>("LOOKUP_API_KEY");
        if (!clientId || !apiKey) {
            throw new RpcException({
                statusCode: 503,
                message: "Chưa cấu hình thông tin xác thực dịch vụ tra cứu tài khoản.",
            });
        }

        let response: Response;
        try {
            response = await fetch(VIETQR_LEGACY_LOOKUP_URL, {
                method: "POST",
                headers: {
                    "x-client-id": clientId,
                    "x-api-key": apiKey,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ bin: Number(bank.bin), accountNumber: numberCard }),
                signal: AbortSignal.timeout(10000),
            });
        } catch {
            throw new RpcException({
                statusCode: 502,
                message: "Không thể kết nối dịch vụ tra cứu tài khoản ngân hàng.",
            });
        }

        const body = await response.json().catch(() => null);
        if (!response.ok) {
            throw new RpcException({
                statusCode: response.status === 400 ? 400 : 502,
                message: body?.desc || "Dịch vụ tra cứu tài khoản ngân hàng đang gặp sự cố.",
            });
        }
        if (body?.code !== "00") {
            throw new RpcException({
                statusCode: 422,
                message: body?.desc || "Không tìm thấy tài khoản ngân hàng.",
            });
        }

        const accountName = String(body?.data?.accountName ?? "").trim();
        if (!accountName) {
            throw new RpcException({
                statusCode: 502,
                message: "Dịch vụ tra cứu không trả về tên chủ tài khoản.",
            });
        }

        const verificationKey = this.getVerifiedLookupKey(
            identity.id,
            bank.id,
            numberCard,
        );
        try {
            await this.redisService.set(verificationKey, "1", 600);
        } catch {
            throw new RpcException({
                statusCode: 503,
                message: "Không thể lưu kết quả xác nhận tài khoản. Vui lòng thử lại.",
            });
        }

        return { accountName };
    }

    private async requestAccountLookup(bin: number, accountNumber: string): Promise<string> {
        let token = await this.getCassoAccessToken();
        let response = await this.callCassoLookup(token, bin, accountNumber);

        // Token may have been revoked before its Redis TTL; refresh once on 401.
        if (response.status === 401) {
            await this.redisService.del(CASSO_LOOKUP_TOKEN_KEY).catch(() => undefined);
            token = await this.getCassoAccessToken(true);
            response = await this.callCassoLookup(token, bin, accountNumber);
        }

        const body = response.body;
        console.log(response);
        if (!response.ok) {
            throw new RpcException({
                statusCode: response.status === 400 ? 400 : 502,
                message: body?.desc || "Dịch vụ tra cứu tài khoản ngân hàng đang gặp sự cố.",
            });
        }
        if (body?.code !== "00") {
            throw new RpcException({
                statusCode: 422,
                message: body?.desc || "Không tìm thấy tài khoản ngân hàng.",
            });
        }

        const accountName = String(body?.data?.accountName ?? "").trim();
        if (!accountName) {
            throw new RpcException({
                statusCode: 502,
                message: "Dịch vụ tra cứu không trả về tên chủ tài khoản.",
            });
        }
        return accountName;
    }

    private getVerifiedLookupKey(customerId: string, bankId: number, accountNumber: string) {
        const accountHash = createHash("sha256").update(accountNumber).digest("hex");
        return `lookup_verified:${customerId}:${bankId}:${accountHash}`;
    }

    private async getCassoAccessToken(forceRefresh = false): Promise<string> {
        if (!forceRefresh) {
            try {
                const cachedToken = await this.redisService.get(CASSO_LOOKUP_TOKEN_KEY);
                if (cachedToken) return cachedToken;
            } catch {
                // A Redis outage should not prevent a lookup; request a token directly.
            }
        }

        const appId = this.configService.get<string>("CASSO_APP_ID");
        const appSecret = this.configService.get<string>("CASSO_APP_SECRET");
        if (!appId || !appSecret) {
            throw new RpcException({
                statusCode: 503,
                message: "Chưa cấu hình thông tin xác thực Casso.",
            });
        }

        let response: Response;
        try {
            response = await fetch(CASSO_TOKEN_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
                signal: AbortSignal.timeout(10000),
            });
        } catch {
            throw new RpcException({
                statusCode: 502,
                message: "Không thể kết nối dịch vụ xác thực Casso.",
            });
        }

        const body = await response.json().catch(() => null);
        const accessToken = String(body?.access_token ?? "").trim();
        if (!response.ok || !accessToken) {
            throw new RpcException({
                statusCode: 502,
                message: body?.desc || "Casso không cấp được access token.",
            });
        }

        // Token Casso có hiệu lực 15 phút; đặt TTL 14 phút 30 giây để tránh dùng sát hạn.
        await this.redisService
            .set(CASSO_LOOKUP_TOKEN_KEY, accessToken, 14 * 60 + 30)
            .catch(() => undefined);
        return accessToken;
    }

    private async callCassoLookup(
        accessToken: string,
        bin: number,
        accountNumber: string,
    ): Promise<{ status: number; ok: boolean; body: any }> {
        let response: Response;
        try {
            response = await fetch(CASSO_LOOKUP_URL, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ bin, accountNumber }),
                signal: AbortSignal.timeout(10000),
            });
        } catch {
            throw new RpcException({
                statusCode: 502,
                message: "Không thể kết nối dịch vụ tra cứu tài khoản Casso.",
            });
        }

        return {
            status: response.status,
            ok: response.ok,
            body: await response.json().catch(() => null),
        };
    }

    async getCustomerRefundPayoutProfile(customerId: string) {
        const identity = await this.prisma.identity.findUnique({
            where: { id: customerId },
            select: {
                id: true,
                status: true,
                bin: true,
                nameBank: true,
                numberCard: true,
                role: { select: { name: true } },
            },
        });
        this.assertActiveCustomerIdentity(identity);

        let bin = identity.bin;
        if (!bin && identity.nameBank) {
            const bank = await this.prisma.bank.findFirst({
                where: {
                    OR: [
                        { name: { equals: identity.nameBank, mode: "insensitive" } },
                        { shortName: { equals: identity.nameBank, mode: "insensitive" } },
                        { code: { equals: identity.nameBank, mode: "insensitive" } },
                    ],
                },
                select: { bin: true },
            });
            bin = bank?.bin ?? null;
        }
        return {
            customerId: identity.id,
            bin,
            accountNumber: identity.numberCard,
            bankName: identity.nameBank,
        };
    }

    async getConversationMemberNames(
        identityIds: string[],
        providerIdentityIds: string[] = [],
    ) {
        const ids = [...new Set((identityIds ?? []).filter(Boolean))];
        if (ids.length === 0) return {};

        const providerIds = [...new Set((providerIdentityIds ?? []).filter(Boolean))];
        const customerIds = ids.filter((id) => !providerIds.includes(id));
        const [providers, identities] = await Promise.all([
            providerIds.length
                ? this.prisma.provider.findMany({
                      where: { identityId: { in: providerIds } },
                      select: { identityId: true, providerName: true },
                  })
                : Promise.resolve([]),
            customerIds.length
                ? this.prisma.identity.findMany({
                      where: { id: { in: customerIds } },
                      select: {
                          id: true,
                          verifications: {
                              orderBy: { createdAt: "desc" },
                              take: 1,
                              select: {
                                  documents: {
                                      orderBy: { createdAt: "desc" },
                                      take: 1,
                                      select: { fullName: true },
                                  },
                              },
                          },
                      },
                  })
                : Promise.resolve([]),
        ]);

        const names: Record<string, string> = {};
        for (const provider of providers) {
            names[provider.identityId] = provider.providerName || "Người dùng";
        }
        for (const identity of identities) {
            names[identity.id] =
                identity.verifications[0]?.documents[0]?.fullName ||
                "Người dùng";
        }
        return names;
    }

    async getProvidersInPopularByIds(providerIds: string[]) {
        const providers = await this.prisma.provider.findMany({
            where: {
                id: {
                    in: providerIds,
                },
                status: "ACTIVE",
                identity: {
                    status: "ACTIVE",
                },
            },
            select: {
                id: true,
                providerName: true,
                logoUrl: true,
                identityId: true,
            },
        });

        return providers;
    }

    async getSummaryProviders(
        providerIds: string[],
    ): Promise<ServiceDetailProvider[]> {
        if (!providerIds.length) {
            return [];
        }

        const providers = await this.prisma.provider.findMany({
            where: {
                id: {
                    in: providerIds,
                },
            },
            select: {
                id: true,
                providerName: true,
                logoUrl: true,
                description: true,
                businessType: true,
                companyName: true,
                address: true,
                website: true,
            },
        });

        return providers;
    }

    async getProviderDetailForCustomer(providerId: string) {
        const provider = await this.prisma.provider.findFirst({
            where: { id: providerId, status: "ACTIVE" },
            include: { identity: { select: { isEkycVerified: true } } },
        });

        if (!provider) {
            throw new RpcException(
                new NotFoundException("Không tìm thấy nhà cung cấp."),
            );
        }

        const legalDocuments = await this.prisma.providerLegalDocument.findMany(
            {
                where: { providerId },
            },
        );

        const verifiedDocumentCount = legalDocuments.filter(
            (d) => d.verificationStatus === "VERIFIED",
        ).length;

        return {
            provider: {
                id: provider.id,
                providerName: provider.providerName,
                logoUrl: provider.logoUrl ?? undefined,
                bannerUrl: provider.bannerUrl ?? undefined,
                description: provider.description ?? undefined,
                phone: provider.phone ?? undefined,
                email: provider.email ?? undefined,
                website: provider.website ?? undefined,
                address: provider.address ?? undefined,
                companyName: provider.companyName ?? undefined,
                taxCode: provider.taxCode ?? undefined,
                businessLicenseNumber:
                    provider.businessLicenseNumber ?? undefined,
                representativeName: provider.representativeName ?? undefined,
                representativePosition:
                    provider.representativePosition ?? undefined,
                businessType: provider.businessType,
                providerType: provider.providerType,
                status: provider.status,
                isEkycVerified: provider.identity.isEkycVerified,
                createdAt: provider.createdAt.toISOString(),
            },
            legalDocuments: legalDocuments.map((d) => ({
                id: d.id,
                documentType: d.documentType,
                documentName: d.documentName ?? undefined,
                documentNumber: d.documentNumber ?? undefined,
                issueDate: d.issueDate?.toISOString(),
                expiryDate: d.expiryDate?.toISOString(),
                verificationStatus: d.verificationStatus,
                note: d.note ?? undefined,
            })),
            verifiedDocumentCount,
        };
    }

    async getProviderIdentityIdForChat(providerId: string) {
        const provider = await this.prisma.provider.findFirst({
            where: { id: providerId, status: "ACTIVE", identity: { status: "ACTIVE" } },
            select: { identityId: true },
        });
        if (!provider) {
            throw new RpcException(
                new NotFoundException("Không tìm thấy nhà cung cấp đang hoạt động."),
            );
        }
        return { identityId: provider.identityId };
    }

    async getCustomerInformation(
        customerId: string,
    ): Promise<CustomerInformation> {
        const identity = await this.prisma.identity.findUnique({
            where: {
                id: customerId,
            },
            select: {
                id: true,
                email: true,
                phone: true,
                status: true,
                isEkycVerified: true,
                createdAt: true,
                bin: true,
                nameBank: true,
                numberCard: true,

                verifications: {
                    orderBy: {
                        createdAt: "desc",
                    },
                    take: 1,
                    select: {
                        provider: true,
                        verificationLevel: true,
                        faceSimilarity: true,
                        livenessScore: true,
                        failureReason: true,
                        verifiedAt: true,
                        expiredAt: true,

                        documents: {
                            orderBy: {
                                createdAt: "desc",
                            },
                            take: 1,
                            select: {
                                documentType: true,
                                documentNumber: true,
                                fullName: true,
                                dateOfBirth: true,
                                gender: true,
                                nationality: true,
                                placeOfOrigin: true,
                                placeOfResidence: true,
                                ocrRawData: true,
                                frontImageUrl: true,
                                backImageUrl: true,
                            },
                        },
                    },
                },
            },
        });

        if (!identity) {
            throw new Error("Tài khoản không tồn tại");
        }

        const verification = identity.verifications[0];
        const document = verification?.documents[0];
        const ocrRawData = document?.ocrRawData as Record<string, unknown> | null;
        const placeOfOriginFromOcr = ocrRawData?.place_of_origin;

        return {
            identity: {
                id: identity.id,
                status: identity.status,
                isEkycVerified: identity.isEkycVerified,
                createdAt: identity.createdAt.toISOString(),
            },

            personalInfo: {
                fullName: document?.fullName ?? "",
                dateOfBirth: document?.dateOfBirth?.toISOString(),
                gender: document?.gender ?? undefined,
                nationality: document?.nationality ?? undefined,
                placeOfOrigin:
                    document?.placeOfOrigin ??
                    (typeof placeOfOriginFromOcr === "string"
                        ? placeOfOriginFromOcr
                        : undefined),
                permanentAddress: document?.placeOfResidence ?? undefined,
                avatarUrl: undefined,
            },

            contactInfo: {
                email: identity.email,
                phone: identity.phone,
            },

            identityVerification: this.buildVerificationResponse(
                identity.isEkycVerified,
                verification,
                document,
            ),

            bankAccount: {
                bin: identity.bin,
                nameBank: identity.nameBank,
                numberCard: identity.numberCard,
            },
        };
    }

    private buildVerificationResponse(
        isEkycVerified: boolean,
        verification: any,
        document: any,
    ): CustomerInformation["identityVerification"] {
        if (!verification) {
            return {
                status: "NOT_VERIFIED",
            };
        }

        if (verification.expiredAt) {
            const expiredAt = new Date(verification.expiredAt);

            if (expiredAt.getTime() < Date.now()) {
                return {
                    status: "EXPIRED",
                    documentType: document?.documentType ?? undefined,
                    documentNumber: document?.documentNumber ?? undefined,
                    frontImageUrl: document?.frontImageUrl ?? undefined,
                    backImageUrl: document?.backImageUrl ?? undefined,
                    verifiedAt: verification.verifiedAt?.toISOString(),
                    expiredAt: expiredAt.toISOString(),
                    failureReason: verification.failureReason ?? undefined,
                };
            }
        }

        if (isEkycVerified && verification.verifiedAt) {
            return {
                status: "VERIFIED",
                documentType: document?.documentType ?? undefined,
                documentNumber: document?.documentNumber ?? undefined,
                frontImageUrl: document?.frontImageUrl ?? undefined,
                backImageUrl: document?.backImageUrl ?? undefined,
                verifiedAt: verification.verifiedAt.toISOString(),
                expiredAt: verification.expiredAt?.toISOString(),
                failureReason: verification.failureReason ?? undefined,
            };
        }

        if (verification.failureReason) {
            return {
                status: "REJECTED",
                documentType: document?.documentType ?? undefined,
                documentNumber: document?.documentNumber ?? undefined,
                frontImageUrl: document?.frontImageUrl ?? undefined,
                backImageUrl: document?.backImageUrl ?? undefined,
                failureReason: verification.failureReason,
            };
        }

        return {
            status: "PENDING",
            documentType: document?.documentType ?? undefined,
            documentNumber: document?.documentNumber ?? undefined,
            frontImageUrl: document?.frontImageUrl ?? undefined,
            backImageUrl: document?.backImageUrl ?? undefined,
        };
    }

    async getSignatureInfo(identityId: string) {
        const now = new Date();

        const identity = await this.prisma.identity.findUnique({
            where: {
                id: identityId,
            },
            select: {
                id: true,
                email: true,
                isEkycVerified: true,

                verifications: {
                    where: {
                        verifiedAt: {
                            not: null,
                        },
                        OR: [
                            {
                                expiredAt: null,
                            },
                            {
                                expiredAt: {
                                    gt: now,
                                },
                            },
                        ],
                    },
                    orderBy: {
                        verifiedAt: "desc",
                    },
                    select: {
                        verifiedAt: true,
                        expiredAt: true,

                        documents: {
                            where: {
                                fullName: {
                                    not: null,
                                },
                                OR: [
                                    {
                                        expiryDate: null,
                                    },
                                    {
                                        expiryDate: {
                                            gt: now,
                                        },
                                    },
                                ],
                            },
                            orderBy: {
                                createdAt: "desc",
                            },
                            select: {
                                fullName: true,
                                documentType: true,
                                expiryDate: true,
                            },
                        },
                    },
                },
            },
        });

        if (!identity) {
            throw new NotFoundException("Tài khoản không tồn tại");
        }

        if (!identity.isEkycVerified) {
            throw new BadRequestException("Tài khoản chưa được xác thực");
        }

        const document = identity.verifications
            .flatMap((verification) => verification.documents)
            .find((document) => document.fullName);

        if (!document?.fullName) {
            throw new BadRequestException("Không có giấy tờ hợp lệ");
        }

        return {
            id: identity.id,
            email: identity.email,
            name: document.fullName,
        };
    }

    async getProvidersFull(providerIds: string[]) {
        if (providerIds.length === 0) return [];

        return this.prisma.provider.findMany({
            where: { id: { in: providerIds } },
            select: {
                id: true,
                providerName: true,
                logoUrl: true,
                companyName: true,
                description: true,
                phone: true,
                email: true,
                website: true,
                address: true,
                businessType: true,
                providerType: true,
                status: true,
            },
        });
    }
}
