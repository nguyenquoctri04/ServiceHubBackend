import { Controller, Logger, ValidationPipe } from '@nestjs/common';
import { MessagePattern, EventPattern, Payload } from "@nestjs/microservices";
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

  @EventPattern(NotificationPatterns.SESSION_DISPLACED)
  emitSessionDisplaced(@Payload() payload: { userId: string; ip?: string }) {
    this.gateway.emitSessionDisplaced(payload.userId, { ip: payload.ip });
  }

  // // â”€â”€ Provider / In-app patterns (HEAD) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  // /**
  //  * Láº¥y danh sÃ¡ch thÃ´ng bÃ¡o IN_APP cá»§a user.
  //  * Caller: API Gateway â†’ GET /api/provider/notifications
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
  //  * ÄÃ¡nh dáº¥u táº¥t cáº£ thÃ´ng bÃ¡o lÃ  Ä‘Ã£ Ä‘á»c.
  //  * Caller: API Gateway â†’ PUT /api/provider/notifications/read-all
  //  */
  // @MessagePattern({ cmd: 'notifications.markAllRead' })
  // async markAllReadProvider(
  //   @Payload() data: { userId: string; providerId?: string },
  // ) {
  //   return this.service.markAllRead(data.userId, data.providerId);
  // }

  // /**
  //  * ÄÃ¡nh dáº¥u má»™t thÃ´ng bÃ¡o cá»¥ thá»ƒ lÃ  Ä‘Ã£ Ä‘á»c.
  //  * Caller: API Gateway â†’ PUT /api/provider/notifications/:id/read
  //  */
  // @MessagePattern({ cmd: 'notifications.markRead' })
  // async markReadProvider(
  //   @Payload() data: { notificationId: string; userId: string },
  // ) {
  //   return this.service.markReadInApp(data.notificationId, data.userId);
  // }

  // â”€â”€ Admin & Event & User Broadcast patterns â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  @MessagePattern({ cmd: NotificationPatterns.ADMIN_CREATE })
  createAdminNotification(@Payload() payload: any) {
    this.logger.log(`[RPC] createAdminNotification payload: ${JSON.stringify(payload)}`);
    return this.service.createAdminNotification(
      payload,
      payload?.currentUser?.id,
    );
  }

  @MessagePattern({ cmd: NotificationPatterns.ADMIN_LIST_BROADCASTS })
  listAdminBroadcasts(@Payload() payload: ListNotificationsDto) {
    return this.service.listAdminBroadcasts(payload);
  }

  @MessagePattern({ cmd: NotificationPatterns.EVENT_CREATE })
  createEventNotification(@Payload() payload: CreateEventNotificationDto) {
    return this.service.createEventNotification(payload);
  }

  /**
   * Táº¡o thÃ´ng bÃ¡o in-app trá»±c tiáº¿p cho 1 user (dÃ¹ng bá»Ÿi identity-service khi khÃ³a/má»Ÿ tÃ i khoáº£n).
   * Payload: { userId, title, content, type }
   */
  @MessagePattern({ cmd: NotificationPatterns.CREATE_IN_APP })
  createInAppNotification(@Payload(new ValidationPipe({ whitelist: false, transform: true })) payload: {
    userId: string;
    title: string;
    content: string;
    type?: string;
  }) {
    this.logger.log(`[RPC] createInAppNotification userId=${payload.userId} type=${payload.type}`);
    return this.service.createEventNotification({
      recipientIds: [payload.userId],
      eventType: `SYSTEM_EVENT` as any,
      title: payload.title,
      content: payload.content,
      payload: { type: payload.type },
    });
  }

  @MessagePattern({ cmd: NotificationPatterns.USER_LIST })
  listForUser(@Payload() payload: ListNotificationsDto) {
    return this.service.listForUser(payload);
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
