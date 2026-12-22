import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationChannel, NotificationStatus } from '@prisma/client-notification';
import { NotificationsGateway } from './notifications.gateway';

export interface ProviderNotificationListItem {
  id: string;
  title: string | null;
  content: string | null;
  status: NotificationStatus;
  channel: NotificationChannel;
  sendAt: Date;
  createdBy: string | null;
  source?: 'NOTIFICATION' | 'ADMIN_BROADCAST';
}

@Injectable()
export class ProviderNotificationsService {
  private readonly logger = new Logger(ProviderNotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: NotificationsGateway,
  ) {}

  /**
   * Lấy danh sách thông báo IN_APP của provider/user.
   * Người nhận luôn là userId (với provider thì userId có thể là providerId).
   */
  async getUserNotifications(userIdInput: string | string[]): Promise<ProviderNotificationListItem[]> {
    const userIds = Array.isArray(userIdInput) ? userIdInput.filter(Boolean) : [userIdInput].filter(Boolean);
    const [notifications, broadcastRecipients] = await Promise.all([
      this.prisma.notification.findMany({
        where: {
          userId: userIds.length === 1 ? userIds[0] : { in: userIds },
          channel: NotificationChannel.IN_APP,
        },
        select: {
          id: true,
          title: true,
          content: true,
          status: true,
          channel: true,
          sendAt: true,
          createdBy: true,
        },
        orderBy: { sendAt: 'desc' },
        take: 50,
      }),
      userIds[0]
        ? this.prisma.adminBroadcastRecipient.findMany({
            where: {
              userId: userIds[0],
              broadcast: { channel: NotificationChannel.IN_APP },
            },
            include: { broadcast: true },
            orderBy: { createdAt: 'desc' },
            take: 50,
          })
        : Promise.resolve([]),
    ]);

    const combined: ProviderNotificationListItem[] = [
      ...notifications.map((item) => ({ ...item, source: 'NOTIFICATION' as const })),
      ...broadcastRecipients.map((recipient) => ({
        id: recipient.id,
        title: recipient.broadcast.title,
        content: recipient.broadcast.content,
        status: recipient.status,
        channel: recipient.broadcast.channel,
        sendAt: recipient.broadcast.sendAt,
        createdBy: recipient.broadcast.createdBy,
        source: 'ADMIN_BROADCAST' as const,
      })),
    ];

    return combined
      .sort((a, b) => b.sendAt.getTime() - a.sendAt.getTime() || b.id.localeCompare(a.id))
      .slice(0, 50);
  }

  /**
   * Đếm nhanh số thông báo IN_APP chưa đọc của user/provider để hiển thị badge chuông.
   */
  async getUnreadCount(userIdInput: string | string[]): Promise<{ unreadCount: number }> {
    const userIds = Array.isArray(userIdInput) ? userIdInput.filter(Boolean) : [userIdInput].filter(Boolean);
    if (userIds.length === 0) {
      return { unreadCount: 0 };
    }
    return { unreadCount: await this.countUnread(userIds) };
  }

  async createInAppNotification(data: {
    userId: string;
    title: string;
    content: string;
    type?: string;
    createdBy?: string | null;
  }) {
    if (!data?.userId) {
      this.logger.warn('Skipping createInAppNotification: userId is missing or empty');
      return null;
    }

    const notification = await this.prisma.notification.create({
      data: {
        userId: data.userId,
        createdBy: data.createdBy ?? null,
        eventType: data.type ?? null,
        title: data.title || 'Thông báo mới',
        content: data.content || '',
        channel: NotificationChannel.IN_APP,
        status: NotificationStatus.SENT,
        sendAt: new Date(),
      },
    });

    try {
      this.gateway.emitNewNotification(data.userId, notification);
      const unreadCount = await this.prisma.notification.count({
        where: { userId: data.userId, status: { not: NotificationStatus.READ } },
      });
      this.gateway.emitUnreadCount(data.userId, unreadCount);
    } catch (err: any) {
      this.logger.warn(`Failed to emit socket notification to user ${data.userId}: ${err?.message || err}`);
    }

    return notification;
  }

  /**
   * Đánh dấu một thông báo cụ thể là đã đọc (theo context provider / user id).
   */
  async markReadInApp(notificationId: string, userIdInput: string | string[]): Promise<{ success: boolean }> {
    const userIds = Array.isArray(userIdInput) ? userIdInput.filter(Boolean) : [userIdInput].filter(Boolean);
    const notification = await this.prisma.notification.findFirst({
      where: {
        id: notificationId,
        userId: userIds.length === 1 ? userIds[0] : { in: userIds },
      },
    });

    if (!notification) {
      const broadcastRecipient = await this.prisma.adminBroadcastRecipient.findFirst({
        where: {
          id: notificationId,
          userId: userIds[0],
          broadcast: { channel: NotificationChannel.IN_APP },
        },
      });
      if (!broadcastRecipient) return { success: false };

      await this.prisma.adminBroadcastRecipient.update({
        where: { id: broadcastRecipient.id },
        data: { status: NotificationStatus.READ, readAt: new Date() },
      });
      await this.emitUpdatedReadState(broadcastRecipient.userId, notificationId);
      return { success: true };
    }

    await this.prisma.notification.update({
      where: { id: notificationId },
      data: { status: NotificationStatus.READ, readAt: new Date() },
    });

    try {
      this.gateway.emitRead(notification.userId, notificationId);
      const unread = await this.countUnread([notification.userId]);
      this.gateway.emitUnreadCount(notification.userId, unread);
    } catch (err: any) {
      this.logger.warn(`Failed to emit read socket event: ${err?.message || err}`);
    }

    return { success: true };
  }

