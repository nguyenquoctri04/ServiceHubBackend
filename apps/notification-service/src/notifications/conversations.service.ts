import { Injectable } from "@nestjs/common";
import { RpcException } from "@nestjs/microservices";
import {
    ChatAttachmentType,
    ConversationMemberRole,
    ConversationStatus,
    ConversationType,
} from "@prisma/client-notification";
import { PrismaService } from "../prisma/prisma.service";
import { NotificationsGateway } from "./notifications.gateway";

@Injectable()
export class ConversationsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly gateway: NotificationsGateway,
    ) {}

    async openDisputeConversation(data: {
        violationCaseId: string;
        createdByUserId: string;
        adminUserId: string;
        reporterUserId: string;
        reportedUserId: string;
        reporterRole: "CUSTOMER" | "PROVIDER";
        reportedRole: "CUSTOMER" | "PROVIDER";
        reporterName: string;
        reportedName: string;
    }) {
        if (
            !data.violationCaseId ||
            !data.createdByUserId ||
            !data.adminUserId ||
            !data.reporterUserId ||
            !data.reportedUserId ||
            data.reporterUserId === data.reportedUserId
        ) {
            throw new RpcException({
                statusCode: 400,
                message: "Thông tin thành viên tranh chấp không hợp lệ.",
            });
        }

        const members = [
            {
                userId: data.reporterUserId,
                role: data.reporterRole === "PROVIDER" ? ConversationMemberRole.PROVIDER : ConversationMemberRole.CUSTOMER,
            },
            {
                userId: data.reportedUserId,
                role: data.reportedRole === "PROVIDER" ? ConversationMemberRole.PROVIDER : ConversationMemberRole.CUSTOMER,
            },
            { userId: data.adminUserId, role: ConversationMemberRole.ADMIN },
        ];

        try {
            const result = await this.prisma.$transaction(
                async (tx) => {
                    let conversation = await tx.conversation.findUnique({
                        where: { violationCaseId: data.violationCaseId },
                        select: {
                            id: true,
                            status: true,
                            violationCaseId: true,
                        },
                    });

                    let systemMessage: any = null;
                    if (!conversation) {
                        conversation = await tx.conversation.create({
                            data: {
                                type: ConversationType.DISPUTE,
                                status: ConversationStatus.ACTIVE,
                                title: `Nhóm của ${data.reporterName}, ${data.reportedName}`,
                                violationCaseId: data.violationCaseId,
                                createdByUserId: data.createdByUserId,
                                members: { create: members },
                            },
                            select: {
                                id: true,
                                status: true,
                                violationCaseId: true,
                            },
                        });
                        const now = new Date();
                        systemMessage = await tx.chatMessage.create({
                            data: {
                                conversationId: conversation.id,
                                senderId: data.adminUserId,
                                body: `${data.reporterName} và ${data.reportedName} đã tham gia vào cuộc trò chuyện`,
                                isSystem: true,
                                createdAt: now,
                            },
                            include: { attachments: true },
                        });
                        await tx.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: now } });
                    } else if (
                        conversation.status !== ConversationStatus.ACTIVE
                    ) {
                        throw new RpcException({
                            statusCode: 409,
                            message: "Cuộc trò chuyện tranh chấp đã đóng.",
                        });
                    } else {
                        await tx.conversationMember.createMany({
                            data: members.map((member) => ({
                                conversationId: conversation!.id,
                                ...member,
                            })),
                            skipDuplicates: true,
                        });
                        const existingMessage = await tx.chatMessage.count({ where: { conversationId: conversation.id } });
                        if (!existingMessage) {
                            systemMessage = await tx.chatMessage.create({
                                data: {
                                    conversationId: conversation.id,
                                    senderId: data.adminUserId,
                                    body: `${data.reporterName} và ${data.reportedName} đã tham gia vào cuộc trò chuyện`,
                                    isSystem: true,
                                },
                                include: { attachments: true },
                            });
                            await tx.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: new Date() } });
                        }
                    }

                    return {
                        conversationId: conversation.id,
                        violationCaseId: conversation.violationCaseId,
                        status: conversation.status,
                        memberIds: members.map((member) => member.userId),
                        systemMessage,
                    };
                },
                { isolationLevel: "Serializable" },
            );
            if (result.systemMessage) {
                for (const userId of result.memberIds) this.gateway.emitChatMessage(userId, result.systemMessage);
            }
            return result;
        } catch (error: any) {
            // Concurrent appeal requests can race on the unique violationCaseId. Read back the
            // conversation created by the winner and make sure both parties are members.
            if (error?.code !== "P2002" && error?.code !== "P2034") throw error;
            const conversation = await this.prisma.conversation.findUnique({
                where: { violationCaseId: data.violationCaseId },
                select: { id: true, status: true, violationCaseId: true },
            });
            if (
                !conversation ||
                conversation.status !== ConversationStatus.ACTIVE
            ) {
                throw new RpcException({
                    statusCode: 409,
                    message:
                        "Cuộc trò chuyện tranh chấp đã đóng hoặc chưa thể mở.",
                });
            }
            await this.prisma.conversationMember.createMany({
                data: members.map((member) => ({ conversationId: conversation.id, ...member })),
                skipDuplicates: true,
            });
            const existingMessage = await this.prisma.chatMessage.count({ where: { conversationId: conversation.id } });
            const systemMessage = existingMessage ? null : await this.prisma.chatMessage.create({
                data: {
                    conversationId: conversation.id,
                    senderId: data.adminUserId,
                    body: `${data.reporterName} và ${data.reportedName} đã tham gia vào cuộc trò chuyện`,
                    isSystem: true,
                },
                include: { attachments: true },
            });
            if (systemMessage) {
                await this.prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: systemMessage.createdAt } });
                for (const userId of members.map((member) => member.userId)) this.gateway.emitChatMessage(userId, systemMessage);
            }
            return {
                conversationId: conversation.id,
                violationCaseId: conversation.violationCaseId,
                status: conversation.status,
                memberIds: members.map((member) => member.userId),
                systemMessage,
            };
        }
    }

    async closeDisputeConversation(
        violationCaseId: string,
        onProcessedInTransaction?: (tx: any) => Promise<void>,
    ) {
        if (!violationCaseId) {
            throw new RpcException({
                statusCode: 400,
                message: "Thiếu mã báo cáo vi phạm.",
            });
        }
        const outcome = await this.prisma.$transaction(async (tx) => {
            const now = new Date();
            const conversation = await tx.conversation.findUnique({
                where: { violationCaseId },
                include: { members: { select: { userId: true } } },
            });
            if (!conversation || conversation.type !== ConversationType.DISPUTE) {
                await onProcessedInTransaction?.(tx);
                return { result: { success: true, closed: false }, notifications: [] as string[], resolvedAt: null as Date | null };
            }
            if (conversation.status === ConversationStatus.ACTIVE) {
                await tx.conversation.update({
                    where: { id: conversation.id },
                    data: {
                        status: ConversationStatus.RESOLVED,
                        resolvedAt: now,
                        updatedAt: now,
                    },
                });
            }
            await onProcessedInTransaction?.(tx);
            return {
                result: { success: true, closed: true, conversationId: conversation.id },
                notifications: conversation.status === ConversationStatus.ACTIVE
                    ? conversation.members.map((member) => member.userId)
                    : [],
                resolvedAt: conversation.status === ConversationStatus.ACTIVE ? now : null,
            };
        });
        for (const userId of outcome.notifications) {
            this.gateway.emitConversationClosed(userId, {
                conversationId: outcome.result.conversationId,
                violationCaseId,
                resolvedAt: outcome.resolvedAt!.toISOString(),
            });
        }
        return outcome.result;
    }

    async getDisputeConversation(data: {
        violationCaseId: string;
        userId: string;
    }) {
        const conversation = await this.prisma.conversation.findFirst({
            where: {
                violationCaseId: data.violationCaseId,
                type: ConversationType.DISPUTE,
                members: { some: { userId: data.userId } },
            },
            select: {
                id: true,
                violationCaseId: true,
                status: true,
                title: true,
                createdAt: true,
                resolvedAt: true,
                members: { select: { userId: true, role: true } },
            },
        });
        if (!conversation)
            throw new RpcException({
                statusCode: 404,
                message: "Không tìm thấy cuộc trò chuyện tranh chấp.",
            });
        return conversation;
    }

    /**
     * Read-only internal RPC for AI Dispute Pre-Adjudication worker in contract-service.
     * Does NOT check ConversationMember (so any Admin / background worker can read)
     * and does NOT mutate ConversationMember.lastReadAt.
     */
    async getDisputeMessagesInternal(data: {
        violationCaseId: string;
        beforeTimestamp?: string;
        limit?: number;
    }) {
        if (!data?.violationCaseId) {
            return { conversationId: null, messages: [] };
        }

        const conversation = await this.prisma.conversation.findUnique({
            where: { violationCaseId: data.violationCaseId },
            select: {
                id: true,
                type: true,
                status: true,
                members: { select: { userId: true, role: true } },
            },
        });

        if (!conversation || conversation.type !== ConversationType.DISPUTE) {
            return { conversationId: null, messages: [] };
        }

        const limit = Math.max(1, Math.min(Number(data.limit ?? 30), 30));
        const beforeDate = data.beforeTimestamp ? new Date(data.beforeTimestamp) : null;
        const validBeforeDate =
            beforeDate && !Number.isNaN(beforeDate.getTime()) ? beforeDate : null;

        const rows = await this.prisma.chatMessage.findMany({
            where: {
                conversationId: conversation.id,
                ...(validBeforeDate ? { createdAt: { lt: validBeforeDate } } : {}),
            },
            include: { attachments: true },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit,
        });

        const memberRoleMap = new Map(
            conversation.members.map((m) => [m.userId, m.role]),
        );

        const messages = rows.reverse().map((msg) => ({
            id: msg.id,
            conversationId: msg.conversationId,
            senderId: msg.senderId,
            senderRole: memberRoleMap.get(msg.senderId) ?? null,
            body: msg.body,
            isSystem: msg.isSystem,
            createdAt: msg.createdAt,
            attachments: (msg.attachments ?? []).map((att) => ({
                id: att.id,
                type: att.type,
                url: att.url,
                createdAt: att.createdAt,
            })),
        }));

        return {
            conversationId: conversation.id,
            status: conversation.status,
            members: conversation.members,
            messages,
        };
    }

    async getMessages(data: {
        conversationId: string;
        userId: string;
        cursor?: string;
        limit?: number;
    }) {
        await this.requireMember(data.conversationId, data.userId);
        const limit = Math.max(1, Math.min(data.limit ?? 50, 100));
        const rows = await this.prisma.chatMessage.findMany({
            where: { conversationId: data.conversationId },
            include: { attachments: true },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit,
            ...(data.cursor ? { skip: 1, cursor: { id: data.cursor } } : {}),
        });
        if (!data.cursor) {
            await this.prisma.conversationMember.update({
                where: {
                    conversationId_userId: {
                        conversationId: data.conversationId,
                        userId: data.userId,
                    },
                },
                data: { lastReadAt: rows[0]?.createdAt ?? new Date() },
            });
        }
        return rows.reverse();
    }

    async getConversations(data: { userId: string; search?: string }) {
        if (!data.userId)
            throw new RpcException({
                statusCode: 400,
                message: "Thiếu mã người dùng.",
            });
        const search = data.search?.trim();
        if (search && search.length > 100) {
            throw new RpcException({
                statusCode: 400,
                message: "Từ khóa tìm kiếm không được vượt quá 100 ký tự.",
            });
        }
        const memberships = await this.prisma.conversationMember.findMany({
            where: {
                userId: data.userId,
                hiddenAt: null,
                ...(search
                    ? {
                          conversation: {
                              OR: [
                                  {
                                      title: {
                                          contains: search,
                                          mode: "insensitive",
                                      },
                                  },
                                  {
                                      messages: {
                                          some: {
                                              body: {
                                                  contains: search,
                                                  mode: "insensitive",
                                              },
                                          },
                                      },
                                  },
                              ],
                          },
                      }
                    : {}),
            },
            include: {
                conversation: {
                    include: {
                        members: { select: { userId: true, role: true } },
                        messages: {
                            take: 1,
                            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                            include: { attachments: true },
                        },
                    },
                },
            },
        });

        if (memberships.length === 0) return [];

        // Count unread messages in one query instead of issuing one count query
        // for every conversation.
        const unreadRows = await this.prisma.$queryRaw<
            Array<{
                conversationId: string;
                unreadCount: number;
            }>
        >`
      SELECT cm.conversation_id::text AS "conversationId",
             COUNT(m.id)::int AS "unreadCount"
      FROM conversation_member cm
      LEFT JOIN chat_message m
        ON m.conversation_id = cm.conversation_id
       AND m.sender_id <> ${data.userId}::uuid
       AND m.created_at > COALESCE(cm.last_read_at, cm.joined_at)
      WHERE cm.user_id = ${data.userId}::uuid
        AND cm.hidden_at IS NULL
      GROUP BY cm.conversation_id
    `;
        const unreadCountByConversation = new Map(
            unreadRows.map((row) => [row.conversationId, row.unreadCount]),
        );

        const conversations = memberships.map((membership) => {
            const conversation = membership.conversation;
            return {
                id: conversation.id,
                conversationId: conversation.id,
                type: conversation.type,
                status: conversation.status,
                title: conversation.title,
                violationCaseId: conversation.violationCaseId,
                createdAt: conversation.createdAt,
                lastMessageAt: conversation.lastMessageAt,
                lastReadAt: membership.lastReadAt,
                unreadCount:
                    unreadCountByConversation.get(conversation.id) ?? 0,
                members: conversation.members,
                lastMessage: conversation.messages[0] ?? null,
            };
        });

        return conversations.sort(
            (a, b) =>
                (b.lastMessageAt ?? b.createdAt).getTime() -
                (a.lastMessageAt ?? a.createdAt).getTime(),
        );
    }

    async getUnreadConversationCount(userId: string) {
        console.log(userId);
        if (!userId)
            throw new RpcException({
                statusCode: 400,
                message: "Thiếu mã người dùng.",
            });
        const rows = await this.prisma.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(DISTINCT cm.conversation_id)::int AS count
      FROM conversation_member cm
      INNER JOIN chat_message m
        ON m.conversation_id = cm.conversation_id
       AND m.sender_id <> ${userId}::uuid
       AND m.created_at > COALESCE(cm.last_read_at, cm.joined_at)
      WHERE cm.user_id = ${userId}::uuid
        AND cm.hidden_at IS NULL
    `;
        return { count: rows[0]?.count ?? 0 };
    }

    async deleteConversation(data: { conversationId: string; userId: string }) {
        await this.requireMember(data.conversationId, data.userId);
        await this.prisma.conversationMember.update({
            where: {
                conversationId_userId: {
                    conversationId: data.conversationId,
                    userId: data.userId,
                },
            },
            data: { hiddenAt: new Date() },
        });
        return { success: true, conversationId: data.conversationId };
    }

    async sendMessage(data: {
        conversationId: string;
        userId: string;
        body?: string;
        attachments?: { type: "IMAGE" | "VIDEO"; url: string }[];
    }) {
        const content = this.prepareMessageContent(data.body, data.attachments);
        const membership = await this.requireMember(
            data.conversationId,
            data.userId,
        );
        if (membership.conversation.status !== ConversationStatus.ACTIVE) {
            throw new RpcException({
                statusCode: 409,
                message:
                    "Cuộc trò chuyện đã đóng, bạn chỉ có thể xem lại tin nhắn.",
            });
        }

        const now = new Date();
        const message = await this.prisma.$transaction(async (tx) => {
            // Conditional write serializes against closure: if the close wins first,
            // no message is inserted into a resolved dispute conversation.
            const active = await tx.conversation.updateMany({
                where: {
                    id: data.conversationId,
                    status: ConversationStatus.ACTIVE,
                },
                data: { lastMessageAt: now, updatedAt: now },
            });
            if (active.count !== 1) {
                throw new RpcException({
                    statusCode: 409,
                    message:
                        "Cuộc trò chuyện đã đóng, bạn chỉ có thể xem lại tin nhắn.",
                });
            }
            const created = await tx.chatMessage.create({
                data: {
                    conversationId: data.conversationId,
                    senderId: data.userId,
                    body: content.body,
                    createdAt: now,
                    ...(content.attachments.length
                        ? { attachments: { create: content.attachments } }
                        : {}),
                },
                include: { attachments: true },
            });
            await tx.conversationMember.updateMany({
                where: { conversationId: data.conversationId },
                data: { hiddenAt: null },
            });
            return created;
        });

        for (const member of membership.conversation.members) {
            this.gateway.emitChatMessage(member.userId, message);
        }
        return message;
    }

    /** Tạo hội thoại trực tiếp cùng tin nhắn đầu tiên; không lưu hội thoại nháp. */
    async sendDirectMessage(data: {
        customerUserId: string;
        providerUserId: string;
        body?: string;
        attachments?: { type: "IMAGE" | "VIDEO"; url: string }[];
    }) {
        const content = this.prepareMessageContent(data.body, data.attachments);
        if (
            !data.customerUserId ||
            !data.providerUserId ||
            data.customerUserId === data.providerUserId
        ) {
            throw new RpcException({
                statusCode: 400,
                message: "Thông tin người tham gia hội thoại không hợp lệ.",
            });
        }
        const now = new Date();
        let result:
            | { conversationId: string; message: any; memberIds: string[] }
            | undefined;
        // Serializable cô lập hai request đầu tiên đến cùng một cặp tài khoản.
        // Nếu PostgreSQL phát hiện tranh chấp, retry sẽ tìm thấy hội thoại vừa tạo.
        for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
                result = await this.prisma.$transaction(
                    async (tx) => {
                        let conversation = await tx.conversation.findFirst({
                            where: {
                                type: ConversationType.DIRECT,
                                customerUserId: data.customerUserId,
                                providerUserId: data.providerUserId,
                            },
                            select: { id: true, status: true },
                        });

                        if (
                            conversation &&
                            conversation.status !== ConversationStatus.ACTIVE
                        ) {
                            throw new RpcException({
                                statusCode: 409,
                                message: "Cuộc trò chuyện đã đóng.",
                            });
                        }

                        if (!conversation) {
                            conversation = await tx.conversation.create({
                                data: {
                                    type: ConversationType.DIRECT,
                                    status: ConversationStatus.ACTIVE,
                                    customerUserId: data.customerUserId,
                                    providerUserId: data.providerUserId,
                                    createdByUserId: data.customerUserId,
                                    lastMessageAt: now,
                                    members: {
                                        create: [
                                            {
                                                userId: data.customerUserId,
                                                role: ConversationMemberRole.CUSTOMER,
                                            },
                                            {
                                                userId: data.providerUserId,
                                                role: ConversationMemberRole.PROVIDER,
                                            },
                                        ],
                                    },
                                },
                                select: { id: true, status: true },
                            });
                        } else {
                            await tx.conversationMember.createMany({
                                data: [
                                    {
                                        conversationId: conversation.id,
                                        userId: data.customerUserId,
                                        role: ConversationMemberRole.CUSTOMER,
                                    },
                                    {
                                        conversationId: conversation.id,
                                        userId: data.providerUserId,
                                        role: ConversationMemberRole.PROVIDER,
                                    },
                                ],
                                skipDuplicates: true,
                            });
                            await tx.conversationMember.updateMany({
                                where: { conversationId: conversation.id },
                                data: { hiddenAt: null },
                            });
                            await tx.conversation.update({
                                where: { id: conversation.id },
                                data: { lastMessageAt: now },
                            });
                        }

                        const message = await tx.chatMessage.create({
                            data: {
                                conversationId: conversation.id,
                                senderId: data.customerUserId,
                                body: content.body,
                                createdAt: now,
                                ...(content.attachments.length
                                    ? {
                                          attachments: {
                                              create: content.attachments,
                                          },
                                      }
                                    : {}),
                            },
                            include: { attachments: true },
                        });
                        return {
                            conversationId: conversation.id,
                            message,
                            memberIds: [
                                data.customerUserId,
                                data.providerUserId,
                            ],
                        };
                    },
                    { isolationLevel: "Serializable" },
                );
                break;
            } catch (error: any) {
                if (error?.code !== "P2034" || attempt === 2) throw error;
            }
        }

        if (!result)
            throw new RpcException({
                statusCode: 409,
                message: "Không thể mở cuộc trò chuyện lúc này.",
            });
        for (const userId of result.memberIds)
            this.gateway.emitChatMessage(userId, result.message);
        return {
            conversationId: result.conversationId,
            message: result.message,
        };
    }

    private prepareMessageContent(
        body?: string,
        attachments?: { type: "IMAGE" | "VIDEO"; url: string }[],
    ) {
        const normalizedBody = body?.trim() || null;
        const files = attachments ?? [];

        if (files.length > 20) {
            throw new RpcException({
                statusCode: 400,
                message: "Mỗi tin nhắn chỉ được đính kèm tối đa 20 tệp.",
            });
        }
        if (!normalizedBody && files.length === 0) {
            throw new RpcException({
                statusCode: 400,
                message: "Tin nhắn cần có nội dung hoặc tệp đính kèm.",
            });
        }
        if (normalizedBody && normalizedBody.length > 5000) {
            throw new RpcException({
                statusCode: 400,
                message: "Nội dung tin nhắn không được vượt quá 5000 ký tự.",
            });
        }

        const validAttachments = files.map((attachment) => {
            let parsedUrl: URL;
            try {
                parsedUrl = new URL(attachment.url);
            } catch {
                throw new RpcException({
                    statusCode: 400,
                    message: "Đường dẫn tệp đính kèm không hợp lệ.",
                });
            }
            if (
                !["IMAGE", "VIDEO"].includes(attachment.type) ||
                parsedUrl.protocol !== "https:" ||
                parsedUrl.hostname !== "res.cloudinary.com"
            ) {
                throw new RpcException({
                    statusCode: 400,
                    message: "Tệp đính kèm không hợp lệ.",
                });
            }
            return {
                type: attachment.type as ChatAttachmentType,
                url: parsedUrl.toString(),
            };
        });

        return { body: normalizedBody, attachments: validAttachments };
    }

    private async requireMember(conversationId: string, userId: string) {
        const member = await this.prisma.conversationMember.findUnique({
            where: { conversationId_userId: { conversationId, userId } },
            include: {
                conversation: {
                    select: {
                        id: true,
                        type: true,
                        status: true,
                        members: { select: { userId: true } },
                    },
                },
            },
        });
        if (!member)
            throw new RpcException({
                statusCode: 403,
                message: "Bạn không thuộc cuộc trò chuyện này.",
            });
        return { ...member, conversation: member.conversation };
    }
}
