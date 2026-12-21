import { Controller } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { createHash } from 'node:crypto';
import { CommandPatterns, canonicalJson, InboxService } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from './notifications.service';
import { ConversationsService } from './conversations.service';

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
    const source = raw?.source || 'servicehub.internal';
    const payload = raw?.payload || raw?.data || raw || {};
    const recipientId = payload.userId || payload.providerId;

    const res = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: 'notification-dispatch-in-app-cmd',
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
      payloadHash: createHash('sha256').update(canonicalJson(payload)).digest('hex'),
      aggregateType: 'Notification',
      aggregateId: recipientId || commandId,
      handler: async () => {
        if (!recipientId) return false;
        await this.notificationsService.createEventNotification({
          recipientIds: [recipientId],
          eventType: 'SYSTEM_EVENT' as any,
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
    const source = raw?.source || 'servicehub.contract';
    const payload = raw?.payload || raw?.data || raw || {};

    const res = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: 'notification-open-dispute-cmd',
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.OPEN_DISPUTE_CONVERSATION,
      payloadHash: createHash('sha256').update(canonicalJson(payload)).digest('hex'),
      aggregateType: 'ViolationCase',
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
    const source = raw?.source || 'servicehub.contract';
    const payload = raw?.payload || raw?.data || raw || {};

    const res = await this.inboxService.executeAtomic({
      prisma: this.prisma,
      consumerName: 'notification-close-dispute-cmd',
      source,
      messageId: commandId,
      messageKind: 'COMMAND',
      messageType: CommandPatterns.CLOSE_DISPUTE_CONVERSATION,
      payloadHash: createHash('sha256').update(canonicalJson(payload)).digest('hex'),
      aggregateType: 'ViolationCase',
      aggregateId: payload.violationCaseId || commandId,
      handler: async () => {
        await this.conversationsService.closeDisputeConversation(payload.violationCaseId);
        return true;
      },
    });

    return { ok: true, duplicate: res.duplicate };
  }
}
