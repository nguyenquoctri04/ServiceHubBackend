import { ConversationStatus, ConversationType } from '@prisma/client-notification';
import { ConversationsService } from './conversations.service';

describe('ConversationsService.getDisputeMessagesInternal (Read-Only Admin/Worker RPC)', () => {
  it('allows reading messages by violationCaseId without ConversationMember check and never mutates lastReadAt', async () => {
    const mockPrisma: any = {
      conversation: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'conv-1',
          type: ConversationType.DISPUTE,
          status: ConversationStatus.ACTIVE,
          members: [
            { userId: 'cust-1', role: 'CUSTOMER' },
            { userId: 'prov-1', role: 'PROVIDER' },
            { userId: 'admin-A', role: 'ADMIN' },
          ],
        }),
      },
      chatMessage: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'm-2',
            conversationId: 'conv-1',
            senderId: 'prov-1',
            body: 'Tin nhắn 2',
            isSystem: false,
            createdAt: new Date('2026-12-01T10:05:00Z'),
            attachments: [],
          },
          {
            id: 'm-1',
            conversationId: 'conv-1',
            senderId: 'cust-1',
            body: 'Tin nhắn 1',
            isSystem: false,
            createdAt: new Date('2026-12-01T10:00:00Z'),
            attachments: [],
          },
        ]),
      },
      conversationMember: {
        update: jest.fn(),
        findUnique: jest.fn(),
      },
    };

    const service = new ConversationsService(mockPrisma, {} as any);

    const res = await service.getDisputeMessagesInternal({
      violationCaseId: 'case-1',
      limit: 30,
    });

    expect(res.conversationId).toBe('conv-1');
    expect(res.messages).toHaveLength(2);
    expect(res.messages[0].id).toBe('m-1'); // chronological ascending
    expect(res.messages[1].id).toBe('m-2');
    // Must never check ConversationMember or update lastReadAt
    expect(mockPrisma.conversationMember.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.conversationMember.update).not.toHaveBeenCalled();
  });
});
