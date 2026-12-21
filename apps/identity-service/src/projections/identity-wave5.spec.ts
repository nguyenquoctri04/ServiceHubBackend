import { InboxService } from '@app/common';
import { IdentityComplianceService } from '../providers/identity-compliance.consumer';
import { ProvidersService } from '../providers/providers.service';

describe('CQRS Wave 5 — Identity Payout Destination & ExecutePiiErasure', () => {
  it('getPayoutDestination exposes only immutable versioned ref (zero raw card/bin)', async () => {
    const prisma: any = {
      provider: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'prov-1',
          status: 'ACTIVE',
          payoutDestinationRef: 'dest:v3:hash999',
          payoutProfileVersion: 3,
          numberCard: '999988887777',
          bin: '970436',
        }),
      },
    };
    const svc = new ProvidersService(prisma, {} as any, { get: jest.fn() } as any);
    const dest = await svc.getPayoutDestination('prov-1');

    expect(dest).toEqual({
      providerId: 'prov-1',
      status: 'ACTIVE',
      payoutDestinationRef: 'dest:v3:hash999',
      payoutProfileVersion: 3,
    });
    expect((dest as any).numberCard).toBeUndefined();
    expect((dest as any).bin).toBeUndefined();
  });

  it('ExecutePiiErasure rejects when LegalHold/revoked checkPiiSafety returns blocked, and purges when AUTHORIZED', async () => {
    const prisma: any = {
      $transaction: jest.fn((fn: any) => fn(prisma)),
      identityVerification: {
        findMany: jest.fn().mockResolvedValue([{ id: 'ver-1' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      identityDocument: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      identity: {
        update: jest.fn().mockResolvedValue({ id: 'cust-1', revision: 4, piiErasedAt: new Date() }),
      },
    };
    const inboxService: any = new InboxService();
    inboxService.claim = jest.fn().mockResolvedValue(true);
    inboxService.markProcessed = jest.fn().mockResolvedValue(undefined);
    inboxService.markFailed = jest.fn().mockResolvedValue(undefined);

    const secureRpc: any = {
      send: jest
        .fn()
        .mockResolvedValueOnce({ safeToPurge: false, reason: 'PURGE_AUTHORIZATION_REVOKED' })
        .mockResolvedValueOnce({ safeToPurge: true, customerId: 'cust-1' }),
    };

    const svc = new IdentityComplianceService(prisma, inboxService, {} as any, secureRpc);

    const blocked = await svc.handleExecutePiiErasureCommand({
      commandId: 'cmd-pii-1',
      payload: { contractId: 'ctr-1', identityId: 'cust-1', authorizationVersion: 1 },
    });
    expect(blocked.blocked).toBe(true);
    expect(prisma.identityDocument.updateMany).not.toHaveBeenCalled();

    const purged = await svc.handleExecutePiiErasureCommand({
      commandId: 'cmd-pii-2',
      payload: { contractId: 'ctr-1', identityId: 'cust-1', authorizationVersion: 2 },
    });
    expect(purged.purged).toBe(true);
    expect(prisma.identityDocument.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.identity.update).toHaveBeenCalledTimes(1);
  });
});
