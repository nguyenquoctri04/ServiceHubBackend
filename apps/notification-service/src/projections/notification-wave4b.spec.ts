import {
  canonicalProjectionHash,
  IdentityNotificationPatterns,
  IdentitySyncEventPatterns,
  InboxService,
  ProjectionCheckpointService,
} from '@app/common';
import { NotificationProjectionService, NOTIFICATION_PROJECTION_NAME } from './notification-projection.service';
import { NotificationsService } from '../notifications/notifications.service';

function makeInMemoryNotificationPrisma() {
  const inbox = new Map<string, any>();
  const checkpoints = new Map<string, any>();
  const recipients = new Map<string, any>();

  const tx: any = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join(' ');
      if (sql.includes('INSERT INTO inbox_message')) {
        const [consumerName, source, messageId, , , , , , , payloadHash] = values;
        const k = `${consumerName}:${source}:${messageId}`;
        if (inbox.has(k)) return [];
        inbox.set(k, { payload_hash: payloadHash });
        return [{ message_id: messageId }];
      }
      if (sql.includes('SELECT payload_hash')) {
        const [consumerName, source, messageId] = values;
        const rec = inbox.get(`${consumerName}:${source}:${messageId}`);
        return rec ? [{ payload_hash: rec.payload_hash }] : [];
      }
      return [];
    }),
    notificationRecipientProjection: {
      findUnique: jest.fn(async ({ where }: any) => recipients.get(where.identityId) ?? null),
      findMany: jest.fn(async ({ where }: any) => {
        const all = Array.from(recipients.values());
        if (where?.identityId?.in) {
          return all.filter((r) => where.identityId.in.includes(r.identityId));
        }
        return all;
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const next = recipients.get(where.identityId)
          ? { ...recipients.get(where.identityId), ...update }
          : { ...create };
        recipients.set(where.identityId, next);
        return next;
      }),
      deleteMany: jest.fn(async () => {
        recipients.clear();
        return { count: 0 };
      }),
      create: jest.fn(async ({ data }: any) => {
        recipients.set(data.identityId, data);
        return data;
      }),
    },
    projectionSyncCheckpoint: {
      findUnique: jest.fn(async ({ where }: any) => checkpoints.get(where.projectionName) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const cur = checkpoints.get(where.projectionName);
        const next = cur ? { ...cur, ...update } : { ...create, updatedAt: new Date() };
        checkpoints.set(where.projectionName, next);
        return next;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const cur = checkpoints.get(where.projectionName) || {};
        const next = {
          ...cur,
          ...data,
          projectionSchemaVersion:
            typeof data.projectionSchemaVersion === 'object' && data.projectionSchemaVersion?.increment
              ? (cur.projectionSchemaVersion ?? 1) + data.projectionSchemaVersion.increment
              : data.projectionSchemaVersion ?? cur.projectionSchemaVersion ?? 1,
          updatedAt: new Date(),
        };
        checkpoints.set(where.projectionName, next);
        return next;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const cur = checkpoints.get(where.projectionName);
        if (cur) checkpoints.set(where.projectionName, { ...cur, ...data, updatedAt: new Date() });
        return { count: cur ? 1 : 0 };
      }),
    },
    $transaction: jest.fn(async (cb: any) => cb(tx)),
  };

  return { prisma: tx, stores: { checkpoints, recipients } };
}

