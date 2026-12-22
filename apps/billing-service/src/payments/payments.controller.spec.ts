import { BillingEventPatterns } from '@app/common';
import { PaymentsController } from './payments.controller';

describe('PaymentsController durable refund consumer', () => {
  it('marks Inbox processed through the business transaction callback', async () => {
    const tx = { transaction: 'billing-tx' };
    const inbox = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    const payouts = {
      handleViolationRefundApproved: jest.fn(async (_payload, onProcessed) => {
        await onProcessed(tx);
        return { accepted: true };
      }),
    };
    const controller = new PaymentsController({} as any, payouts as any, {} as any, inbox as any);
    const envelope: any = {
      id: 'evt-refund-1',
      eventType: BillingEventPatterns.VIOLATION_REFUND_APPROVED,
      source: 'contract-service',
      orderingKey: 'case-1',
      payload: { violationCaseId: 'case-1' },
    };

    await expect(controller.handleViolationRefundApproved(envelope)).resolves.toEqual({ accepted: true });
    expect(inbox.markProcessed).toHaveBeenCalledWith(
      tx,
      'billing-violation-refund-approved-consumer',
      'evt-refund-1',
    );
    expect(inbox.markFailed).not.toHaveBeenCalled();
  });

  it('extracts payload from CloudEvents v2 data field when payload is absent', async () => {
    const tx = { transaction: 'billing-tx' };
    const inbox = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    const payouts = {
      handleViolationRefundApproved: jest.fn(async (_payload, onProcessed) => {
        await onProcessed(tx);
        return { accepted: true };
      }),
    };
    const controller = new PaymentsController({} as any, payouts as any, {} as any, inbox as any);
    const v2Envelope: any = {
      specversion: '1.0',
      id: 'evt-refund-v2',
      type: BillingEventPatterns.VIOLATION_REFUND_APPROVED,
      source: 'urn:servicehub:contract-service',
      orderingkey: 'ViolationCase:case-v2',
      data: { violationCaseId: 'case-v2', refundAmount: 50000 },
    };

    await expect(controller.handleViolationRefundApproved(v2Envelope)).resolves.toEqual({ accepted: true });
    expect(payouts.handleViolationRefundApproved).toHaveBeenCalledWith(
      { violationCaseId: 'case-v2', refundAmount: 50000 },
      expect.any(Function),
    );
    expect(inbox.markProcessed).toHaveBeenCalledWith(
      tx,
      'billing-violation-refund-approved-consumer',
      'evt-refund-v2',
    );
  });
});
