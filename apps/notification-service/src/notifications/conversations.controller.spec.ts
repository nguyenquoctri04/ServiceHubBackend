import { ViolationEventPatterns } from '@app/common';
import { ConversationsController } from './conversations.controller';

describe('ConversationsController durable violation consumer', () => {
  it('marks Inbox processed in the same transaction used to close the conversation', async () => {
    const tx = { transaction: 'notification-tx' };
    const inbox = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    const conversations = {
      closeDisputeConversation: jest.fn(async (_caseId, onProcessed) => {
        await onProcessed(tx);
        return { success: true, closed: true };
      }),
    };
    const controller = new ConversationsController(conversations as any, {} as any, inbox as any);
    const envelope: any = {
      id: 'evt-case-resolved-1',
      eventType: ViolationEventPatterns.CASE_RESOLVED,
      source: 'contract-service',
      orderingKey: 'case-1',
      payload: { violationCaseId: 'case-1' },
    };

    await expect(controller.handleViolationResolved(envelope)).resolves.toEqual({ success: true, closed: true });
    expect(inbox.markProcessed).toHaveBeenCalledWith(
      tx,
      'notification-violation-case-resolved-consumer',
      'evt-case-resolved-1',
    );
    expect(inbox.markFailed).not.toHaveBeenCalled();
  });
});