  /**
   * Đánh dấu tất cả thông báo là đã đọc.
   */
  async markAllRead(userIdInput: string | string[]) {
    const userIds = Array.isArray(userIdInput) ? userIdInput.filter(Boolean) : [userIdInput].filter(Boolean);
    const now = new Date();
    const where = {
      userId: userIds.length === 1 ? userIds[0] : { in: userIds },
      status: { not: NotificationStatus.READ },
    };

    const result = await this.prisma.notification.updateMany({
      where: { ...where, channel: NotificationChannel.IN_APP },
      data: {
        status: NotificationStatus.READ,
        readAt: now,
      },
    });

    const broadcastResult = userIds[0]
      ? await this.prisma.adminBroadcastRecipient.updateMany({
          where: {
            userId: userIds[0],
            status: { not: NotificationStatus.READ },
            broadcast: { channel: NotificationChannel.IN_APP },
          },
          data: { status: NotificationStatus.READ, readAt: now },
        })
      : { count: 0 };

    for (const uid of userIds) {
      try {
        const remainingUnread = await this.countUnread([uid]);
        this.gateway.emitUnreadCount(uid, remainingUnread);
      } catch (err: any) {
        this.logger.warn(`Failed to emit unread count: ${err?.message || err}`);
      }
    }

    return {
      count: result.count + broadcastResult.count,
      updated: result.count + broadcastResult.count,
    };
  }

  private async countUnread(userIds: string[]): Promise<number> {
    const ids = userIds.filter(Boolean);
    if (ids.length === 0) return 0;

    const [notificationCount, broadcastCount] = await Promise.all([
      this.prisma.notification.count({
        where: {
          userId: ids.length === 1 ? ids[0] : { in: ids },
          channel: NotificationChannel.IN_APP,
          status: { not: NotificationStatus.READ },
        },
      }),
      this.prisma.adminBroadcastRecipient.count({
        where: {
          userId: ids[0],
          status: { not: NotificationStatus.READ },
          broadcast: { channel: NotificationChannel.IN_APP },
        },
      }),
    ]);
    return notificationCount + broadcastCount;
  }

  private async emitUpdatedReadState(userId: string, notificationId: string): Promise<void> {
    try {
      this.gateway.emitRead(userId, notificationId);
      this.gateway.emitUnreadCount(userId, await this.countUnread([userId]));
    } catch (err: any) {
      this.logger.warn(`Failed to emit read socket event: ${err?.message || err}`);
    }
  }

  async emitContractStatusChanged(data: {
    contractId: string;
    status: string;
    recipientUserIds: string[];
    occurredAt?: string;
    eventId?: string;
  }) {
    const payload = {
      eventId: data.eventId || (await import('crypto')).randomUUID(),
      contractId: data.contractId,
      status: data.status,
      occurredAt: data.occurredAt || new Date().toISOString(),
    };

    for (const userId of data.recipientUserIds) {
      if (userId) {
        try {
          this.gateway.emitContractStatusChanged(userId, payload);
          this.logger.log(`Emitted contract.signature-status.changed.v1 to user=${userId} contract=${data.contractId} status=${data.status}`);
        } catch (err: any) {
          this.logger.warn(`Failed to emit contract socket to user ${userId}: ${err?.message || err}`);
        }
      }
    }
    return { success: true };
  }

  async emitDisputeDossierReady(data: {
    caseId: string;
    status: string;
    recipientUserIds: string[];
    updatedAt?: string;
    eventId?: string;
  }) {
    const payload = {
      eventId: data.eventId || (await import('crypto')).randomUUID(),
      caseId: data.caseId,
      status: data.status,
      updatedAt: data.updatedAt || new Date().toISOString(),
    };

    const uniqueUserIds = Array.from(new Set((data.recipientUserIds || []).filter(Boolean)));
    for (const userId of uniqueUserIds) {
      try {
        this.gateway.emitDisputeDossierReady(userId, payload);
      } catch (err: any) {
        this.logger.warn(
          `Failed to emit DISPUTE_DOSSIER_READY socket to user ${userId}: ${err?.message || err}`,
        );
      }
    }
    return { success: true, eventId: payload.eventId };
  }
}
