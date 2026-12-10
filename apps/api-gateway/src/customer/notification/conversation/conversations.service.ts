import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { NotificationPatterns, SecureRpcService } from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { SendDirectMessageDto } from "./dto/send-direct-message.dto";
import { SendConversationMessageDto } from "./dto/send-conversation-message.dto";

@Injectable()
export class ConversationsService {
    constructor(
        @Inject("NOTIFICATION_SERVICE")
        private readonly notificationClient: ClientProxy,
        @Inject("IDENTITY_SERVICE")
        private readonly identityClient: ClientProxy,
        private readonly secureRpc: SecureRpcService,
    ) {}

    async getDisputeConversation(userId: string, violationCaseId: string) {
        const conversation = await this.secureRpc.send<any>(
            this.notificationClient,
            { cmd: NotificationPatterns.GET_DISPUTE_CONVERSATION },
            { userId, violationCaseId },
        );
        return this.addDisplayNames([conversation], userId).then(
            (conversations) => conversations[0],
        );
    }

    async getConversations(userId: string, search?: string) {
        const conversations = await this.secureRpc.send<any[]>(
            this.notificationClient,
            { cmd: NotificationPatterns.GET_CONVERSATIONS },
            { userId, search },
        );
        return this.addDisplayNames(conversations ?? [], userId);
    }

    private async addDisplayNames(conversations: any[], currentUserId: string) {
        if (!conversations.length) return conversations;

        const allMembers = conversations.flatMap(
            (conversation) => conversation.members ?? [],
        );
        const identityIds = [
            ...new Set(
                allMembers
                    .filter(
                        (member: { role: string }) =>
                            member.role !== "ADMIN",
                    )
                    .map((member: { userId: string }) => member.userId),
            ),
        ];
        const providerIdentityIds = [
            ...new Set(
                allMembers
                    .filter(
                        (member: { role: string }) =>
                            member.role === "PROVIDER",
                    )
                    .map((member: { userId: string }) => member.userId),
            ),
        ];
        const names = await this.secureRpc.send<Record<string, string>>(
            this.identityClient,
            { cmd: CustomerPatterns.GET_CONVERSATION_MEMBER_NAMES },
            { identityIds, providerIdentityIds },
        );

        return conversations.map((conversation) => {
            const members = (conversation.members ?? []).map(
                (member: { userId: string; role: string }) => ({
                    ...member,
                    displayName:
                        member.role === "ADMIN"
                            ? "Quản trị viên"
                            : names?.[member.userId] || "Người dùng",
                }),
            );
            const others = members.filter(
                (member: { userId: string }) =>
                    member.userId !== currentUserId,
            );
            const title =
                conversation.type === "DISPUTE"
                    ? `Nhóm của ${members
                          .map(
                              (member: { displayName: string }) =>
                                  member.displayName,
                          )
                          .join(", ")}`
                    : others[0]?.displayName || conversation.title;

            return { ...conversation, title, members };
        });
    }

    getUnreadConversationCount(userId: string) {
        return this.secureRpc.send(
            this.notificationClient,
            { cmd: NotificationPatterns.GET_UNREAD_CONVERSATION_COUNT },
            { userId },
        );
    }

    deleteConversation(userId: string, conversationId: string) {
        return this.secureRpc.send(
            this.notificationClient,
            { cmd: NotificationPatterns.DELETE_CONVERSATION },
            { userId, conversationId },
        );
    }

    getConversationMessages(userId: string, conversationId: string) {
        return this.secureRpc.send(
            this.notificationClient,
            { cmd: NotificationPatterns.GET_CONVERSATION_MESSAGES },
            { userId, conversationId, limit: 50 },
        );
    }

    sendConversationMessage(
        userId: string,
        conversationId: string,
        dto: SendConversationMessageDto,
    ) {
        return this.secureRpc.send(
            this.notificationClient,
            { cmd: NotificationPatterns.SEND_CONVERSATION_MESSAGE },
            {
                userId,
                conversationId,
                body: dto.body,
                attachments: dto.attachments,
            },
        );
    }

    async sendDirectMessage(customerUserId: string, dto: SendDirectMessageDto) {
        const providerIdentity = await this.secureRpc.send<{
            identityId: string;
        }>(
            this.identityClient,
            { cmd: CustomerPatterns.GET_PROVIDER_IDENTITY_ID_FOR_CHAT },
            { providerId: dto.providerId },
        );
        if (!providerIdentity?.identityId) {
            throw new NotFoundException(
                "Không tìm thấy nhà cung cấp đang hoạt động.",
            );
        }
        return this.secureRpc.send(
            this.notificationClient,
            { cmd: NotificationPatterns.SEND_DIRECT_MESSAGE },
            {
                customerUserId,
                providerUserId: providerIdentity.identityId,
                body: dto.body,
                attachments: dto.attachments,
            },
        );
    }
}
