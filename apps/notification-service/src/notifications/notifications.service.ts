import { BadRequestException, Inject, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { NotificationProjectionService } from "../projections/notification-projection.service";
import {
  IdentityNotificationPatterns,
  NotificationEventType,
  NotificationTargetTypeValue,
  ProviderIdentityPatterns,
  SecureRpcService,
} from "@app/common";
import {
  NotificationChannel,
  NotificationKind,
  NotificationStatus,
  NotificationTargetType,
  Prisma,
} from "@prisma/client-notification";
import { PrismaService } from '../prisma/prisma.service';
import { CreateAdminNotificationDto } from "./dto/create-admin-notification.dto";
import { CreateEventNotificationDto } from "./dto/create-event-notification.dto";
import { ListNotificationsDto } from "./dto/list-notifications.dto";
import { MarkNotificationReadDto } from "./dto/mark-read.dto";
import { NotificationsGateway } from "./notifications.gateway";

type NotificationRecipient = {
  id: string;
  email: string;
  role: string;
};

export interface NotificationListItem {
  id: string;
  title: string | null;
  content: string | null;
  status: string;
  channel: string;
  sendAt: Date;
  createdBy?: string | null;
}

@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: NotificationsGateway,
    private readonly secureRpc: SecureRpcService,
    @Inject("IDENTITY_SERVICE")
    private readonly identityClient: ClientProxy,
    @Optional()
    private readonly projectionService?: NotificationProjectionService,
  ) { }

  async onModuleInit() {
    try {
      await this.prisma.notification.updateMany({
        where: {
          OR: [
            { title: "Thông báo hệ thống" },
            { content: "Nội dung thông báo hệ thống." },
            { title: null },
            { content: null },
          ],
        },
        data: {
          title: "Thông báo từ quản trị viên",
          content: "Bạn có một thông báo mới từ Quản trị viên hệ thống.",
        },
      });
      this.logger.log("✅ Auto-cleaned up old generic notification records in DB");
    } catch (err) {
      this.logger.error("Failed to auto-cleanup old notification records:", err);
    }
  }

  // ── Admin & Event Notifications ───────────────────────────────────────────

  async createAdminNotification(
    dto: CreateAdminNotificationDto,
    adminId?: string,
  ) {
    this.logger.log(`[Service] createAdminNotification dto=${JSON.stringify(dto)} adminId=${adminId}`);
    if (!adminId) throw new BadRequestException("Không xác định được tài khoản admin gửi thông báo.");

    const title = dto.title?.trim();
    const content = dto.content?.trim();
    if (!title || !content) throw new BadRequestException("Tiêu đề và nội dung thông báo không được để trống.");

    // Resolve the audience before creating anything. A failed identity lookup must not
    // silently turn a broadcast into a notification to the admin or a fake user.
    const recipients = await this.resolveRecipients({
      targetType: dto.targetType,
      targetRole: dto.targetRole,
      recipientIds: dto.recipientIds,
    });
    const recipientIds = [...new Set(recipients.map((recipient) => recipient.id).filter(Boolean))];
    if (recipientIds.length === 0) {
      throw new BadRequestException("Không tìm thấy người nhận phù hợp với đối tượng đã chọn.");
    }

    const now = new Date();
    const payload = this.toJson({
      ...(dto.payload || {}),
      ...(dto.targetRole ? { targetRole: dto.targetRole } : {}),
    });

    const created = await this.prisma.$transaction(async (tx) => {
      const broadcast = await tx.adminBroadcast.create({
        data: {
          createdBy: adminId,
          targetType: dto.targetType as NotificationTargetType,
          targetRole: dto.targetRole || null,
          title,
          content,
          payload,
          channel: NotificationChannel.IN_APP,
          sendAt: now,
          createdAt: now,
          updatedAt: now,
        },
      });

      await tx.adminBroadcastRecipient.createMany({
        data: recipientIds.map((userId) => ({
          broadcastId: broadcast.id,
          userId,
          status: NotificationStatus.SENT,
          deliveredAt: now,
          createdAt: now,
          updatedAt: now,
        })),
      });

      const recipientRows = await tx.adminBroadcastRecipient.findMany({
        where: { broadcastId: broadcast.id },
      });
      return { broadcast, recipientRows };
    });

    const recipientItems = new Map(created.recipientRows.map((row) => [row.userId, row]));
    for (const userId of recipientIds) {
      const recipient = recipientItems.get(userId);
      if (!recipient) continue;
      this.gateway.emitNewNotification(userId, {
        id: recipient.id,
        userId,
        kind: NotificationKind.BROADCAST,
        targetType: created.broadcast.targetType,
        createdBy: created.broadcast.createdBy,
        payload: created.broadcast.payload,
        title: created.broadcast.title,
        content: created.broadcast.content,
        channel: created.broadcast.channel,
        status: recipient.status,
        sendAt: created.broadcast.sendAt,
        deliveredAt: recipient.deliveredAt,
        readAt: recipient.readAt,
        createdAt: recipient.createdAt,
        updatedAt: recipient.updatedAt,
        source: "ADMIN_BROADCAST",
      });
      this.gateway.emitUnreadCount(userId, await this.unreadCount(userId));
    }

    return {
      ...created.broadcast,
      kind: NotificationKind.BROADCAST,
      status: NotificationStatus.SENT,
      recipientCount: recipientIds.length,
    };
  }

  async listAdminBroadcasts(dto: ListNotificationsDto) {
    const page = dto.page || 1;
    const limit = dto.limit || 20;
    const skip = (page - 1) * limit;
    const take = skip + limit;
    const [broadcasts, total, legacyRows] = await this.prisma.$transaction([
      this.prisma.adminBroadcast.findMany({
        orderBy: [{ sendAt: "desc" }, { id: "desc" }],
        take,
        include: { _count: { select: { recipients: true } } },
      }),
      this.prisma.adminBroadcast.count(),
      this.prisma.notification.findMany({
        where: { kind: NotificationKind.BROADCAST },
        orderBy: [{ sendAt: "desc" }, { id: "desc" }],
        select: {
          id: true,
          targetType: true,
          createdBy: true,
          payload: true,
          title: true,
          content: true,
          channel: true,
          status: true,
          sendAt: true,
          createdAt: true,
          updatedAt: true,
          readAt: true,
        },
      }),
    ]);

    const ids = broadcasts.map((broadcast) => broadcast.id);
    const readCounts = ids.length
      ? await this.prisma.adminBroadcastRecipient.groupBy({
          by: ["broadcastId"],
          where: { broadcastId: { in: ids }, status: NotificationStatus.READ },
          _count: { _all: true },
        })
      : [];
    const readCountByBroadcast = new Map(readCounts.map((row) => [row.broadcastId, row._count._all]));

    const currentItems = broadcasts.map((broadcast) => ({
        ...broadcast,
        id: broadcast.id,
        kind: NotificationKind.BROADCAST,
        status: NotificationStatus.SENT,
        source: "ADMIN_BROADCAST",
        recipientCount: broadcast._count.recipients,
        readCount: readCountByBroadcast.get(broadcast.id) || 0,
        payload: broadcast.payload,
      }));

    // Keep previously sent admin broadcasts visible in the admin history.
    // Old versions stored identical message content once per recipient, so group
    // those rows into one logical entry while preserving recipient/read totals.
    const legacyGroups = new Map<string, typeof legacyRows>();
    for (const row of legacyRows) {
      const key = JSON.stringify([
        row.createdBy || "",
        row.title || "",
        row.content || "",
        row.targetType || "",
        row.sendAt.toISOString(),
        row.payload ?? null,
      ]);
      const group = legacyGroups.get(key) || [];
      group.push(row);
      legacyGroups.set(key, group);
    }
    const legacyItems = [...legacyGroups.values()].map((rows) => {
      const first = rows[0];
      return {
        ...first,
        userId: null,
        kind: NotificationKind.BROADCAST,
        source: "NOTIFICATION" as const,
        recipientCount: rows.length,
        readCount: rows.filter((row) => row.status === NotificationStatus.READ).length,
      };
    });
    const allItems = [...currentItems, ...legacyItems]
      .sort((a, b) => {
        const timeDifference = new Date(b.sendAt).getTime() - new Date(a.sendAt).getTime();
        return timeDifference || b.id.localeCompare(a.id);
      })
      .slice(skip, skip + limit);
    const combinedTotal = total + legacyItems.length;

    return {
      items: allItems,
      meta: {
        page,
        limit,
        total: combinedTotal,
        totalPages: Math.ceil(combinedTotal / limit),
        unreadCount: 0,
      },
    };
  }

  async createEventNotification(dto: CreateEventNotificationDto) {
    const payloadObj = (dto.payload || {}) as Record<string, unknown>;
    const title =
      dto.title?.trim() ||
      (payloadObj["title"] as string)?.trim() ||
      this.getDefaultTitle(dto.eventType);

    const content =
      dto.content?.trim() ||
      (payloadObj["content"] as string)?.trim() ||
      (payloadObj["message"] as string)?.trim() ||
      (payloadObj["description"] as string)?.trim() ||
      this.getDefaultContent(dto.eventType, payloadObj);

    return this.createForRecipients(dto.recipientIds, {
      kind: NotificationKind.EVENT,
      eventType: dto.eventType,
      actorId: dto.actorId,
      title,
      content,
      entityType: dto.entityType,
      entityId: dto.entityId,
      payload: this.toJson(dto.payload),
    });
  }

  async listForUser(dto: ListNotificationsDto) {
    const page = dto.page || 1;
    const limit = dto.limit || 20;
    const offset = (page - 1) * limit;
    const take = offset + limit;
    const userId = dto.userId || "00000000-0000-0000-0000-000000000000";

    // Mỗi người nhận có một bản ghi riêng: USER/ROLE/ALL đã được mở rộng thành recipientIds lúc tạo.
    // Vì vậy luôn lọc userId cho người dùng thường; bỏ lọc sẽ làm lộ bản ghi của người nhận khác.
    // adminView=true (admin xem toàn hệ thống) mới được bỏ lọc userId.
    const where: Prisma.NotificationWhereInput = dto.adminView
      ? {}
      : { userId, channel: NotificationChannel.IN_APP };

    if (!dto.adminView) {
      Object.assign(where, dto.unreadOnly ? { status: { not: NotificationStatus.READ } } : {});
    } else if (dto.unreadOnly) {
      Object.assign(where, { status: { not: NotificationStatus.READ } });
    }

    const [items, total, broadcastRecipients, broadcastTotal, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        include: {
          template: true,
        },
        orderBy: [{ sendAt: "desc" }, { id: "desc" }],
        skip: dto.adminView ? offset : 0,
        take: dto.adminView ? limit : take,
      }),
      this.prisma.notification.count({ where }),
      dto.adminView
        ? Promise.resolve([])
        : this.prisma.adminBroadcastRecipient.findMany({
            where: {
              userId,
              ...(dto.unreadOnly ? { status: { not: NotificationStatus.READ } } : {}),
            },
            include: { broadcast: true },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take,
          }),
      dto.adminView
        ? Promise.resolve(0)
        : this.prisma.adminBroadcastRecipient.count({
            where: {
              userId,
              ...(dto.unreadOnly ? { status: { not: NotificationStatus.READ } } : {}),
            },
          }),
      this.unreadCount(userId),
    ]);

    const senderNames = await this.getSenderNameMap(items);
    const mappedItems = items.map((item) => {
      const payloadObj = (item.payload || {}) as Record<string, unknown>;
      const notifType = payloadObj["type"] as string | undefined;

      let fallbackTitle = "Thông báo từ hệ thống";
      let fallbackContent = "Bạn có một thông báo mới từ hệ thống ServiceHub.";

      if (item.eventType) {
        fallbackTitle = this.getDefaultTitle(item.eventType);
        fallbackContent = this.getDefaultContent(item.eventType, payloadObj);
      } else if (notifType) {
        switch (notifType) {
          case "MAINTENANCE":
            fallbackTitle = "Thông báo bảo trì";
            fallbackContent = "Hệ thống sắp tiến hành bảo trì dịch vụ. Rất mong quý khách thông cảm.";
            break;
          case "WARNING":
            fallbackTitle = "Cảnh báo hệ thống";
            fallbackContent = "Vui lòng lưu ý các thông tin cảnh báo quan trọng từ quản trị viên.";
            break;
          case "INFO":
            fallbackTitle = "Thông tin hệ thống";
            fallbackContent = "Bạn nhận được cập nhật thông tin mới từ hệ thống.";
            break;
          case "ANNOUNCEMENT":
          default:
            fallbackTitle = "Thông cáo từ quản trị viên";
            fallbackContent = "Bạn có một thông cáo mới từ Quản trị viên hệ thống.";
            break;
        }
      }

      const rawTitle = item.title?.trim();
      const rawContent = item.content?.trim();

      const isGenericTitle = !rawTitle || rawTitle === "Thông báo hệ thống";
      const isGenericContent = !rawContent || rawContent === "Nội dung thông báo hệ thống.";

      const title = !isGenericTitle ? rawTitle : (item.template?.title || fallbackTitle);
      const content = !isGenericContent ? rawContent : (item.template?.content || fallbackContent);

      return {
        ...item,
        title,
        content,
        targetType: item.targetType || "ALL",
        senderName: this.getSenderName(item.actorId, item.createdBy, senderNames),
      };
    });

    const mappedBroadcasts = broadcastRecipients.map(({ broadcast, ...recipient }) => ({
      id: recipient.id,
      userId: recipient.userId,
      templateId: null,
      kind: NotificationKind.BROADCAST,
      eventType: null,
      targetType: broadcast.targetType,
      actorId: null,
      createdBy: broadcast.createdBy,
      entityType: null,
      entityId: null,
      payload: broadcast.payload,
      title: broadcast.title,
      content: broadcast.content,
      channel: broadcast.channel,
      status: recipient.status,
      sendAt: broadcast.sendAt,
      deliveredAt: recipient.deliveredAt,
      readAt: recipient.readAt,
      createdAt: recipient.createdAt,
      updatedAt: recipient.updatedAt,
      source: "ADMIN_BROADCAST" as const,
    }));

    const mergedItems = [...mappedItems, ...mappedBroadcasts]
      .sort((a, b) => {
        const timeDifference = new Date(b.sendAt).getTime() - new Date(a.sendAt).getTime();
        return timeDifference || b.id.localeCompare(a.id);
      })
      .slice(dto.adminView ? 0 : offset, dto.adminView ? limit : take);

    return {
      items: mergedItems,
      meta: {
        page,
        limit,
        total: total + broadcastTotal,
        totalPages: Math.ceil((total + broadcastTotal) / limit),
        unreadCount,
      },
    };
  }

  async markRead(dto: MarkNotificationReadDto) {
    if (dto.source === "ADMIN_BROADCAST") {
      const recipient = await this.prisma.adminBroadcastRecipient.findFirst({
        where: { id: dto.notificationId, userId: dto.userId },
      });
      if (!recipient) throw new NotFoundException("Notification not found");

      const updatedRecipient = await this.prisma.adminBroadcastRecipient.update({
        where: { id: recipient.id },
        data: { status: NotificationStatus.READ, readAt: new Date() },
      });
      this.gateway.emitRead(dto.userId, updatedRecipient.id);
      this.gateway.emitUnreadCount(dto.userId, await this.unreadCount(dto.userId));
      return updatedRecipient;
    }

    const notification = await this.prisma.notification.findFirst({
      where: {
        id: dto.notificationId,
        userId: dto.userId,
        channel: NotificationChannel.IN_APP,
      },
    });

    if (!notification) {
      throw new NotFoundException("Notification not found");
    }

    if (notification.status === NotificationStatus.READ) {
      return notification;
    }

    const updated = await this.prisma.notification.update({
      where: { id: notification.id },
      data: {
        status: NotificationStatus.READ,
        readAt: new Date(),
      },
    });

    this.gateway.emitRead(dto.userId, updated.id);
    this.gateway.emitUnreadCount(dto.userId, await this.unreadCount(dto.userId));

    return updated;
  }

  async getDetailForUser(dto: MarkNotificationReadDto) {
    const ownerWhere = {
      id: dto.notificationId,
      userId: dto.userId,
      channel: NotificationChannel.IN_APP,
    };
    const newlyRead = await this.prisma.notification.updateMany({
      where: { ...ownerWhere, status: { not: NotificationStatus.READ } },
      data: {
        status: NotificationStatus.READ,
        readAt: new Date(),
      },
    });
    const result = await this.prisma.notification.findFirst({
      where: ownerWhere,
      include: { template: true },
    });

    if (result) {
      if (newlyRead.count > 0) {
        this.gateway.emitRead(dto.userId, result.id);
        this.gateway.emitUnreadCount(dto.userId, await this.unreadCount(dto.userId));
      }

      const senderNames = await this.getSenderNameMap([result]);
      return {
        ...result,
        senderName: this.getSenderName(result.actorId, result.createdBy, senderNames),
      };
    }

    const broadcastRecipient = await this.prisma.adminBroadcastRecipient.findFirst({
      where: { id: dto.notificationId, userId: dto.userId },
      include: { broadcast: true },
    });
    if (!broadcastRecipient) {
      // Dùng cùng một phản hồi cho thông báo không tồn tại và thông báo của người khác.
      throw new NotFoundException("Notification not found");
    }

    let readAt = broadcastRecipient.readAt;
    let status = broadcastRecipient.status;
    if (broadcastRecipient.status !== NotificationStatus.READ) {
      const updatedBroadcast = await this.prisma.adminBroadcastRecipient.update({
        where: { id: broadcastRecipient.id },
        data: { status: NotificationStatus.READ, readAt: new Date() },
      });
      readAt = updatedBroadcast.readAt;
      status = updatedBroadcast.status;
      this.gateway.emitRead(dto.userId, broadcastRecipient.id);
      this.gateway.emitUnreadCount(dto.userId, await this.unreadCount(dto.userId));
    }

    const { broadcast } = broadcastRecipient;
    return {
      id: broadcastRecipient.id,
      userId: broadcastRecipient.userId,
      templateId: null,
      kind: NotificationKind.BROADCAST,
      eventType: null,
      targetType: broadcast.targetType,
      actorId: null,
      createdBy: broadcast.createdBy,
      entityType: null,
      entityId: null,
      payload: broadcast.payload,
      title: broadcast.title,
      content: broadcast.content,
      channel: broadcast.channel,
      status,
      sendAt: broadcast.sendAt,
      deliveredAt: broadcastRecipient.deliveredAt,
      readAt,
      createdAt: broadcastRecipient.createdAt,
      updatedAt: broadcastRecipient.updatedAt,
      source: "ADMIN_BROADCAST" as const,
      senderName: "Quản trị viên",
    };
  }

  private async getSenderNameMap(
    notifications: Array<{ actorId: string | null; createdBy: string | null }>,
  ): Promise<Map<string, string>> {
    const identityIds = [...new Set(
      notifications.flatMap((item) => [item.actorId, item.createdBy]).filter((id): id is string => Boolean(id)),
    )];
    if (identityIds.length === 0) return new Map();

    try {
      const useProjection =
        this.projectionService && (await this.projectionService.isProjectionReady());
      if (useProjection && this.projectionService) {
        const res = await this.projectionService.getRecipientDisplayNamesFromProjection(identityIds);
        return new Map(res.data.map((r) => [r.identityId, r.fullName?.trim() || ""]));
      }

      const identities = await this.secureRpc.send<Array<{ id: string; fullName?: string | null }>>(
        this.identityClient,
        { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH },
        { identityIds },
      );
      return new Map(identities.map((identity) => [identity.id, identity.fullName?.trim() || ""]));
    } catch (error) {
      this.logger.warn(
        `Could not resolve notification sender names: ${error instanceof Error ? error.message : String(error)}`,
      );
      return new Map();
    }
  }

  private getSenderName(
    actorId: string | null,
    createdBy: string | null,
    senderNames: Map<string, string>,
  ): string {
    const senderId = actorId ?? createdBy;
    const resolvedName = senderId ? senderNames.get(senderId) : undefined;
    if (resolvedName) return resolvedName;
    if (createdBy) return "Quản trị viên";
    if (actorId) return "Người gửi";
    return "Hệ thống";
  }

  async markAllRead(userId: string) {
    const now = new Date();
    const where: Prisma.NotificationWhereInput = {
      userId,
      channel: NotificationChannel.IN_APP,
      status: { not: NotificationStatus.READ },
    };

    const [notificationResult, broadcastResult] = await this.prisma.$transaction([
      this.prisma.notification.updateMany({
        where,
        data: { status: NotificationStatus.READ, readAt: now },
      }),
      this.prisma.adminBroadcastRecipient.updateMany({
        where: { userId, status: { not: NotificationStatus.READ } },
        data: { status: NotificationStatus.READ, readAt: now },
      }),
    ]);

    const remainingUnread = await this.unreadCount(userId);
    this.gateway.emitUnreadCount(userId, remainingUnread);

    return {
      count: notificationResult.count + broadcastResult.count,
      updated: notificationResult.count + broadcastResult.count,
    };
  }

  async unreadCount(userId: string) {
    const [notificationCount, broadcastCount] = await Promise.all([
      this.prisma.notification.count({
        where: { userId, channel: NotificationChannel.IN_APP, status: { not: NotificationStatus.READ } },
      }),
      this.prisma.adminBroadcastRecipient.count({
        where: { userId, status: { not: NotificationStatus.READ } },
      }),
    ]);
    return notificationCount + broadcastCount;
  }

  private async createForRecipients(
    recipientIds: string[],
    data: {
      kind: NotificationKind;
      title: string;
      content: string;
      targetType?: NotificationTargetType;
      eventType?: string;
      actorId?: string;
      createdBy?: string;
      entityType?: string;
      entityId?: string;
      payload?: Prisma.InputJsonValue;
    },
  ) {
    const uniqueRecipientIds = [...new Set(recipientIds)];
    const now = new Date();
    const payloadObj = (data.payload || {}) as Record<string, unknown>;
    const notifType = payloadObj["type"] as string | undefined;

    let fallbackTitle = "Thông báo từ hệ thống";
    let fallbackContent = "Bạn có một thông báo mới từ hệ thống ServiceHub.";

    if (data.eventType) {
      fallbackTitle = this.getDefaultTitle(data.eventType);
      fallbackContent = this.getDefaultContent(data.eventType, payloadObj);
    } else if (notifType) {
      switch (notifType) {
        case "MAINTENANCE":
          fallbackTitle = "Thông báo bảo trì";
          fallbackContent = "Hệ thống sắp tiến hành bảo trì dịch vụ. Rất mong quý khách thông cảm.";
          break;
        case "WARNING":
          fallbackTitle = "Cảnh báo hệ thống";
          fallbackContent = "Vui lòng lưu ý các thông tin cảnh báo quan trọng từ quản trị viên.";
          break;
        case "INFO":
          fallbackTitle = "Thông tin hệ thống";
          fallbackContent = "Bạn nhận được cập nhật thông tin mới từ hệ thống.";
          break;
        case "ANNOUNCEMENT":
        default:
          fallbackTitle = "Thông cáo từ quản trị viên";
          fallbackContent = "Bạn có một thông cáo mới từ Quản trị viên hệ thống.";
          break;
      }
    }

    const finalTitle = data.title?.trim() || fallbackTitle;
    const finalContent = data.content?.trim() || fallbackContent;

    this.logger.log(
      `[createForRecipients] finalTitle="${finalTitle}" finalContent="${finalContent}" recipients=${uniqueRecipientIds.length}`,
    );

    const notifications = await this.prisma.$transaction(
      uniqueRecipientIds.map((userId) =>
        this.prisma.notification.create({
          data: {
            userId,
            kind: data.kind,
            eventType: data.eventType,
            targetType: data.targetType || NotificationTargetType.ALL,
            actorId: data.actorId,
            createdBy: data.createdBy,
            entityType: data.entityType,
            entityId: data.entityId,
            payload: data.payload,
            title: finalTitle,
            content: finalContent,
            channel: NotificationChannel.IN_APP,
            status: NotificationStatus.SENT,
            sendAt: now,
            deliveredAt: now,
          },
        }),
      ),
    );

    for (const notification of notifications) {
      const mappedNotification = {
        ...notification,
        title: notification.title || finalTitle,
        content: notification.content || finalContent,
      };
      this.gateway.emitNewNotification(notification.userId, mappedNotification);
      this.gateway.emitUnreadCount(
        notification.userId,
        await this.unreadCount(notification.userId),
      );
    }

    return {
      count: notifications.length,
      notifications,
    };
  }

  private async resolveRecipients(payload: {
    targetType: NotificationTargetTypeValue;
    targetRole?: string;
    recipientIds?: string[];
  }): Promise<NotificationRecipient[]> {
    // D-06: For explicit recipientIds (excluding ALL/ROLE broadcasts), resolve active IDs
    // via NotificationRecipientProjection first before IDENTITY_SERVICE RPC fallback.
    if (
      payload.targetType !== 'ALL' &&
      payload.targetType !== 'ROLE' &&
      Array.isArray(payload.recipientIds) &&
      payload.recipientIds.length > 0 &&
      this.projectionService &&
      (await this.projectionService.isProjectionReady())
    ) {
      const activeIds = await this.projectionService.getActiveRecipientIdsFromProjection(
        payload.recipientIds,
      );
      if (activeIds.length > 0) {
        return activeIds.map((id) => ({ id, email: '', role: '' }));
      }
    }

    return this.secureRpc.send<NotificationRecipient[]>(
      this.identityClient,
      { cmd: IdentityNotificationPatterns.RESOLVE_RECIPIENTS },
      payload,
    );
  }

  private getDefaultTitle(eventType: string) {
    const titles: Record<string, string> = {
      [NotificationEventType.CONTRACT_WAITING_SIGN]: "Hợp đồng cần ký",
      [NotificationEventType.INVOICE_CREATED]: "Hóa đơn mới",
      [NotificationEventType.PAYMENT_SUCCESS]: "Thanh toán thành công",
      [NotificationEventType.REPAIR_REQUEST_CREATED]: "Yêu cầu sửa chữa mới",
      [NotificationEventType.PROVIDER_APPROVED]: "Nhà cung cấp đã được duyệt",
      [NotificationEventType.PROVIDER_REJECTED]: "Hồ sơ nhà cung cấp bị từ chối",
      [NotificationEventType.SYSTEM_EVENT]: "Thông báo từ hệ thống",
    };

    return titles[eventType] || "Thông báo hệ thống";
  }

  private getDefaultContent(
    eventType: string,
    payload?: Record<string, unknown>,
  ) {
    const code = payload?.["code"] || payload?.["contractCode"] || payload?.["invoiceCode"] || payload?.["serviceCode"];
    const suffix = code ? `: ${code}` : "";

    const contents: Record<string, string> = {
      [NotificationEventType.CONTRACT_WAITING_SIGN]:
        `Bạn có hợp đồng đang chờ ký${suffix}.`,
      [NotificationEventType.INVOICE_CREATED]: `Bạn có hóa đơn mới${suffix}.`,
      [NotificationEventType.PAYMENT_SUCCESS]:
        `Giao dịch thanh toán đã thành công${suffix}.`,
      [NotificationEventType.REPAIR_REQUEST_CREATED]:
        `Có yêu cầu sửa chữa mới${suffix}.`,
      [NotificationEventType.PROVIDER_APPROVED]:
        "Hồ sơ nhà cung cấp của bạn đã được duyệt thành công.",
      [NotificationEventType.PROVIDER_REJECTED]:
        "Hồ sơ nhà cung cấp của bạn đã bị từ chối.",
      [NotificationEventType.SYSTEM_EVENT]:
        "Bạn vừa nhận được một thông báo mới từ hệ thống.",
    };

    return contents[eventType] || "Bạn vừa nhận được một thông báo mới từ hệ thống.";
  }

  private toJson(
    value?: Record<string, unknown>,
  ): Prisma.InputJsonValue | undefined {
    return value as Prisma.InputJsonValue | undefined;
  }
}
