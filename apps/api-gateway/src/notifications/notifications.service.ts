import { Inject, Injectable, Logger, HttpException, HttpStatus } from "@nestjs/common";
import { GatewayProxyService } from '../proxy/gateway-proxy.service';
import { ClientProxy } from "@nestjs/microservices";
import { NotificationPatterns } from "@app/common";
import { CreateAdminNotificationDto } from "./dto/create-admin-notification.dto";
import { ListMyNotificationsDto } from "./dto/list-my-notifications.dto";
import { AuditEmitterService } from "../shared/audit-emitter.service";

type CurrentUser = {
  id: string;
  email: string;
  role: string;
};

@Injectable()
export class GatewayNotificationsService {
  private readonly logger = new Logger(GatewayNotificationsService.name);

  constructor(
    @Inject("NOTIFICATION_SERVICE")
    private readonly notificationClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
    private readonly auditEmitter: AuditEmitterService,
  ) {}

  async createAdminNotification(dto: CreateAdminNotificationDto, user: CurrentUser) {
    this.logger.log(`[Gateway] createAdminNotification dto=${JSON.stringify(dto)} user=${JSON.stringify(user)}`);
    const result = await this.send(NotificationPatterns.ADMIN_CREATE, {
      title: dto.title,
      content: dto.content,
      targetType: dto.targetType,
      targetRole: dto.targetRole,
      recipientIds: dto.recipientIds,
      payload: dto.payload,
      currentUser: user });

    // Fire-and-forget audit emit sau khi tạo thông báo thành công
    this.auditEmitter.emit({
      userId: user.id,
      serviceName: "notification-service",
      action: "SEND_NOTIFICATION",
      entityType: "Notification",
      entityId:
        (result as any)?.id ??
        (result as any)?.data?.id ??
        (result as any)?.notification?.id,
      description: `Admin gửi thông báo: ${dto.title}` });

    return result;
  }

  listAdmin(query: ListMyNotificationsDto, user: CurrentUser) {
    return this.send(NotificationPatterns.ADMIN_LIST_BROADCASTS, {
      ...query,
      userId: user.id });
  }

  listMine(query: ListMyNotificationsDto, user: CurrentUser) {
    return this.send(NotificationPatterns.USER_LIST, {
      ...query,
      userId: user.id });
  }

  markRead(notificationId: string, user: CurrentUser, source?: string) {
    return this.send(NotificationPatterns.USER_MARK_READ, {
      notificationId,
      userId: user.id,
      source });
  }

  detailMine(notificationId: string, user: CurrentUser) {
    return this.send(NotificationPatterns.USER_DETAIL, {
      notificationId,
      userId: user.id });
  }

  markAllRead(user: CurrentUser) {
    return this.send(NotificationPatterns.USER_MARK_ALL_READ, {
      userId: user.id });
  }

  unreadCount(user: CurrentUser) {
    return this.send(NotificationPatterns.USER_UNREAD_COUNT, {
      userId: user.id });
  }

  private async send(pattern: string, payload: unknown) {
    try {
      return await this.proxy.send(
        this.notificationClient,
        { cmd: pattern },
        payload,
      );
    } catch (err: any) {
      const statusCode =
        err?.status || err?.statusCode || HttpStatus.INTERNAL_SERVER_ERROR;
      const message =
        err?.message ||
        err?.response?.message ||
        (typeof err === "string" ? err : "Notification service error");

      throw new HttpException(message, statusCode);
    }
  }
}
