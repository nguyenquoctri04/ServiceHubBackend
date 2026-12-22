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

  it('closes dispute conversation from CloudEvents v2 data and aggregateid', async () => {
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
    const v2Envelope: any = {
      specversion: '1.0',
      id: 'evt-case-resolved-v2',
      type: ViolationEventPatterns.CASE_RESOLVED,
      source: 'urn:servicehub:contract-service',
      orderingkey: 'ViolationCase:case-v2',
      aggregateid: 'case-v2',
      data: { violationCaseId: 'case-v2', status: 'RESOLVED' },
    };

    await expect(controller.handleViolationResolved(v2Envelope)).resolves.toEqual({ success: true, closed: true });
    expect(conversations.closeDisputeConversation).toHaveBeenCalledWith('case-v2', expect.any(Function));
    expect(inbox.markProcessed).toHaveBeenCalledWith(
      tx,
      'notification-violation-case-resolved-consumer',
      'evt-case-resolved-v2',
    );
  });
});