describe('NotificationService Wave 4B Scenarios (D-06 Privacy & Projection Read)', () => {
  const IDENTITY_ID = '11111111-1111-4111-8111-111111111111';
  const PROVIDER_ID = '22222222-2222-4222-8222-222222222222';

  it('Scenario S11: D-06 stores compact NotificationRecipientProjection without contactEmail/roleCode, enforces PII tombstone, reconciles & rebuilds', async () => {
    const { prisma, stores } = makeInMemoryNotificationPrisma();
    const service = new NotificationProjectionService(
      prisma,
      new InboxService(),
      new ProjectionCheckpointService(),
    );

    await service.handleUserDisplaySynced({
      specversion: '1.0',
      id: 'evt-notif-user-2',
      source: 'urn:servicehub:identity-service',
      type: IdentitySyncEventPatterns.USER_DISPLAY_SYNCED,
      aggregatetype: 'Identity',
      aggregateid: IDENTITY_ID,
      aggregaterevision: 2,
      data: {
        identityId: IDENTITY_ID,
        providerId: PROVIDER_ID,
        fullName: 'Lê Thị C',
        status: 'ACTIVE',
        contactEmail: 'secret@mail.com',
        roleCode: 'ADMIN',
      },
    });

    const saved = stores.recipients.get(IDENTITY_ID);
    expect(saved).toMatchObject({ identityId: IDENTITY_ID, providerId: PROVIDER_ID, fullName: 'Lê Thị C', status: 'ACTIVE' });
    expect(saved).not.toHaveProperty('contactEmail');
    expect(saved).not.toHaveProperty('roleCode');

    // PII erasure tombstone locks fullName
    await service.handlePiiErased({
      specversion: '1.0',
      id: 'evt-notif-erase-3',
      source: 'urn:servicehub:identity-service',
      type: IdentitySyncEventPatterns.PII_ERASED,
      aggregatetype: 'Identity',
      aggregateid: IDENTITY_ID,
      aggregaterevision: 3,
      data: { identityId: IDENTITY_ID },
    });
    expect(stores.recipients.get(IDENTITY_ID).fullName).toBe('Deleted User');

    await service.backfillRecipientSnapshots(async (cursor) =>
      cursor
        ? []
        : [{ id: IDENTITY_ID, providerId: PROVIDER_ID, fullName: 'Resurrected', piiErasedAt: new Date(), revision: 4 }],
    );
    expect(stores.recipients.get(IDENTITY_ID).fullName).toBe('Deleted User');

    const diff = await service.reconcileRecipientProjection([
      {
        id: IDENTITY_ID,
        sourceRevision: 4n,
        canonicalDataHash: canonicalProjectionHash({
          providerId: PROVIDER_ID,
          fullName: 'Deleted User',
          status: 'INACTIVE',
        }),
        isDeleted: true,
      },
    ]);
    expect(diff.driftCount).toBe(0);

    const rebuilt = await service.rebuildRecipientProjection(async (cursor) =>
      cursor ? [] : [{ id: IDENTITY_ID, providerId: PROVIDER_ID, fullName: 'User Rebuild', revision: 5 }],
    );
    expect(rebuilt.rowsRebuilt).toBe(1);
    expect(stores.checkpoints.get(NOTIFICATION_PROJECTION_NAME).status).toBe('COMPLETED');
  });

  it('Scenario S12: NotificationsService resolves sender names locally from projection when COMPLETED while preserving Bounded RPC for RESOLVE_RECIPIENTS', async () => {
    const { prisma, stores } = makeInMemoryNotificationPrisma();
    const projService = new NotificationProjectionService(
      prisma,
      new InboxService(),
      new ProjectionCheckpointService(),
    );
    const secureRpc = { send: jest.fn().mockResolvedValue([]) };

    stores.recipients.set(IDENTITY_ID, {
      identityId: IDENTITY_ID,
      providerId: null,
      fullName: 'Phạm Minh D',
      status: 'ACTIVE',
    });
    stores.checkpoints.set(NOTIFICATION_PROJECTION_NAME, {
      projectionName: NOTIFICATION_PROJECTION_NAME,
      status: 'COMPLETED',
      lastDriftCount: 0,
      snapshotCompletedAt: new Date(),
    });

    const notifService = new NotificationsService(
      prisma,
      {} as any,
      secureRpc as any,
      {} as any,
      projService,
    );

    const senderNames = await (notifService as any).getSenderNameMap([
      { actorId: IDENTITY_ID, createdBy: null },
    ]);
    expect(senderNames.get(IDENTITY_ID)).toBe('Phạm Minh D');
    expect(secureRpc.send).not.toHaveBeenCalled();

    // D-06: resolveRecipients remains Bounded RPC
    await (notifService as any).resolveRecipients({ targetType: 'ROLE', targetRole: 'CUSTOMER' });
    expect(secureRpc.send).toHaveBeenCalledWith(
      expect.anything(),
      { cmd: IdentityNotificationPatterns.RESOLVE_RECIPIENTS },
      { targetType: 'ROLE', targetRole: 'CUSTOMER' },
    );
  });
});
