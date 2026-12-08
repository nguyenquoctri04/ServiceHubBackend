import { Controller, Logger } from '@nestjs/common';
import { MessagePattern, Payload } from "@nestjs/microservices";
import { NotificationPatterns } from "@app/common";
import { NotificationsService } from './notifications.service';
import { CreateAdminNotificationDto } from "./dto/create-admin-notification.dto";
import { CreateEventNotificationDto } from "./dto/create-event-notification.dto";
import { ListNotificationsDto } from "./dto/list-notifications.dto";
import { MarkNotificationReadDto } from "./dto/mark-read.dto";
import { NotificationsGateway } from "./notifications.gateway";

@Controller()
export class NotificationsController {
  private readonly logger = new Logger(NotificationsController.name);

  constructor(
    private readonly service: NotificationsService,
    private readonly gateway: NotificationsGateway,
  ) {}

  @MessagePattern({ cmd: NotificationPatterns.PAYMENT_COMPLETED })
  emitPaymentCompleted(
    @Payload() payload: { userId: string; invoiceId: string; paymentLinkId: string },
  ) {
    this.gateway.emitPaymentCompleted(payload.userId, {
      invoiceId: payload.invoiceId,
      paymentLinkId: payload.paymentLinkId,
    });
    return { success: true };
  }

  @MessagePattern({ cmd: NotificationPatterns.SESSION_DISPLACED })
  emitSessionDisplaced(@Payload() payload: { userId: string; ip?: string }) {
    this.gateway.emitSessionDisplaced(payload.userId, { ip: payload.ip });
    return { success: true };
  }

  @MessagePattern({ cmd: NotificationPatterns.BANK_ACCOUNT_LOOKUP_RESULT })
  emitBankAccountLookupResult(
    @Payload() payload: {
      userId: string;
      requestId: string;
      bankId: number;
      numberCard: string;
      accountName: string;
    },
  ) {
    this.gateway.emitBankAccountLookupResult(payload.userId, {
      requestId: payload.requestId,
      bankId: payload.bankId,
      numberCard: payload.numberCard,
      accountName: payload.accountName,
    });
    return { success: true };
  }

  // // ── Provider / In-app patterns (HEAD) ───────────────────────────────────

  // /**
  //  * Lấy danh sách thông báo IN_APP của user.
  //  * Caller: API Gateway → GET /api/provider/notifications
  //  */
  // @MessagePattern({ cmd: 'notifications.getUserNotifications' })
  // async getUserNotifications(
  //   @Payload() data: { userId: string; providerId?: string },
  // ) {
  //   return this.service.getUserNotifications(data.userId, data.providerId);
  // }

  // @MessagePattern({ cmd: 'notifications.createInApp' })
  // async createInAppNotification(
  //   @Payload() data: { userId: string; providerId?: string; title: string; content: string },
  // ) {
  //   return this.service.createInAppNotification(data);
  // }

  // /**
  //  * Đánh dấu tất cả thông báo là đã đọc.
  //  * Caller: API Gateway → PUT /api/provider/notifications/read-all
  //  */
  // @MessagePattern({ cmd: 'notifications.markAllRead' })
  // async markAllReadProvider(
  //   @Payload() data: { userId: string; providerId?: string },
  // ) {
  //   return this.service.markAllRead(data.userId, data.providerId);
  // }

  // /**
  //  * Đánh dấu một thông báo cụ thể là đã đọc.
  //  * Caller: API Gateway → PUT /api/provider/notifications/:id/read
  //  */
  // @MessagePattern({ cmd: 'notifications.markRead' })
  // async markReadProvider(
  //   @Payload() data: { notificationId: string; userId: string },
  // ) {
  //   return this.service.markReadInApp(data.notificationId, data.userId);
  // }

  // ── Admin & Event & User Broadcast patterns ─────────────────────────────

  @MessagePattern({ cmd: NotificationPatterns.ADMIN_CREATE })
  createAdminNotification(@Payload() payload: any) {
    this.logger.log(`[RPC] createAdminNotification payload: ${JSON.stringify(payload)}`);
    return this.service.createAdminNotification(
      payload,
      payload?.currentUser?.id,
    );
  }

  @MessagePattern({ cmd: NotificationPatterns.EVENT_CREATE })
  createEventNotification(@Payload() payload: CreateEventNotificationDto) {
    return this.service.createEventNotification(payload);
  }

  /**
   * Tạo thông báo in-app trực tiếp cho 1 user (dùng bởi identity-service khi khóa/mở tài khoản).
   * Payload: { userId, title, content, type }
   */
  @MessagePattern({ cmd: NotificationPatterns.CREATE_IN_APP })
  createInAppNotification(@Payload() payload: {
    userId: string;
    title: string;
    content: string;
    type?: string;
  }) {
    this.logger.log(`[RPC] createInAppNotification userId=${payload.userId} type=${payload.type}`);
    return this.service.createEventNotification({
      recipientIds: [payload.userId],
      eventType: 'SYSTEM_EVENT' as any,
      title: payload.title,
      content: payload.content,
      payload: { type: payload.type },
    });
  }

  @MessagePattern({ cmd: NotificationPatterns.USER_LIST })
  listForUser(@Payload() payload: ListNotificationsDto) {
    return this.service.listForUser(payload);
  }

  @MessagePattern({ cmd: NotificationPatterns.USER_DETAIL })
  getUserNotificationDetail(@Payload() payload: MarkNotificationReadDto) {
    return this.service.getDetailForUser(payload);
  }

  @MessagePattern({ cmd: NotificationPatterns.USER_MARK_READ })
  markRead(@Payload() payload: MarkNotificationReadDto) {
    return this.service.markRead(payload);
  }

  @MessagePattern({ cmd: NotificationPatterns.USER_MARK_ALL_READ })
  markAllRead(@Payload() payload: { userId: string }) {
    return this.service.markAllRead(payload.userId);
  }

  @MessagePattern({ cmd: NotificationPatterns.USER_UNREAD_COUNT })
  unreadCount(@Payload() payload: { userId: string }) {
    return this.service.unreadCount(payload.userId);
  }
}
