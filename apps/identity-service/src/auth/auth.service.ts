import { IdentityStatus } from "@prisma/client-identity";
import { Injectable, Logger, Optional } from "@nestjs/common";
import { RpcException } from "@nestjs/microservices";
import { PrismaService } from "../prisma/prisma.service";
import { IdentityProjectionProducerService } from "../projections/identity-projection-producer.service";
import { RegisterDto } from "./dto/register.dto";
import { LoginDto } from "./dto/login.dto";
import * as bcrypt from "bcrypt";

@Injectable()
export class AuthService {
    private readonly logger = new Logger(AuthService.name);

    constructor(
        private readonly prisma: PrismaService,
        @Optional()
        private readonly syncProducer?: IdentityProjectionProducerService,
    ) {}

    async register(dto: RegisterDto & { ipAddress?: string }) {
        const email = dto.email ? dto.email.trim().toLowerCase() : "";
        this.logger.log(
            `Registering new identity for email: ${email}, role: ${dto.role}`,
        );

        // 1. Check if email exists
        const existingUser = await this.prisma.identity.findFirst({
            where: {
                email: {
                    equals: email,
                    mode: "insensitive",
                },
            },
        });
        if (existingUser) {
            throw new RpcException({
                message: "Email is already registered",
                statusCode: 400,
            });
        }

        // 2. Find or Create Role (ensure CUSTOMER / PROVIDER roles exist; never allow ADMIN self-registration)
        const targetRoleName = dto.role || "CUSTOMER";
        if (!["CUSTOMER", "PROVIDER"].includes(targetRoleName)) {
            throw new RpcException({
                message: "Only CUSTOMER or PROVIDER roles are allowed during registration",
                statusCode: 400,
            });
        }
        let role = await this.prisma.role.findUnique({
            where: { name: targetRoleName },
        });

        if (!role) {
            this.logger.log(
                `Role ${targetRoleName} not found in DB. Auto-seeding role...`,
            );
            role = await this.prisma.role.create({
                data: {
                    name: targetRoleName,
                    description: `Default ${targetRoleName} role`,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
            });
        }

        // 3. Hash Password
        const passwordHash = await bcrypt.hash(dto.password, 10);

        // 4. Create Identity matching exact Prisma schema
        const runTx = <T>(fn: (tx: any) => Promise<T>): Promise<T> =>
            this.syncProducer
                ? this.syncProducer.runInTx(fn)
                : typeof (this.prisma as any).$transaction === "function"
                  ? (this.prisma as any).$transaction(fn)
                  : fn(this.prisma);

        const newIdentity = await runTx(async (tx) => {
            const created = await tx.identity.create({
                data: {
                    email: dto.email,
                    phone: dto.phoneNumber || "",
                    passwordHash,
                    roleId: role.id,
                    status: "ACTIVE",
                    isEkycVerified: false,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
            });
            if (this.syncProducer && created) {
                await this.syncProducer.enqueueUserDisplaySynced(tx, created);
            }
            return created;
        });

        return {
            id: newIdentity.id,
            email: newIdentity.email,
            role: role.name,
            status: newIdentity.status,
            isEkycVerified: newIdentity.isEkycVerified,
        };
    }

    async login(dto: LoginDto & { ipAddress?: string }) {
        const email = dto.email ? dto.email.trim().toLowerCase() : "";
        this.logger.log(`Attempting login for email: ${email}`);

        // 1. Find User (case insensitive) — no status filter so we can give a specific error
        const identity = await this.prisma.identity.findFirst({
            where: {
                email: {
                    equals: email,
                    mode: "insensitive",
                },
            },
            include: {
                role: true,
                providers: {
                    select: { id: true },
                    orderBy: { createdAt: "asc" },
                    take: 1,
                },
            },
        });

        if (!identity) {
            throw new RpcException({
                message: "Invalid credentials",
                statusCode: 401,
            });
        }

        // 2. Check account status before verifying password
        if (identity.status !== 'ACTIVE') {
            throw new RpcException({
                message: "Tài khoản của bạn đã bị tạm khóa. Vui lòng liên hệ hỗ trợ.",
                statusCode: 403,
            });
        }

        // 3. Verify Password
        const isPasswordValid = await bcrypt.compare(
            dto.password,
            identity.passwordHash,
        );
        if (!isPasswordValid) {
            throw new RpcException({
                message: "Invalid credentials",
                statusCode: 401,
            });
        }

        return {
            user: {
                id: identity.id,
                email: identity.email,
                role: identity.role.name,
                isEkycVerified: identity.isEkycVerified,
                providerId: identity.providers[0]?.id ?? null,
            },
        };
    }

    async changePassword(userId: string, currentPassword: string, newPassword: string) {
        const identity = await this.prisma.identity.findUnique({ where: { id: userId } });
        if (!identity) throw new RpcException({ message: "Tài khoản không tồn tại", statusCode: 404 });
        const valid = await bcrypt.compare(currentPassword, identity.passwordHash);
        if (!valid) throw new RpcException({ message: "Mật khẩu hiện tại không chính xác", statusCode: 400 });
        if (currentPassword === newPassword) throw new RpcException({ message: "Mật khẩu mới phải khác mật khẩu hiện tại", statusCode: 400 });
        const passwordHash = await bcrypt.hash(newPassword, 10);
        await this.prisma.identity.update({ where: { id: userId }, data: { passwordHash, updatedAt: new Date() } });
        return { success: true };
    }

    async getUserProfile(userId: string) {
        const identity = await this.prisma.identity.findUnique({
            where: { id: userId },
            include: {
                role: true,
                providers: {
                    select: { id: true },
                    orderBy: { createdAt: "asc" },
                    take: 1,
                },
            },
        });

        if (!identity) {
            throw new RpcException({
                message: "Account does not exist",
                statusCode: 401,
            });
        }

        return {
            id: identity.id,
            email: identity.email,
            role: identity.role.name,
            isEkycVerified: identity.isEkycVerified,
            providerId: identity.providers[0]?.id ?? null,
        };
    }

    async checkUserActive(userId: string) {
        const user = await this.prisma.identity.findUnique({
            where: { id: userId },
            select: {
                status: true,
            },
        });

        if (user && user.status == IdentityStatus.ACTIVE) {
            return true;
        }

        return false;
    }

    async switchProfile(userId: string, providerId: string) {
        const provider = await this.prisma.provider.findFirst({
            where: { id: providerId, identityId: userId },
            include: { identity: { select: { roleId: true, role: { select: { name: true } } } } },
        });

        if (!provider) {
            return { success: false };
        }

        if (provider.identity.role.name !== 'PROVIDER') {
            const providerRole = await this.prisma.role.findUnique({ where: { name: 'PROVIDER' }, select: { id: true } });
            if (!providerRole) return { success: false };
            await this.prisma.identity.update({
                where: { id: userId },
                data: { roleId: providerRole.id, updatedAt: new Date() },
            });
        }

        return { success: true };
    }
}
