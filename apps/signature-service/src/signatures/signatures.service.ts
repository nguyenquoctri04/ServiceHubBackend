import { ConflictException, Inject, Injectable, Optional, ServiceUnavailableException } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { RpcException } from "@nestjs/microservices";
import {
    hasActiveProjectionRoute,
    OutboxService,
    SecureRpcService,
    SignatureSyncEventPatterns,
} from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile, readFile } from "node:fs/promises";
import * as path from "node:path";
import { PrismaService } from "../prisma/prisma.service";
import { KeysService } from "../keys/keys.service";
import { SignatureProjectionService } from "../projections/signature-projection.service";
import { DomainIdempotencyService, ServiceHubErrorCode } from "@app/common";

const execFileAsync = promisify(execFile);

interface ContractFileForSigning {
    hashContract: string;
    contractId: string;
    providerId: string;
    providerIdentityId: string | null;
    customerId: string;
    isProviderSigning: boolean;
    documentRevision?: number;
}

@Injectable()
export class SignaturesService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly keysService: KeysService,

        @Inject("CONTRACT_SERVICE")
        private readonly contractClient: ClientProxy,

        private readonly secureRpc: SecureRpcService,
        private readonly idempotency: DomainIdempotencyService,

        @Optional()
        private readonly outboxService?: OutboxService,

        @Optional()
        private readonly projectionService?: SignatureProjectionService,
    ) { }

    async signContract(input: {
        identityId: string;
        contractFileId: string;
        passphrase: string;
        idempotencyKey: string;
    }) {
        const { identityId, contractFileId, passphrase, idempotencyKey } = input;
        if (!idempotencyKey) {
            throw new RpcException({ statusCode: 400, message: "Idempotency-Key is required." });
        }
        const requestHash = createHash("sha256").update(contractFileId).digest("hex");
        let claimGeneration: bigint | undefined;
        let signingStarted = false;
        let operationCompleted = false;

        // (1) Lấy hash (đã được contract-service tự verify khớp file thật)
        // + xác thực quyền ký.
        try {
        const fileInfo = await this.secureRpc.send<ContractFileForSigning>(
            this.contractClient,
            { cmd: CustomerPatterns.GET_CONTRACT_FILE_HASH_FOR_SIGNING },
            { contractFileId, identityId },
        );

        const { hashContract, providerIdentityId, isProviderSigning } =
            fileInfo;

        if (!providerIdentityId) {
            throw new RpcException({
                statusCode: 400,
                message: "Không xác định được nhà cung cấp của hợp đồng.",
            });
        }

        await Promise.all([
            this.keysService.assertIdentityEkycVerified(
                fileInfo.customerId,
                "ký hợp đồng",
            ),
            this.keysService.assertIdentityEkycVerified(
                providerIdentityId,
                "ký hợp đồng",
            ),
        ]);

        // (2) Customer chỉ được ký SAU khi provider đã ký, và chữ ký đó
        // phải verify lại bằng GPG là còn hợp lệ (không chỉ dựa vào việc
        // record tồn tại trong DB).
        if (!isProviderSigning) {
            await this.assertProviderSignatureValid(
                contractFileId,
                providerIdentityId,
            );
        }

        const { gnupgKeyId, fingerprint, privateKey } =
            await this.keysService.getDecryptedPrivateKeyForSigning(
                identityId,
                passphrase,
            );

        const existing = await this.prisma.contractSignature.findFirst({
            where: {
                contractFileId,
                gnupgKey: { is: { identityId } },
            },
            select: { id: true, signatureHash: true, verificationStatus: true },
        });

        if (existing && existing.signatureHash === hashContract && existing.verificationStatus !== "FAILED") {
            throw new RpcException({
                statusCode: 400,
                message: "Bạn đã ký file hợp đồng này rồi.",
            });
        }

        // Do read-only authorization and key checks before claiming the operation.
        // A dependency outage here has no side effect, so the caller can retry safely.
        const claim = await this.idempotency.claimExternalOperation({
            prisma: this.prisma,
            scope: "signature.sign-contract.v1",
            actorId: identityId,
            key: idempotencyKey,
            requestHash,
            ownerToken: randomUUID(),
            leaseSeconds: 180,
            ttlSeconds: 24 * 60 * 60,
            allowLeaseReclaim: false,
        });
        if (claim.state === "COMPLETED") return claim.body;
        if (claim.state === "FAILED_FINAL") {
            throw new RpcException({ statusCode: claim.statusCode, errorCode: claim.errorCode, message: "The previous signing request failed permanently." });
        }
        if (claim.state === "UNKNOWN") {
            throw new RpcException(new ServiceUnavailableException({
                statusCode: 503,
                errorCode: ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN,
                message: "Signing outcome is unknown and must be checked before retrying.",
                outcome: "UNKNOWN",
                retryable: false,
            }));
        }
        if (claim.state === "IN_PROGRESS") {
            throw new RpcException(new ConflictException({
                statusCode: 409,
                errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS,
                message: "Signing request is already in progress.",
                retryable: true,
                retryAfterMs: claim.retryAfterMs,
            }));
        }
        const generation = claim.claimGeneration;
        claimGeneration = generation;

        const tempHome = path.join("/tmp/signature-service/sign", randomUUID());

        try {
            signingStarted = true;
            await mkdir(tempHome, { recursive: true, mode: 0o700 });

            const keyFile = path.join(tempHome, "key.asc");
            await writeFile(keyFile, privateKey, "utf8");

            await execFileAsync(
                "gpg",
                [
                    "--batch",
                    "--yes",
                    "--pinentry-mode",
                    "loopback",
                    "--passphrase",
                    passphrase,
                    "--import",
                    keyFile,
                ],
                { env: { ...process.env, GNUPGHOME: tempHome } },
            );

            const dataFile = path.join(tempHome, "data.txt");
            const sigFile = path.join(tempHome, "signature.asc");

            await writeFile(dataFile, hashContract, "utf8");

            await execFileAsync(
                "gpg",
                [
                    "--batch",
                    "--yes",
                    "--pinentry-mode",
                    "loopback",
                    "--passphrase",
                    passphrase,
                    "--local-user",
                    fingerprint,
                    "--armor",
                    "--detach-sign",
                    "--output",
                    sigFile,
                    dataFile,
                ],
                { env: { ...process.env, GNUPGHOME: tempHome } },
            );

            const signatureFile = await readFile(sigFile, "utf8");

            const signerRole = isProviderSigning ? "PROVIDER" : "CUSTOMER";
            const documentRevision = fileInfo.documentRevision ?? 1;

            const pendingSignature = existing
                ? await this.prisma.contractSignature.update({
                    where: { id: existing.id },
                    data: {
                        gnupgKeyId,
                        signatureFile,
                        signatureHash: hashContract,
                        signedAt: new Date(),
                        verificationStatus: "PENDING",
                        signerIdentityId: identityId,
                        signerRole,
                        keyFingerprint: fingerprint,
                        signedDocumentHash: hashContract,
                        documentRevision,
                        verifiedAt: null,
                        verificationPolicyVersion: "gpg-v1",
                        revision: { increment: 1 },
                    },
                })
                : await this.prisma.contractSignature.create({
                    data: {
                        contractFileId,
                        gnupgKeyId,
                        signatureFile,
                        signatureHash: hashContract,
                        signedAt: new Date(),
                        verificationStatus: "PENDING",
                        signerIdentityId: identityId,
                        signerRole,
                        keyFingerprint: fingerprint,
                        signedDocumentHash: hashContract,
                        documentRevision,
                        verifiedAt: null,
                        verificationPolicyVersion: "gpg-v1",
                    },
                });

            // Fail-closed cryptographic verification BEFORE transitioning to VERIFIED or emitting events.
            const selfVerification = await this.verifySignatureRecord(
                pendingSignature.id,
                hashContract,
                { allowPendingSelfCheck: true },
            );
            if (!selfVerification.valid || !selfVerification.hashValid) {
                await this.prisma.contractSignature.update({
                    where: { id: pendingSignature.id },
                    data: {
                        verificationStatus: "FAILED",
                        revision: { increment: 1 },
                    },
                });
                throw new RpcException({
                    statusCode: 500,
                    message: "Chữ ký vừa tạo không vượt qua xác minh mật mã.",
                });
            }

            const nowVerified = new Date();
            const runTx =
                typeof (this.prisma as any).$transaction === "function"
                    ? <T>(fn: (tx: any) => Promise<T>) => (this.prisma as any).$transaction(fn)
                    : <T>(fn: (tx: any) => Promise<T>) => fn(this.prisma);

            const signature = await runTx(async (tx) => {
                const verifiedSig = await tx.contractSignature.update({
                    where: { id: pendingSignature.id },
                    data: {
                        verificationStatus: "VERIFIED",
                        verifiedAt: nowVerified,
                        revision: { increment: 1 },
                    },
                });

                if (
                    this.outboxService &&
                    (tx as any).outboxMessage &&
                    hasActiveProjectionRoute(SignatureSyncEventPatterns.PARTY_SIGNED)
                ) {
                    await this.outboxService.enqueueEvent(tx, {
                        eventType: SignatureSyncEventPatterns.PARTY_SIGNED,
                        aggregateType: "ContractSignature",
                        aggregateId: verifiedSig.id,
                        aggregateRevision: verifiedSig.revision ?? 1,
                        correlationId: randomUUID(),
                        providerId: fileInfo.providerId,
                        payload: {
                            contractId: fileInfo.contractId,
                            contractFileId,
                            documentRevision,
                            hashContract,
                            signerIdentityId: identityId,
                            signerRole,
                            signatureId: verifiedSig.id,
                            keyFingerprint: fingerprint,
                            verificationStatus: "VERIFIED",
                            verifiedAt: nowVerified.toISOString(),
                        },
                    });
                }

                return verifiedSig;
            });

            // Customer ký thành công -> activate contract
            if (!isProviderSigning) {
                await this.secureRpc.send(
                    this.contractClient,
                    {
                        cmd: CustomerPatterns.ACTIVATE_CONTRACT_AFTER_CUSTOMER_SIGN,
                    },
                    {
                        contractFileId,
                    },
                );
            } else {
                // Provider ký thành công -> thông báo cho contract-service để phát socket realtime
                void this.secureRpc
                    .send(
                        this.contractClient,
                        {
                            cmd: CustomerPatterns.NOTIFY_CONTRACT_PROVIDER_SIGNED,
                        },
                        {
                            contractId: fileInfo.contractId,
                            providerId: fileInfo.providerId,
                            customerId: fileInfo.customerId,
                        },
                    )
                    .catch((err) => {
                        console.warn(
                            `[SignaturesService] Không thể thông báo provider đã ký cho hợp đồng ${fileInfo.contractId}:`,
                            err?.message || err,
                        );
                    });
            }

            const result = {
                id: signature.id,
                contractFileId: signature.contractFileId,
                signedAt: signature.signedAt.toISOString(),
            };
            const completed = await this.prisma.$transaction((tx) => this.idempotency.completeExternalOperation(tx, {
                scope: "signature.sign-contract.v1",
                actorId: identityId,
                key: idempotencyKey,
                claimGeneration: generation,
                statusCode: 200,
                body: result,
                operationId: signature.id,
            }));
            if (!completed) {
                throw new RpcException(new ServiceUnavailableException({
                    statusCode: 503,
                    errorCode: ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN,
                    message: "Signature was stored but its request result could not be committed.",
                    outcome: "UNKNOWN",
                    retryable: false,
                }));
            }
            operationCompleted = true;
            return result;
        } catch (error: unknown) {
            if (error instanceof RpcException) throw error;

            console.error("[SignaturesService.signContract]", error);

            throw new RpcException({
                statusCode: 500,
                message: "Không thể ký file hợp đồng.",
            });
        } finally {
            await rm(tempHome, { recursive: true, force: true });
        }
        } catch (error: unknown) {
            if (claimGeneration !== undefined && !operationCompleted) {
                const raw = error instanceof RpcException ? error.getError() : undefined;
                const statusCode = typeof raw === "object" && raw && "statusCode" in raw ? Number((raw as any).statusCode) : 500;
                const errorCode = typeof raw === "object" && raw && "errorCode" in raw ? String((raw as any).errorCode) : ServiceHubErrorCode.INTERNAL_ERROR;
                const persist = signingStarted
                    ? this.idempotency.markUnknownExternalOperation(this.prisma, {
                        scope: "signature.sign-contract.v1", actorId: identityId,
                        key: idempotencyKey, claimGeneration: claimGeneration!,
                    })
                    : this.prisma.$transaction((tx) => this.idempotency.failFinalExternalOperation(tx, {
                        scope: "signature.sign-contract.v1", actorId: identityId,
                        key: idempotencyKey, claimGeneration: claimGeneration!, statusCode, errorCode,
                        body: { message: error instanceof Error ? error.message : "Signing failed." },
                    }));
                await persist.catch((persistError) => console.error("[SignaturesService] Could not persist signing outcome", persistError));
            }
            if (error instanceof RpcException) throw error;
            console.error("[SignaturesService.signContract]", error);
            throw new RpcException({ statusCode: 500, message: "KhÃ´ng thá»ƒ kÃ½ file há»£p Ä‘á»“ng." });
        }
    }

    /**
     * Provider phải đã ký, và chữ ký đó phải verify lại bằng GPG là còn
     * hợp lệ (key chưa bị revoke/hết hạn sau thời điểm ký, chữ ký chưa
     * bị hỏng) thì customer mới được ký tiếp.
     */
    private async assertProviderSignatureValid(
        contractFileId: string,
        providerIdentityId: string | null,
    ) {
        if (!providerIdentityId) {
            throw new RpcException({
                statusCode: 400,
                message: "Không xác định được nhà cung cấp của hợp đồng.",
            });
        }

        const providerKey = await this.prisma.gnupgKey.findFirst({
            where: { identityId: providerIdentityId },
            orderBy: { createdAt: "desc" },
            select: { id: true },
        });

        const providerSignature = providerKey
            ? await this.prisma.contractSignature.findFirst({
                where: { contractFileId, gnupgKeyId: providerKey.id },
            })
            : null;

        if (!providerSignature) {
            throw new RpcException({
                statusCode: 400,
                message: "Nhà cung cấp chưa ký hợp đồng này.",
            });
        }

        const result = await this.verifySignatureRecord(providerSignature.id);

        if (!result.valid) {
            throw new RpcException({
                statusCode: 400,
                message:
                    "Chữ ký của nhà cung cấp không hợp lệ, không thể tiếp tục ký.",
            });
        }
    }

    async verifyContractSignature(signatureId: string) {
        return this.verifySignatureRecord(signatureId);
    }

    private async verifySignatureRecord(
        signatureId: string,
        currentContractHash?: string,
        options?: { allowPendingSelfCheck?: boolean },
    ) {
        const signature = await this.prisma.contractSignature.findUnique({
            where: { id: signatureId },
            include: { gnupgKey: true },
        });

        if (!signature) {
            throw new RpcException({
                statusCode: 404,
                message: "Không tìm thấy chữ ký.",
            });
        }

        // Fail-closed: FAILED / REVOKED, unverified revision-tracked signatures (PENDING),
        // or signatures backed by a REVOKED/expired GPG key cannot validate
        const isKeyInvalid =
            !signature.gnupgKey ||
            signature.gnupgKey.status === "REVOKED" ||
            signature.gnupgKey.status === "EXPIRED" ||
            (signature.gnupgKey.expiresAt && signature.gnupgKey.expiresAt.getTime() <= Date.now());
        const isPendingBlocked =
            !options?.allowPendingSelfCheck &&
            Boolean(signature.signerIdentityId) &&
            signature.verificationStatus === "PENDING";
        if (
            signature.verificationStatus === "FAILED" ||
            signature.verificationStatus === "REVOKED" ||
            isKeyInvalid ||
            isPendingBlocked
        ) {
            return {
                valid: false,
                hashValid: false,
                verificationStatus: signature.verificationStatus,
                signedAt: signature.signedAt.toISOString(),
                fingerprint: signature.gnupgKey.fingerprint,
            };
        }

        const hashValid = currentContractHash
            ? currentContractHash === (signature.signedDocumentHash || signature.signatureHash)
            : true;

        if (!hashValid) {
            return {
                valid: false,
                hashValid: false,
                verificationStatus: signature.verificationStatus,
                signedAt: signature.signedAt.toISOString(),
                fingerprint: signature.gnupgKey.fingerprint,
            };
        }

        const tempHome = path.join(
            "/tmp/signature-service/verify",
            randomUUID(),
        );

        try {
            await mkdir(tempHome, {
                recursive: true,
                mode: 0o700,
            });

            const dataFile = path.join(tempHome, "data.txt");
            const sigFile = path.join(tempHome, "signature.asc");
            const pubKeyFile = path.join(tempHome, "public.asc");

            await writeFile(dataFile, signature.signatureHash, "utf8");

            await writeFile(sigFile, signature.signatureFile, "utf8");

            await writeFile(pubKeyFile, signature.gnupgKey.publicKey, "utf8");

            const env = {
                ...process.env,
                GNUPGHOME: tempHome,
            };

            await execFileAsync("gpg", ["--batch", "--import", pubKeyFile], {
                env,
            });

            const { stdout, stderr } = await execFileAsync(
                "gpg",
                ["--status-fd", "1", "--verify", sigFile, dataFile],
                { env },
            ).catch((err) => ({
                stdout: err.stdout ?? "",
                stderr: err.stderr ?? "",
            }));

            const output = `${stdout}\n${stderr}`;

            const valid =
                output.includes("[GNUPG:] GOODSIG") &&
                output.includes("[GNUPG:] VALIDSIG");

            return {
                valid: valid && hashValid,
                hashValid,
                signedAt: signature.signedAt.toISOString(),
                fingerprint: signature.gnupgKey.fingerprint,
            };
        } finally {
            await rm(tempHome, {
                recursive: true,
                force: true,
            });
        }
    }

    async verifyContractSignatures(contractFileId: string) {
        // 1. Ưu tiên đọc hash & thông tin file từ Local Read Model khi Projection đã COMPLETED,
        // fallback về Bounded RPC tới contract-service nếu chưa backfill xong hoặc bản ghi chưa sync.
        let fileInfo: {
            contractFileId: string;
            hashContract: string;
            providerIdentityId: string | null;
            customerId: string;
        } | null = null;

        if (this.projectionService && (await this.projectionService.isProjectionReady())) {
            const projRes = await this.projectionService.getContractFileFromProjection(contractFileId);
            if (projRes.data && !projRes.data.isDeleted && projRes.data.hashContract) {
                fileInfo = {
                    contractFileId: projRes.data.id,
                    hashContract: projRes.data.hashContract,
                    providerIdentityId: projRes.data.providerIdentityId,
                    customerId: projRes.data.customerId,
                };
            }
        }

        if (!fileInfo) {
            fileInfo = await this.secureRpc.send<{
                contractFileId: string;
                hashContract: string;
                providerIdentityId: string | null;
                customerId: string;
            }>(
                this.contractClient,
                { cmd: CustomerPatterns.GET_CONTRACT_FILE_HASH_FOR_VERIFY },
                {
                    contractFileId,
                    identityId: undefined,
                },
            );
        }

        const signatures = await this.prisma.contractSignature.findMany({
            where: {
                contractFileId,
            },
            include: {
                gnupgKey: true,
            },
            orderBy: {
                signedAt: "asc",
            },
        });

        if (signatures.length === 0) {
            return {
                contractFileId,
                valid: false,
                message: "Hợp đồng chưa có chữ ký.",
                signatures: [],
            };
        }

        const results = await Promise.all(
            signatures.map(async (signature) => {
                const verification = await this.verifySignatureRecord(
                    signature.id,
                    fileInfo.hashContract,
                );

                return {
                    signatureId: signature.id,
                    identityId: signature.gnupgKey.identityId,
                    fingerprint: signature.gnupgKey.fingerprint,
                    signedAt: signature.signedAt.toISOString(),
                    valid: verification.valid,
                    hashValid: verification.hashValid,
                };
            }),
        );

        const providerSignature = results.find(
            (signature) => signature.identityId === fileInfo.providerIdentityId,
        );

        const customerSignatures = results.filter(
            (signature) => signature.identityId !== fileInfo.providerIdentityId,
        );

        // Chỉ đánh giá "hợp lệ về mặt mật mã" cho những chữ ký ĐANG TỒN
        // TẠI — không coi "chưa ký" là "sai". Đây là 2 khái niệm khác nhau.
        const providerSignatureIntegrityOk =
            !providerSignature ||
            (providerSignature.valid && providerSignature.hashValid);

        const customerSignaturesIntegrityOk = customerSignatures.every(
            (signature) => signature.valid && signature.hashValid,
        );

        const providerSigned =
            !!providerSignature &&
            providerSignature.valid &&
            providerSignature.hashValid;
        const customerSigned =
            customerSignatures.length > 0 &&
            customerSignatures.every((s) => s.valid && s.hashValid);

        return {
            contractFileId,
            // Toàn vẹn mật mã: chữ ký nào có thì phải đúng, không quan
            // tâm đã đủ các bên ký hay chưa. False = có chữ ký bị hỏng/
            // giả mạo thật sự -> cảnh báo nghiêm trọng.
            integrityValid:
                providerSignatureIntegrityOk && customerSignaturesIntegrityOk,
            // Đã ký đủ cả 2 bên chưa — bình thường sẽ false cho tới khi
            // customer ký xong, không phải lỗi.
            fullySigned: providerSigned && customerSigned,
            providerSigned,
            customerSigned,
            provider: providerSignature
                ? {
                    signatureId: providerSignature.signatureId,
                    fingerprint: providerSignature.fingerprint,
                    signedAt: providerSignature.signedAt,
                    valid: providerSignature.valid,
                    hashValid: providerSignature.hashValid,
                }
                : null,
            customer: customerSignatures.map((signature) => ({
                signatureId: signature.signatureId,
                fingerprint: signature.fingerprint,
                signedAt: signature.signedAt,
                valid: signature.valid,
                hashValid: signature.hashValid,
            })),
        };
    }

    async getSignaturesByContractFileIds(contractFileIds: string[]) {
        if (contractFileIds.length === 0) return [];

        return this.prisma.contractSignature.findMany({
            where: { contractFileId: { in: contractFileIds } },
            orderBy: { signedAt: "asc" },
        });
    }
}
