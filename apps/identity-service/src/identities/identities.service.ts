import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { PrismaService } from '../prisma/prisma.service';
import { IdentityProjectionProducerService } from '../projections/identity-projection-producer.service';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { IdentityStatus, ProviderStatus } from '@prisma/client-identity';
import {
  CommandPatterns,
  DEFAULT_TENANT_SCOPE,
  deriveCommandIdempotencyKey,
  NotificationPatterns,
  NotificationTargetTypeValue,
  OutboxService,
  SecureRpcService,
} from '@app/common';
import { randomUUID } from 'node:crypto';

@Injectable()
export class IdentitiesService {
  private readonly logger = new Logger(IdentitiesService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject('NOTIFICATION_SERVICE') private readonly notificationClient: ClientProxy,
    private readonly secureRpc: SecureRpcService,
    @Optional() private readonly syncProducer?: IdentityProjectionProducerService,
    @Optional() private readonly outboxService?: OutboxService,
  ) { }

  private runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return this.syncProducer ? this.syncProducer.runInTx(fn) : fn(this.prisma);
  }

  async getProfile(id: string) {
    this.logger.log(`Fetching profile for identity: ${id}`);

    const identity = await this.prisma.identity.findUnique({
      where: { id },
      include: {
        role: {
          include: {
            permissions: {
              include: { permission: true }
            }
          }
        },
      }
    });

    if (!identity) {
      throw new NotFoundException('Identity not found');
    }

    // Omit sensitive data
    const { passwordHash, ...safeIdentity } = identity;
    return safeIdentity;
  }

  /**
   * Get identity with latest IdentityDocument (from eKYC).
   * Used by customer Settings page to show real personal info.
   */
  async getMyProfile(id: string) {
    this.logger.log(`Fetching my profile with document for identity: ${id}`);

    const identity = await this.prisma.identity.findUnique({ where: { id } });
    if (!identity) throw new NotFoundException('Identity not found');

    // Get the most recent VERIFIED verification first, fallback to latest any
    const verification = await this.prisma.identityVerification.findFirst({
      where: { identityId: id },
      orderBy: { createdAt: 'desc' },
      include: {
        documents: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    });

    const doc = verification?.documents?.[0] ?? null;
    const { passwordHash, ...safe } = identity;

    return {
      ...safe,
      verificationStatus: verification?.status ?? null,
      verifiedAt: verification?.verifiedAt ?? null,
      faceSimilarity: verification?.faceSimilarity ?? null,
      document: doc
        ? {
            id: doc.id,
            documentType: doc.documentType,
            documentNumber: doc.documentNumber,
            fullName: doc.fullName,
            dateOfBirth: doc.dateOfBirth,
            gender: doc.gender,
            nationality: doc.nationality,
            placeOfOrigin: (doc as any).placeOfOrigin ?? (doc as any).place_of_origin ?? null,
            placeOfResidence: (doc as any).placeOfResidence ?? (doc as any).place_of_residence ?? null,
            issueDate: doc.issueDate,
            expiryDate: doc.expiryDate,
            issuingAuthority: doc.issuingAuthority,
          }
        : null,
    };
  }

  async updateProfile(id: string, dto: UpdateProfileDto) {
    this.logger.log(`Updating profile for identity: ${id}`);

    // Ensure exists
    await this.getProfile(id);

    const updated = await this.runInTx(async (tx) => {
      const next = await tx.identity.update({
        where: { id },
        data: {
          status: dto.status ? (dto.status as IdentityStatus) : undefined,
          revision: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      if (this.syncProducer && next) {
        await this.syncProducer.enqueueUserDisplaySynced(tx, next);
      }
      return next;
    });

    const { passwordHash, ...safeIdentity } = updated;
    return safeIdentity;
  }

  async resolveNotificationRecipients(payload: {
    targetType: NotificationTargetTypeValue;
    targetRole?: string;
    recipientIds?: string[];
  }) {
    const where = this.buildNotificationRecipientWhere(payload);

    const identities = await this.prisma.identity.findMany({
      where,
      select: {
        id: true,
        email: true,
        phone: true,
        status: true,
        isEkycVerified: true,
        role: {
          select: {
            name: true,
          },
        },
        verifications: {
          where: { verifiedAt: { not: null } },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            documents: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: { fullName: true },
            },
          },
        },
      },
    });

    return identities.map(({ verifications, role, ...identity }) => ({
      ...identity,
      fullName: verifications[0]?.documents[0]?.fullName ?? null,
      role: role?.name ?? null,
    }));
  }

  private buildNotificationRecipientWhere(payload: {
    targetType: NotificationTargetTypeValue;
    targetRole?: string;
    recipientIds?: string[];
  }) {
    if (payload.targetType === NotificationTargetTypeValue.ALL) {
      return {};
    }

    if (payload.targetType === NotificationTargetTypeValue.ROLE && payload.targetRole) {
      const roleStr = payload.targetRole;
      return {
        role: {
          name: {
            in: [roleStr, roleStr.toLowerCase(), roleStr.toUpperCase()],
          },
        },
      };
    }

    return {
      id: {
        in: payload.recipientIds || [],
      },
    };
  }

  async getIdentitiesBatch(identityIds: string[]) {
    if (!identityIds || identityIds.length === 0) return [];
    const uniqueIds = [...new Set(identityIds.filter(Boolean))];
    if (uniqueIds.length === 0) return [];

    const identities = await this.prisma.identity.findMany({
      where: { id: { in: uniqueIds } },
      select: {
        id: true,
        email: true,
        phone: true,
        status: true,
        isEkycVerified: true,
        verifications: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            status: true,
            documents: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: {
                fullName: true,
                documentNumber: true,
                dateOfBirth: true,
                gender: true,
                nationality: true,
                placeOfOrigin: true,
                placeOfResidence: true,
              },
            },
          },
        },
      },
    });

    return identities.map((id) => {
      const doc = id.verifications[0]?.documents[0];
      return {
        id: id.id,
        email: id.email,
        phone: id.phone,
        status: id.status,
        isEkycVerified: id.isEkycVerified,
        fullName: doc?.fullName || '',
        cccd: doc?.documentNumber || '',
        documentNumber: doc?.documentNumber || '',
        dateOfBirth: doc?.dateOfBirth ? doc.dateOfBirth.toISOString() : null,
        gender: doc?.gender || '',
        address: doc?.placeOfResidence || '',
        placeOfResidence: doc?.placeOfResidence || '',
        placeOfOrigin: doc?.placeOfOrigin || '',
        nationality: doc?.nationality || 'Việt Nam',
      };
    });
  }

  /**
   * Map DB IdentityStatus (ACTIVE/INACTIVE) sang admin contract (ACTIVE/SUSPENDED).
   * DB chỉ có ACTIVE/INACTIVE, trong khi admin UI dùng SUSPENDED cho trạng thái khóa.
   */
  private toAdminStatus(dbStatus: string): string {
    return dbStatus === 'INACTIVE' ? 'SUSPENDED' : dbStatus;
  }

  /** Map admin contract (ACTIVE/SUSPENDED) sang DB IdentityStatus. */
  private toDbStatus(adminStatus: string): IdentityStatus {
    return adminStatus === 'SUSPENDED' ? 'INACTIVE' : 'ACTIVE';
  }

  /** Admin — danh sách Identity với filter + pagination (chỉ dùng DB identity). */
  async adminFindAll(payload: {
    role?: string;
    status?: string;
    isEkycVerified?: string;
    providerStatus?: ProviderStatus;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(payload?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(payload?.limit) || 20));

    const where: any = {};
    if (payload?.role) {
      where.role = {
        name: { in: [payload.role, payload.role.toUpperCase()] },
      };
    }
    if (payload?.status === 'ACTIVE' || payload?.status === 'SUSPENDED') {
      where.status = this.toDbStatus(payload.status);
    }
    if (
      payload?.isEkycVerified !== undefined &&
      payload?.isEkycVerified !== null &&
      payload.isEkycVerified !== ''
    ) {
      where.isEkycVerified = payload.isEkycVerified === 'true';
    }
    if (payload?.search) {
      where.email = { contains: payload.search, mode: 'insensitive' };
    }
    if (payload?.providerStatus) {
      where.providers = { some: { status: payload.providerStatus } };
    }

    const [total, identities] = await Promise.all([
      this.prisma.identity.count({ where }),
      this.prisma.identity.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          email: true,
          phone: true,
          status: true,
          isEkycVerified: true,
          createdAt: true,
          role: { select: { name: true } },
          verifications: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: {
              status: true,
              verifiedAt: true,
              documents: {
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: { fullName: true, documentNumber: true },
              },
            },
          },
          providers: {
            ...(payload?.providerStatus ? { where: { status: payload.providerStatus } } : {}),
            select: {
              id: true,
              providerName: true,
              status: true,
              businessType: true,
              providerType: true,
              createdAt: true,
            },
          },
        },
      }),
    ]);

    const items = identities.map((identity) => ({
      id: identity.id,
      email: identity.email,
      phone: identity.phone,
      status: this.toAdminStatus(identity.status),
      isEkycVerified: identity.isEkycVerified,
      role: identity.role?.name ?? null,
      fullName: identity.verifications[0]?.documents[0]?.fullName ?? null,
      documentNumber:
        identity.verifications[0]?.documents[0]?.documentNumber ?? null,
      verificationStatus: identity.verifications[0]?.status ?? null,
      verifiedAt: identity.verifications[0]?.verifiedAt ?? null,
      createdAt: identity.createdAt,
      providers: identity.providers,
    }));

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /** Admin — chi tiết 1 Identity + IdentityDocument + IdentityVerification. */
  async adminFindOne(id: string) {
    const identity = await this.prisma.identity.findUnique({
      where: { id },
      include: {
        role: { select: { name: true } },
        verifications: {
          orderBy: { createdAt: 'desc' },
          include: {
            documents: { orderBy: { createdAt: 'desc' } },
          },
        },
        providers: true,
      },
    });

    if (!identity) {
      throw new NotFoundException('Identity not found');
    }

    const { passwordHash, role: roleRel, ...safe } = identity;
    return {
      ...safe,
      status: this.toAdminStatus(safe.status),
      role: roleRel?.name ?? null,
    };
  }

  /**
   * Admin — thống kê Identity cho dashboard: đếm theo role (CUSTOMER/PROVIDER),
   * đếm user ACTIVE chưa eKYC (pendingEkyc).
   */
  async adminGetStats() {
    const [totalCustomers, totalProviders, pendingEkyc] = await Promise.all([
      this.prisma.identity.count({
        where: { role: { name: 'CUSTOMER' } },
      }),
      this.prisma.identity.count({
        where: { role: { name: 'PROVIDER' } },
      }),
      this.prisma.identity.count({
        where: {
          status: 'ACTIVE',
          isEkycVerified: false,
          // eKYC chỉ áp dụng cho CUSTOMER/PROVIDER — loại ADMIN
          // (admin seed mặc định isEkycVerified = false) khỏi KPI.
          role: { name: { in: ['CUSTOMER', 'PROVIDER'] } },
        },
      }),
    ]);

    return { totalCustomers, totalProviders, pendingEkyc };
  }

  /**
   * Admin — khóa/mở tài khoản (ACTIVE/SUSPENDED).
   * Chặn target là ADMIN hoặc chính admin đang thao tác để tránh khóa nhầm/khóa toàn bộ admin.
   */
  async adminUpdateStatus(
    id: string,
    status: 'ACTIVE' | 'SUSPENDED',
    actingAdminId?: string,
  ) {
    const identity = await this.prisma.identity.findUnique({
      where: { id },
      select: { id: true, status: true, role: { select: { name: true } } },
    });
    if (!identity) {
      throw new NotFoundException('Identity not found');
    }

    const roleName = identity.role?.name?.toUpperCase() ?? '';
    if (roleName === 'ADMIN') {
      throw new ForbiddenException('Không thể thay đổi trạng thái tài khoản ADMIN');
    }
    if (actingAdminId && id === actingAdminId) {
      throw new ForbiddenException('Không thể khóa/mở chính tài khoản của bạn');
    }

    const previousStatus = this.toAdminStatus(identity.status);
    const title = status === 'SUSPENDED' ? 'Tài khoản bị khóa' : 'Tài khoản được mở khóa';
    const notifType = status === 'SUSPENDED' ? 'ACCOUNT_LOCKED' : 'ACCOUNT_UNLOCKED';
    const message =
      status === 'SUSPENDED'
        ? 'Tài khoản của bạn đã bị tạm khóa do vi phạm chính sách. Vui lòng liên hệ hỗ trợ để biết thêm chi tiết.'
        : 'Tài khoản của bạn đã được mở khóa. Bạn có thể đăng nhập lại bình thường.';

    let queuedDurableNotification = false;
    const updated = await this.runInTx(async (tx) => {
      const next = await tx.identity.update({
        where: { id },
        data: {
          status: this.toDbStatus(status),
          revision: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      if (this.syncProducer && next) {
        await this.syncProducer.enqueueUserDisplaySynced(tx, next);
      }
      if (typeof (this.outboxService as any)?.enqueueCommand === 'function' && tx?.outboxMessage) {
        const commandId = randomUUID();
        await this.outboxService!.enqueueCommand(tx, {
          commandId,
          commandType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
          targetService: 'notification-service',
          idempotencyKey: deriveCommandIdempotencyKey({
            operationScope: 'IDENTITY_STATUS_NOTIF_V1',
            commandType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
            actorId: actingAdminId || 'admin',
            tenantScope: DEFAULT_TENANT_SCOPE,
            rawKey: `${id}:${next.revision}:${notifType}`,
          }),
          correlationId: randomUUID(),
          aggregateType: 'Identity',
          aggregateId: id,
          payload: { userId: id, title, content: message, type: notifType },
        });
        queuedDurableNotification = true;
      }
      return next;
    });

    const { passwordHash, ...safe } = updated;

    // Fallback to Sync RPC only when Outbox Command infrastructure is unavailable (e.g. isolated unit tests)
    if (!queuedDurableNotification) {
      this.secureRpc.send(
        this.notificationClient,
        { cmd: NotificationPatterns.CREATE_IN_APP },
        {
          userId: id,
          title,
          content: message,
          type: notifType,
        },
      ).catch(() => {
        this.logger.warn('[IdentitiesService] Failed to send in-app notification for account status change');
      });
    }

    return {
      ...safe,
      status: this.toAdminStatus(safe.status),
      previousStatus,
    };
  }
}

