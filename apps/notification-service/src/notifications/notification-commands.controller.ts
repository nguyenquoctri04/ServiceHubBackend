import { Controller } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { createHash } from 'node:crypto';
import {
  CommandPatterns,
  InboxService,
  NotificationEventType,
  canonicalJson,
} from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from './notifications.service';
import { ConversationsService } from './conversations.service';
import {
  NOTIFICATION_AGGREGATE_TYPES,
  NOTIFICATION_CONSUMERS,
  NOTIFICATION_LEASED_PAYLOAD_KIND,
  NOTIFICATION_MESSAGE_SOURCES,
  normalizeNotificationInboxUuid,
} from './notification-consumer.constants';

@Controller()
export class NotificationCommandsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly notificationsService: NotificationsService,
    private readonly conversationsService: ConversationsService,
  ) {}

  private isExpired(raw: any): boolean {
    if (!raw?.expiresAt) return false;
    const exp = new Date(raw.expiresAt).getTime();
    return Number.isFinite(exp) && exp <= Date.now();
  }

  @MessagePattern(CommandPatterns.DISPATCH_IN_APP_NOTIFICATION)
  async handleDispatchInAppNotification(@Payload() raw: any) {
    if (this.isExpired(raw)) {
      return { skipped: true, reason: 'COMMAND_EXPIRED' };
    }
    const commandId = raw?.commandId || raw?.id;
    const source = raw?.source || NOTIFICATION_MESSAGE_SOURCES.INTERNAL;
    const payload = raw?.payload || raw?.data || raw || {};
    const recipientId = payload.userId || payload.providerId;
    const payloadHash = createHash('sha256').update(canonicalJson(payload)).digest('hex');

    if (
      typeof (this.prisma as any).$queryRaw === 'function' &&
      typeof (this.inboxService as any).acceptLeased === 'function'
    ) {
      const aggregateId = normalizeNotificationInboxUuid(recipientId || commandId);
      const acceptFn = async (tx: any) =>
        this.inboxService.acceptLeased(tx, {
          consumerName: NOTIFICATION_CONSUMERS.DISPATCH_IN_APP_CMD,
          source,
          messageId: commandId,
          messageKind: 'COMMAND',
          messageType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
          payloadHash,
          aggregateType: NOTIFICATION_AGGREGATE_TYPES.NOTIFICATION,
          aggregateId,
          durableRef: String(recipientId || commandId),
          payload: {
            kind: NOTIFICATION_LEASED_PAYLOAD_KIND.IN_APP_COMMAND,
            recipientId,
            title: payload.title,
            content: payload.content,
            type: payload.type ?? null,
          },
        });
      const res = await (typeof (this.prisma as any).$transaction === 'function'
        ? (this.prisma as any).$transaction(acceptFn)
        : acceptFn(this.prisma));
      return { ok: true, accepted: true, duplicate: res.duplicate };
    }

    const res = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: NOTIFICATION_CONSUMERS.DISPATCH_IN_APP_CMD,
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
      payloadHash,
      aggregateType: NOTIFICATION_AGGREGATE_TYPES.NOTIFICATION,
      aggregateId: recipientId || commandId,
      handler: async () => {
        if (!recipientId) return false;
        await this.notificationsService.createEventNotification({
          recipientIds: [recipientId],
          eventType: NotificationEventType.SYSTEM_EVENT,
          title: payload.title,
          content: payload.content,
          payload: payload.type ? { type: payload.type } : undefined,
        });
        return true;
      },
    });

    return { ok: true, duplicate: res.duplicate };
  }

  @MessagePattern(CommandPatterns.OPEN_DISPUTE_CONVERSATION)
  async handleOpenDisputeConversation(@Payload() raw: any) {
    if (this.isExpired(raw)) {
      return { skipped: true, reason: 'COMMAND_EXPIRED' };
    }
    const commandId = raw?.commandId || raw?.id;
    const source = raw?.source || NOTIFICATION_MESSAGE_SOURCES.CONTRACT;
    const payload = raw?.payload || raw?.data || raw || {};

    const res = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: NOTIFICATION_CONSUMERS.OPEN_DISPUTE_CMD,
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.OPEN_DISPUTE_CONVERSATION,
      payloadHash: createHash('sha256').update(canonicalJson(payload)).digest('hex'),
      aggregateType: NOTIFICATION_AGGREGATE_TYPES.VIOLATION_CASE,
      aggregateId: payload.violationCaseId || commandId,
      handler: async () => {
        await this.conversationsService.openDisputeConversation(payload);
        return true;
      },
    });

    return { ok: true, duplicate: res.duplicate };
  }

  @MessagePattern(CommandPatterns.CLOSE_DISPUTE_CONVERSATION)
  async handleCloseDisputeConversation(@Payload() raw: any) {
    if (this.isExpired(raw)) {
      return { skipped: true, reason: 'COMMAND_EXPIRED' };
    }
    const commandId = raw?.commandId || raw?.id;
    const source = raw?.source || NOTIFICATION_MESSAGE_SOURCES.CONTRACT;
    const payload = raw?.payload || raw?.data || raw || {};

    const res = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: NOTIFICATION_CONSUMERS.CLOSE_DISPUTE_CMD,
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.CLOSE_DISPUTE_CONVERSATION,
      payloadHash: createHash('sha256').update(canonicalJson(payload)).digest('hex'),
      aggregateType: NOTIFICATION_AGGREGATE_TYPES.VIOLATION_CASE,
      aggregateId: payload.violationCaseId || commandId,
      handler: async () => {
        await this.conversationsService.closeDisputeConversation(payload.violationCaseId);
        return true;
      },
    });

    return { ok: true, duplicate: res.duplicate };
  }
}
