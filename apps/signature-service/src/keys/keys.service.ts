import { ConflictException, ForbiddenException, Inject, Injectable, Optional, ServiceUnavailableException } from "@nestjs/common";
import { ClientProxy, RpcException } from "@nestjs/microservices";
import { PrismaService } from "../prisma/prisma.service";
import { DigitalSignature } from "@app/common/dto/customer/identity";
import {
    DomainIdempotencyService,
    hasActiveProjectionRoute,
    OutboxService,
    SecureRpcService,
    ServiceHubErrorCode,
    SignatureSyncEventPatterns,
    canonicalJson,
} from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import {
    createCipheriv,
    createDecipheriv,
    createHash,
    randomBytes,
    randomUUID,
    scrypt,
} from "node:crypto";

const execFileAsync = promisify(execFile);
const scryptAsync = promisify(scrypt);

const ENCRYPTION_ALGORITHM = "aes-256-gcm";
const ENCRYPTION_KEY_LENGTH = 32;
const ENCRYPTION_SALT_LENGTH = 16;
const ENCRYPTION_IV_LENGTH = 12;
const ENCRYPTION_AUTH_TAG_LENGTH = 16;

@Injectable()
export class KeysService {
    private readonly gnupgHome =
        process.env.GNUPGHOME ?? "/var/lib/signature-service/gnupg";

    constructor(
        private readonly prisma: PrismaService,
        @Inject("IDENTITY_SERVICE")
        private readonly identityClient: ClientProxy,
        private readonly secureRpc: SecureRpcService,
        private readonly idempotency: DomainIdempotencyService,
        @Optional()
        private readonly outboxService?: OutboxService,
    ) {}

    async assertIdentityEkycVerified(identityId: string, action: string) {
        const customerInformation = await this.secureRpc.send<{
            identity?: { isEkycVerified?: boolean };
        }>(
            this.identityClient,
            { cmd: CustomerPatterns.GET_CUSTOMER_INFORMATION },
            { customerId: identityId },
        );

        if (customerInformation?.identity?.isEkycVerified !== true) {
            throw new RpcException(
                new ForbiddenException(
                    `Tài khoản cần xác thực eKYC trước khi ${action}.`,
                ),
            );
        }
    }

    /**
     * =========================================================
     * GET DIGITAL SIGNATURE
     * =========================================================
     */
    async getDigitalSignatureInSetting(
        identityId: string,
    ): Promise<DigitalSignature> {
        const key = await this.prisma.gnupgKey.findFirst({
            where: {
                identityId,
            },
            orderBy: {
                createdAt: "desc",
            },
            select: {
                keyId: true,
                fingerprint: true,
                publicKey: true,
                algorithm: true,
                status: true,
                createdAt: true,
                expiresAt: true,
                id: true,
            },
        });

        if (!key) {
            return {
                status: "NOT_CREATED",
                usageCount: 0,
            };
        }

        const usageCount = await this.prisma.contractSignature.count({
            where: {
                gnupgKeyId: key.id,
            },
        });

        let status: "ACTIVE" | "REVOKED" | "EXPIRED";

        if (key.status === "REVOKED") {
            status = "REVOKED";
        } else if (key.expiresAt && key.expiresAt.getTime() < Date.now()) {
            status = "EXPIRED";
        } else {
            status = "ACTIVE";
        }

        return {
            status,
            keyId: key.keyId,
            fingerprint: key.fingerprint,
            publicKey: key.publicKey,
            algorithm: key.algorithm,
            createdAt: key.createdAt.toISOString(),
            expiresAt: key.expiresAt?.toISOString(),
            usageCount,
        };
    }

