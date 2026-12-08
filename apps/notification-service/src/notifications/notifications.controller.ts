import { Controller, Logger, ValidationPipe } from '@nestjs/common';
import { MessagePattern, EventPattern, Payload } from "@nestjs/microservices";
import { NotificationPatterns } from "@app/common";
import { NotificationsService } from './notifications.service';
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
  ) { }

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
