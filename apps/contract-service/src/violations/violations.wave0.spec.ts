import { ViolationEventPatterns } from '@app/common';
import { ViolationsService } from './violations.service';

describe('Wave 0 Hotfix Gate (W0-04b: ViolationsService Outbox inside local TX)', () => {
  it('calls outboxService.publishLocal with tx (not this.prisma) inside $transaction', async () => {
    const tx: any = {
      violationRule: { findFirst: jest.fn().mockResolvedValue({ id: 'rule-1', name: 'OTHER' }) },
      violationCase: { create: jest.fn().mockResolvedValue({ id: 'case-1', contractId: 'c-1' }) },
      outboxMessage: {},
    };
    const prisma: any = {
      contract: { findFirst: jest.fn().mockResolvedValue({ id: 'c-1', customerId: 'cust-1', status: 'ACTIVE', contractNumber: 'HD-1' }) },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const outboxService: any = { publishLocal: jest.fn().mockResolvedValue({ id: 'out-1' }) };

    const service = new ViolationsService(prisma, {} as any, {} as any, outboxService);
    await service.createReport({
      providerId: 'prov-1',
      contractId: 'c-1',
      reportedBy: 'prov-user-1',
      description: 'Test violation',
    });

    expect(outboxService.publishLocal).toHaveBeenCalledTimes(1);
    expect(outboxService.publishLocal).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventType: ViolationEventPatterns.CASE_CREATED,
        aggregateId: 'case-1',
      }),
    );
  });
});
