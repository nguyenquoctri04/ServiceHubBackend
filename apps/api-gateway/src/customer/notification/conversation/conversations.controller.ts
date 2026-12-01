import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from "@nestjs/common";
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from "@app/common";
import { CONVERSATION_PREFIX } from "@app/common/constants/customer.endpoint";
import { SendDirectMessageDto } from "./dto/send-direct-message.dto";
import { SendConversationMessageDto } from "./dto/send-conversation-message.dto";
import { ConversationsService } from "./conversations.service";

@Controller(CONVERSATION_PREFIX)
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("CUSTOMER", "PROVIDER", "ADMIN")
export class ConversationsController {
    constructor(private readonly conversationsService: ConversationsService) {}

    @Get()
    getConversations(
        @CurrentUser("id") userId: string,
        @Query("q") search?: string,
    ) {
        return this.conversationsService.getConversations(userId, search);
    }

    @Get("unread-count")
    getUnreadConversationCount(@CurrentUser("id") userId: string) {
        return this.conversationsService.getUnreadConversationCount(userId);
    }

    @Post("direct")
    @Roles("CUSTOMER")
    sendDirectMessage(
        @CurrentUser("id") userId: string,
        @Body() dto: SendDirectMessageDto,
    ) {
        return this.conversationsService.sendDirectMessage(userId, dto);
    }

    @Get("disputes/:violationCaseId")
    getDisputeConversation(
        @CurrentUser("id") userId: string,
        @Param("violationCaseId") violationCaseId: string,
    ) {
        return this.conversationsService.getDisputeConversation(userId, violationCaseId);
    }

    @Get(":conversationId/messages")
    getConversationMessages(
        @CurrentUser("id") userId: string,
        @Param("conversationId") conversationId: string,
    ) {
        return this.conversationsService.getConversationMessages(userId, conversationId);
    }

    @Delete(":conversationId")
    deleteConversation(
        @CurrentUser("id") userId: string,
        @Param("conversationId") conversationId: string,
    ) {
        return this.conversationsService.deleteConversation(userId, conversationId);
    }

    @Post(":conversationId/messages")
    sendConversationMessage(
        @CurrentUser("id") userId: string,
        @Param("conversationId") conversationId: string,
        @Body() dto: SendConversationMessageDto,
    ) {
        return this.conversationsService.sendConversationMessage(
            userId,
            conversationId,
            dto,
        );
    }
}
