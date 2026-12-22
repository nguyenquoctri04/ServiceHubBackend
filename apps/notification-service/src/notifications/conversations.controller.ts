import { Controller } from "@nestjs/common";
import { EventPattern, MessagePattern, Payload } from "@nestjs/microservices";
import {
    InboxService,
    NotificationPatterns,
    ViolationEventPatterns,
    normalizeEventEnvelope,
} from "@app/common";
import { ConversationsService } from "./conversations.service";
import { PrismaService } from "../prisma/prisma.service";

function unpackPayload<T>(raw: any): T {
    return raw && typeof raw === "object" && "meta" in raw && "data" in raw
        ? raw.data as T
        : raw as T;
}

@Controller()
export class ConversationsController {
    constructor(
        private readonly conversationsService: ConversationsService,
        private readonly prisma: PrismaService,
        private readonly inboxService: InboxService,
    ) {}

    @MessagePattern({ cmd: NotificationPatterns.OPEN_DISPUTE_CONVERSATION })
    openDisputeConversation(
        @Payload()
        raw: any,
    ) {
        const payload = unpackPayload<{
            violationCaseId: string;
            createdByUserId: string;
            adminUserId: string;
            reporterUserId: string;
            reportedUserId: string;
            reporterRole: "CUSTOMER" | "PROVIDER";
            reportedRole: "CUSTOMER" | "PROVIDER";
            reporterName: string;
            reportedName: string;
        }>(raw);
        return this.conversationsService.openDisputeConversation(payload);
    }

    @MessagePattern({ cmd: NotificationPatterns.CLOSE_DISPUTE_CONVERSATION })
    closeDisputeConversation(@Payload() payload: { violationCaseId: string }) {
        return this.conversationsService.closeDisputeConversation(
            payload?.violationCaseId,
        );
    }

    @MessagePattern({ cmd: NotificationPatterns.GET_DISPUTE_CONVERSATION })
    getDisputeConversation(
        @Payload() payload: { violationCaseId: string; userId: string },
    ) {
        return this.conversationsService.getDisputeConversation(payload);
    }

    @MessagePattern({ cmd: NotificationPatterns.GET_DISPUTE_MESSAGES_INTERNAL })
    getDisputeMessagesInternal(
        @Payload()
        raw: any,
    ) {
        const payload = unpackPayload<{
            violationCaseId: string;
            beforeTimestamp?: string;
            limit?: number;
        }>(raw);
        return this.conversationsService.getDisputeMessagesInternal(payload);
    }

    @MessagePattern({ cmd: NotificationPatterns.GET_CONVERSATION_MESSAGES })
    getMessages(
        @Payload()
        payload: {
            conversationId: string;
            userId: string;
            cursor?: string;
            limit?: number;
        },
    ) {
        return this.conversationsService.getMessages(payload);
    }

    @MessagePattern({ cmd: NotificationPatterns.GET_CONVERSATIONS })
    getConversations(@Payload() payload: { userId: string; search?: string }) {
        console.log(payload)
        return this.conversationsService.getConversations(payload);
    }

    @MessagePattern({ cmd: NotificationPatterns.GET_UNREAD_CONVERSATION_COUNT })
    getUnreadConversationCount(@Payload() payload: { userId: string }) {
        return this.conversationsService.getUnreadConversationCount(
            payload.userId,
        );
    }

    @MessagePattern({ cmd: NotificationPatterns.DELETE_CONVERSATION })
    deleteConversation(
        @Payload() payload: { conversationId: string; userId: string },
    ) {
        return this.conversationsService.deleteConversation(payload);
    }

    @MessagePattern({ cmd: NotificationPatterns.SEND_CONVERSATION_MESSAGE })
    sendMessage(
        @Payload()
        payload: {
            conversationId: string;
            userId: string;
            body?: string;
            attachments?: { type: "IMAGE" | "VIDEO"; url: string }[];
        },
    ) {
        return this.conversationsService.sendMessage(payload);
    }

    @MessagePattern({ cmd: NotificationPatterns.SEND_DIRECT_MESSAGE })
    sendDirectMessage(
        @Payload()
        payload: {
            customerUserId: string;
            providerUserId: string;
            body?: string;
            attachments?: { type: "IMAGE" | "VIDEO"; url: string }[];
        },
    ) {
        return this.conversationsService.sendDirectMessage(payload);
    }

    @EventPattern(ViolationEventPatterns.CASE_RESOLVED)
    async handleViolationResolved(
        @Payload()
        envelope: {
            id?: string;
            eventType?: string;
            source?: string;
            orderingKey?: string;
            payload?: { violationCaseId?: string };
            aggregateId?: string;
        },
    ) {
        envelope = normalizeEventEnvelope(envelope as any);
        const violationCaseId =
            envelope?.payload?.violationCaseId ?? envelope?.aggregateId;
        if (!envelope?.id || !violationCaseId) return { skipped: true, reason: "INVALID_EVENT" };
        const consumerName = "notification-violation-case-resolved-consumer";
        const claimed = await this.inboxService.claim(this.prisma, {
            consumerName,
            eventId: envelope.id,
            eventType: envelope.eventType || ViolationEventPatterns.CASE_RESOLVED,
            producer: envelope.source,
            orderingKey: envelope.orderingKey,
        });
        if (!claimed) return { deduplicated: true };
        try {
            const result = await this.conversationsService.closeDisputeConversation(
                violationCaseId,
                (tx) => this.inboxService.markProcessed(tx, consumerName, envelope.id),
            );
            return result;
        } catch (error) {
            await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
            throw error;
        }
    }
}