    /**
     * =========================================================
     * CREATE KEY
     *
     * Flow:
     *
     * 1. Validate passphrase
     * 2. Generate GPG key
     * 3. Export public key
     * 4. Export private key to memory
     * 5. Encrypt private key using passphrase
     * 6. Save encrypted private key to DB
     * 7. Delete secret key from GPG keyring
     *
     * Passphrase is NEVER stored.
     * =========================================================
     */
    async createKey(input: {
        identityId: string;
        passphrase: string;
        expiresIn?: string;
        idempotencyKey: string;
    }) {
        const { identityId, passphrase, expiresIn = "2y" } = input;

        /**
         * -----------------------------------------------------
         * 1. Validate input
         * -----------------------------------------------------
         */
        if (!identityId || !passphrase || !input.idempotencyKey) {
            throw new RpcException({
                statusCode: 400,
                message: "Identity, tên, email và passphrase là bắt buộc",
            });
        }

        if (passphrase.length < 8) {
            throw new RpcException({
                statusCode: 400,
                message: "Passphrase phải có ít nhất 8 ký tự",
            });
        }

        const requestHash = createHash("sha256").update(canonicalJson({
            identityId, passphrase, expiresIn,
        })).digest("hex");
        const claim = await this.idempotency.claimExternalOperation({
            prisma: this.prisma,
            scope: "signature.create-key.v1",
            actorId: identityId,
            key: input.idempotencyKey,
            requestHash,
            ownerToken: randomUUID(),
            leaseSeconds: 180,
            ttlSeconds: 24 * 60 * 60,
            allowLeaseReclaim: false,
        });
        if (claim.state === "COMPLETED") return claim.body;
        if (claim.state === "FAILED_FINAL") {
            throw new RpcException({
                statusCode: claim.statusCode,
                errorCode: claim.errorCode,
                message: "YÃªu cáº§u táº¡o chá»¯ kÃ½ sá»‘ trÆ°á»›c Ä‘Ã£ tháº¥t báº¡i.",
                retryable: false,
            });
        }
        if (claim.state === "UNKNOWN") {
            throw new RpcException(new ServiceUnavailableException({
                statusCode: 503,
                errorCode: ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN,
                message: "ChÆ°a xÃ¡c Ä‘á»‹nh Ä‘Æ°á»£c káº¿t quáº£ táº¡o khÃ³a; cáº§n Ä‘á»‘i soÃ¡t trÆ°á»›c khi thá»­ láº¡i.",
                outcome: "UNKNOWN",
                retryable: false,
            }));
        }
        if (claim.state === "IN_PROGRESS") {
            throw new RpcException(new ConflictException({
                statusCode: 409,
                errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS,
                message: "YÃªu cáº§u táº¡o khÃ³a Ä‘ang Ä‘Æ°á»£c xá»­ lÃ½.",
                retryable: true,
                retryAfterMs: claim.retryAfterMs,
            }));
        }
        const claimGeneration = claim.claimGeneration;
        let operationCommitted = false;
        let externalEffectStarted = false;

        const now = new Date();
        const activeKey = await this.prisma.gnupgKey.findFirst({
            where: {
                identityId,
                status: "ACTIVE",
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
            select: { id: true },
        });
        if (activeKey) {
            const failureBody = { message: "TÃ i khoáº£n Ä‘Ã£ cÃ³ chá»¯ kÃ½ sá»‘." };
            await this.prisma.$transaction((tx) => this.idempotency.failFinalExternalOperation(tx, {
                scope: "signature.create-key.v1",
                actorId: identityId,
                key: input.idempotencyKey,
                claimGeneration,
                statusCode: 409,
                errorCode: ServiceHubErrorCode.CONFLICT,
                body: failureBody,
            }));
            throw new RpcException({ statusCode: 409, errorCode: ServiceHubErrorCode.CONFLICT, ...failureBody });
        }

        /**
         * -----------------------------------------------------
         * 2. Prepare GPG home
         * -----------------------------------------------------
         */
        let fingerprint: string | null = null;

        try {
            await this.assertIdentityEkycVerified(identityId, "tạo chữ ký số");
            const identity = await this.secureRpc.send<{ name?: string; email?: string }>(
                this.identityClient,
                { cmd: CustomerPatterns.GET_SIGNATURE_INFOR },
                { identityId },
            );
            const name = identity?.name?.trim();
            const email = identity?.email?.trim();
            if (!name || !email) {
                throw new RpcException({ statusCode: 400, message: "Thiếu tên hoặc email để tạo chữ ký số." });
            }
            await mkdir(this.gnupgHome, { recursive: true, mode: 0o700 });
            /**
             * -------------------------------------------------
             * 3. Generate GPG key
             * -------------------------------------------------
             */
            // Once GPG starts, a timeout/error may still mean a key was created.
            externalEffectStarted = true;
            await this.generateGpgKey({
                name,
                email,
                passphrase,
                expiresIn,
            });

            /**
             * -------------------------------------------------
             * 4. Get fingerprint
             * -------------------------------------------------
             */
            const { stdout: fingerprintOutput } = await execFileAsync(
                "gpg",
                ["--batch", "--with-colons", "--list-keys", email],
                {
                    env: {
                        ...process.env,
                        GNUPGHOME: this.gnupgHome,
                    },
                },
            );

            fingerprint = this.extractFingerprint(fingerprintOutput);

            if (!fingerprint) {
                throw new Error("Không thể lấy fingerprint của chữ ký số");
            }

            /**
             * -------------------------------------------------
             * 5. Export public key
             * -------------------------------------------------
             */
            const publicKey = await this.exportPublicKey(fingerprint);

            /**
             * -------------------------------------------------
             * 6. Export private key
             *
             * PRIVATE KEY CHỈ TỒN TẠI TRONG MEMORY.
             * -------------------------------------------------
             */
            const privateKey = await this.exportPrivateKey(
                fingerprint,
                passphrase,
            );

            /**
             * -------------------------------------------------
             * 7. Encrypt private key
             *
             * passphrase
             *      ↓
             * scrypt
             *      ↓
             * AES-256-GCM
             * -------------------------------------------------
             */
            const encrypted = await this.encryptPrivateKey(
                privateKey,
                passphrase,
            );

            /**
             * -------------------------------------------------
             * 8. Save to DB
             * -------------------------------------------------
             */
            const key = await this.prisma.$transaction(async (tx) => {
                const txNow = new Date();
                // Retire expired ACTIVE keys so user is never deadlocked unable to sign or recreate a key
                await tx.gnupgKey.updateMany({
                    where: {
                        identityId,
                        status: "ACTIVE",
                        expiresAt: { lte: txNow },
                    },
                    data: { status: "EXPIRED" },
                });

                const existingKey = await tx.gnupgKey.findFirst({
                    where: {
                        identityId,
                        status: "ACTIVE",
                        OR: [{ expiresAt: null }, { expiresAt: { gt: txNow } }],
                    },
                    select: {
                        id: true,
                    },
                });

                if (existingKey) {
                    throw new RpcException({
                        statusCode: 400,
                        message: "Tài khoản đã có chữ ký số",
                    });
                }

                const createdKey = await tx.gnupgKey.create({
                    data: {
                        identityId,

                        keyId: fingerprint!.slice(-16),

                        fingerprint: fingerprint!,

                        publicKey,

                        encryptedPrivateKey: encrypted.ciphertext,

                        encryptionSalt: encrypted.salt,

                        encryptionIv: encrypted.iv,

                        encryptionAuthTag: encrypted.authTag,

                        encryptionVersion: 1,

                        algorithm: "RSA-4096",

                        status: "ACTIVE",

                        expiresAt: this.calculateExpiresAt(expiresIn),
                    },
                });
                if (
                    this.outboxService &&
                    (tx as any).outboxMessage &&
                    hasActiveProjectionRoute(SignatureSyncEventPatterns.KEY_CHANGED)
                ) {
                    await this.outboxService.enqueueEvent(tx, {
                        eventType: SignatureSyncEventPatterns.KEY_CHANGED,
                        aggregateType: "GnupgKey",
                        aggregateId: createdKey.id,
                        aggregateRevision: createdKey.revision ?? 1,
                        correlationId: randomUUID(),
                        payload: {
                            identityId,
                            activeKeyId: createdKey.keyId,
                            keyStatus: createdKey.status,
                            fingerprint: createdKey.fingerprint,
                        },
                    });
                }

                const responseSnapshot = {
                    id: createdKey.id,
                    keyId: createdKey.keyId,
                    fingerprint: createdKey.fingerprint,
                    publicKey: createdKey.publicKey,
                    algorithm: createdKey.algorithm,
                    status: createdKey.status,
                    createdAt: createdKey.createdAt,
                    expiresAt: createdKey.expiresAt,
                };
                const completed = await this.idempotency.completeExternalOperation(tx, {
                    scope: "signature.create-key.v1",
                    actorId: identityId,
                    key: input.idempotencyKey,
                    claimGeneration,
                    statusCode: 201,
                    body: responseSnapshot,
                    operationId: createdKey.id,
                });
                if (!completed) {
                    throw new RpcException(new ServiceUnavailableException({
                        statusCode: 503,
                        errorCode: ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN,
                        message: "Kết quả tạo khóa chưa được ghi nhận an toàn.",
                        outcome: "UNKNOWN",
                        retryable: false,
                    }));
                }
                return createdKey;
            });
            operationCommitted = true;

            /**
             * -------------------------------------------------
             * 9. Delete secret key from GPG keyring
             *
             * DB đã có encrypted private key.
             *
             * Server không cần giữ secret key trong keyring.
             * -------------------------------------------------
             */
            try {
                await this.deleteSecretKey(fingerprint);
            } catch (deleteError) {
                /**
                 * Đây là lỗi bảo mật nghiêm trọng:
                 *
                 * DB đã lưu encrypted private key nhưng
                 * GPG vẫn còn plaintext secret key.
                 *
                 * Cố gắng cleanup lại.
                 */
                console.error(
                    "[KeysService.createKey] Failed to delete secret key",
                    {
                        fingerprint,
                        error: deleteError,
                    },
                );

                throw new RpcException({
                    statusCode: 500,
                    message: "Không thể hoàn tất bảo mật private key",
                });
            }

            /**
             * -------------------------------------------------
             * 10. Clear references
             * -------------------------------------------------
             *
             * privateKey nằm trong scope function.
             *
             * Không trả privateKey ra client.
             * -------------------------------------------------
             */

            return {
                id: key.id,
                keyId: key.keyId,
                fingerprint: key.fingerprint,
                publicKey: key.publicKey,
                algorithm: key.algorithm,
                status: key.status,
                createdAt: key.createdAt,
                expiresAt: key.expiresAt,
            };
        } catch (error: unknown) {
            if (!operationCommitted) {
                const rpcError = error instanceof RpcException ? error.getError() : undefined;
                const statusCode = typeof rpcError === "object" && rpcError && "statusCode" in rpcError
                    ? Number((rpcError as any).statusCode)
                    : 500;
                const errorCode = typeof rpcError === "object" && rpcError && "errorCode" in rpcError
                    ? String((rpcError as any).errorCode)
                    : ServiceHubErrorCode.INTERNAL_ERROR;
                const persistOutcome = externalEffectStarted
                    ? this.idempotency.markUnknownExternalOperation(this.prisma, {
                        scope: "signature.create-key.v1",
                        actorId: identityId,
                        key: input.idempotencyKey,
                        claimGeneration,
                    })
                    : this.prisma.$transaction((tx) => this.idempotency.failFinalExternalOperation(tx, {
                        scope: "signature.create-key.v1",
                        actorId: identityId,
                        key: input.idempotencyKey,
                        claimGeneration,
                        statusCode,
                        errorCode,
                        body: { message: error instanceof Error ? error.message : "Key creation failed." },
                    }));
                await persistOutcome.catch((markError) => {
                    console.error("[KeysService.createKey] Could not persist operation outcome", markError);
                });
            }
            /**
             * -------------------------------------------------
             * 11. Rollback GPG
             * -------------------------------------------------
             */
            if (fingerprint) {
                await this.rollbackGpgKey(fingerprint);
            }

            if (error instanceof RpcException) {
                throw error;
            }

            console.error("[KeysService.createKey]", error);

            throw new RpcException({
                statusCode: 500,
                message: "Không thể tạo chữ ký số",
            });
        }
    }

    /**
     * =========================================================
     * GENERATE GPG KEY
     * =========================================================
     */
    private async generateGpgKey(input: {
        name: string;
        email: string;
        passphrase: string;
        expiresIn: string;
    }) {
        const { name, email, passphrase, expiresIn } = input;

        await execFileAsync(
            "gpg",
            [
                "--batch",
                "--pinentry-mode",
                "loopback",
                "--passphrase",
                passphrase,

                "--quick-generate-key",

                `${name} <${email}>`,

                "rsa4096",

                "sign",

                expiresIn,
            ],
            {
                env: {
                    ...process.env,
                    GNUPGHOME: this.gnupgHome,
                },
            },
        );
    }

    /**
     * =========================================================
     * EXPORT PUBLIC KEY
     * =========================================================
     */
    private async exportPublicKey(fingerprint: string): Promise<string> {
        const { stdout } = await execFileAsync(
            "gpg",
            ["--armor", "--export", fingerprint],
            {
                env: {
                    ...process.env,
                    GNUPGHOME: this.gnupgHome,
                },
            },
        );

        return stdout;
    }

    /**
     * =========================================================
     * EXPORT PRIVATE KEY
     *
     * Return directly as string.
     * No temporary file.
     * =========================================================
     */
    private async exportPrivateKey(
        fingerprint: string,
        passphrase: string,
    ): Promise<string> {
        const { stdout } = await execFileAsync(
            "gpg",
            [
                "--batch",
                "--yes",
                "--pinentry-mode",
                "loopback",
                "--passphrase",
                passphrase,

                "--armor",

                "--export-options",
                "backup",

                "--export-secret-keys",
                fingerprint,
            ],
            {
                env: {
                    ...process.env,
                    GNUPGHOME: this.gnupgHome,
                },
            },
        );

        return stdout;
    }

    /**
     * =========================================================
     * ENCRYPT PRIVATE KEY
     *
     * scrypt(passphrase)
     *        ↓
     * 256-bit key
     *        ↓
     * AES-256-GCM
     * =========================================================
     */
    private async encryptPrivateKey(privateKey: string, passphrase: string) {
        const salt = randomBytes(ENCRYPTION_SALT_LENGTH);

        const iv = randomBytes(ENCRYPTION_IV_LENGTH);

        const derivedKey = (await scryptAsync(
            passphrase,
            salt,
            ENCRYPTION_KEY_LENGTH,
        )) as Buffer;

        const cipher = createCipheriv(ENCRYPTION_ALGORITHM, derivedKey, iv);

        const encrypted = Buffer.concat([
            cipher.update(Buffer.from(privateKey, "utf8")),
            cipher.final(),
        ]);

        const authTag = cipher.getAuthTag();

        return {
            ciphertext: encrypted.toString("base64"),

            salt: salt.toString("base64"),

            iv: iv.toString("base64"),

            authTag: authTag.toString("base64"),
        };
    }

    /**
     * =========================================================
     * DECRYPT PRIVATE KEY
     *
     * Method này sẽ dùng khi SIGN.
     * =========================================================
     */
    private async decryptPrivateKey(
        encryptedPrivateKey: string,
        saltBase64: string,
        ivBase64: string,
        authTagBase64: string,
        passphrase: string,
    ): Promise<string> {
        try {
            const ciphertext = Buffer.from(encryptedPrivateKey, "base64");

            const salt = Buffer.from(saltBase64, "base64");

            const iv = Buffer.from(ivBase64, "base64");

            const authTag = Buffer.from(authTagBase64, "base64");

            const derivedKey = (await scryptAsync(
                passphrase,
                salt,
                ENCRYPTION_KEY_LENGTH,
            )) as Buffer;

            const decipher = createDecipheriv(
                ENCRYPTION_ALGORITHM,
                derivedKey,
                iv,
            );

            decipher.setAuthTag(authTag);

            const decrypted = Buffer.concat([
                decipher.update(ciphertext),
                decipher.final(),
            ]);

            return decrypted.toString("utf8");
        } catch {
            /**
             * AES-GCM auth tag fail hoặc
             * passphrase sai đều đi vào đây.
             *
             * Không nói cho attacker biết
             * ciphertext có tồn tại hay passphrase sai
             * theo cách quá chi tiết.
             */
            throw new RpcException({
                statusCode: 400,
                message:
                    "Passphrase không chính xác hoặc private key không hợp lệ",
            });
        }
    }

    /**
     * =========================================================
     * DELETE SECRET KEY FROM GPG
     * =========================================================
     */
    private async deleteSecretKey(fingerprint: string): Promise<void> {
        await execFileAsync(
            "gpg",
            ["--batch", "--yes", "--delete-secret-key", fingerprint],
            {
                env: {
                    ...process.env,
                    GNUPGHOME: this.gnupgHome,
                },
            },
        );
    }

    /**
     * =========================================================
     * ROLLBACK GPG KEY
     * =========================================================
     */
    private async rollbackGpgKey(fingerprint: string) {
        try {
            /**
             * Delete secret key first.
             */
            try {
                await execFileAsync(
                    "gpg",
                    ["--batch", "--yes", "--delete-secret-key", fingerprint],
                    {
                        env: {
                            ...process.env,
                            GNUPGHOME: this.gnupgHome,
                        },
                    },
                );
            } catch {
                /**
                 * Secret key might already have
                 * been deleted.
                 */
            }

            /**
             * Delete public key.
             */
            try {
                await execFileAsync(
                    "gpg",
                    ["--batch", "--yes", "--delete-key", fingerprint],
                    {
                        env: {
                            ...process.env,
                            GNUPGHOME: this.gnupgHome,
                        },
                    },
                );
            } catch {
                /**
                 * Public key might already have
                 * been deleted.
                 */
            }
        } catch (rollbackError) {
            console.error("[KeysService] GPG rollback failed", {
                fingerprint,
                error: rollbackError,
            });
        }
    }

    /**
     * =========================================================
     * EXTRACT FINGERPRINT
     * =========================================================
     */
    private extractFingerprint(output: string): string | null {
        const line = output.split("\n").find((line) => line.startsWith("fpr:"));

        if (!line) {
            return null;
        }

        const parts = line.split(":");

        return parts[9] ?? null;
    }

    /**
     * =========================================================
     * CALCULATE EXPIRATION
     * =========================================================
     */
    private calculateExpiresAt(expiresIn: string): Date | null {
        const match = expiresIn.match(/^(\d+)([dmy])$/);

        if (!match) {
            return null;
        }

        const value = Number(match[1]);

        const unit = match[2];

        const date = new Date();

        if (unit === "d") {
            date.setDate(date.getDate() + value);
        }

        if (unit === "m") {
            date.setMonth(date.getMonth() + value);
        }

        if (unit === "y") {
            date.setFullYear(date.getFullYear() + value);
        }

        return date;
    }

    /**
     * =========================================================
     * DECRYPT PRIVATE KEY FOR SIGNING
     *
     * Dùng bởi SignaturesService khi ký hợp đồng. Không trả private
     * key ra ngoài signature-service (chỉ dùng nội bộ, ngay lập tức
     * import vào keyring tạm rồi xoá).
     * =========================================================
     */
    async getDecryptedPrivateKeyForSigning(
        identityId: string,
        passphrase: string,
    ): Promise<{
        gnupgKeyId: string;
        fingerprint: string;
        privateKey: string;
    }> {
        const key = await this.prisma.gnupgKey.findFirst({
            where: { identityId, status: "ACTIVE" },
            orderBy: { createdAt: "desc" },
        });

        if (!key) {
            throw new RpcException({
                statusCode: 404,
                message: "Tài khoản chưa có chữ ký số.",
            });
        }

        if (key.expiresAt && key.expiresAt.getTime() < Date.now()) {
            throw new RpcException({
                statusCode: 400,
                message: "Chữ ký số đã hết hạn.",
            });
        }

        const privateKey = await this.decryptPrivateKey(
            key.encryptedPrivateKey,
            key.encryptionSalt,
            key.encryptionIv,
            key.encryptionAuthTag,
            passphrase,
        );

        return {
            gnupgKeyId: key.id,
            fingerprint: key.fingerprint,
            privateKey,
        };
    }
}
