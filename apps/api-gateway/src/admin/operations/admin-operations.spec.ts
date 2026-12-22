import { BadRequestException } from '@nestjs/common';
import { ROLES_KEY } from '@app/common';
import { AdminOperationsController } from './admin-operations.controller';
import { AdminOperationsService } from './admin-operations.service';

describe('Wave 6 — AdminOperationsController & Controlled DLQ Replay RBAC/Audit', () => {
  it('enforces ADMIN role metadata on AdminOperationsController', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, AdminOperationsController);
    expect(roles).toEqual(['ADMIN']);
  });

  it('inspectDlq delegates with dryRun=true and emits Audit Log', async () => {
    const dlqReplayService: any = {
      replay: jest.fn().mockResolvedValue({
        dryRun: true,
        sourceQueue: 'servicehub_dlq',
        inspectedCount: 2,
        matchedCount: 2,
        eligibleCount: 1,
        replayedCount: 0,
        skippedCount: 1,
        items: [],
      }),
    };
    const auditEmitter: any = { emit: jest.fn() };
    const svc = new AdminOperationsService(dlqReplayService, auditEmitter);
    const ctrl = new AdminOperationsController(svc);

    const res = await ctrl.inspectDlq({ id: 'admin-1' }, { limit: 50 });
    expect(res.dryRun).toBe(true);
    expect(dlqReplayService.replay).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'admin-1', dryRun: true, limit: 50 }),
    );
    expect(auditEmitter.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'admin-1',
        entityType: 'DeadLetterQueue',
        newData: expect.objectContaining({ operation: 'DLQ_INSPECT' }),
      }),
    );
  });

  it('replayDlq emits DLQ_REPLAY_EXECUTE audit event and maps validation errors to BadRequestException', async () => {
    const dlqReplayService: any = {
      replay: jest
        .fn()
        .mockResolvedValueOnce({
          dryRun: false,
          sourceQueue: 'servicehub_dlq',
          inspectedCount: 1,
          matchedCount: 1,
          eligibleCount: 1,
          replayedCount: 1,
          skippedCount: 0,
          items: [],
        })
        .mockRejectedValueOnce(new Error('INVALID_TARGET_QUEUE:unknown_q')),
    };
    const auditEmitter: any = { emit: jest.fn() };
    const svc = new AdminOperationsService(dlqReplayService, auditEmitter);

    const ok = await svc.replayDlq('admin-2', {
      dryRun: false,
      reason: 'Replaying after consumer deployment fix',
      limit: 10,
    });
    expect(ok.replayedCount).toBe(1);
    expect(auditEmitter.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'admin-2',
        newData: expect.objectContaining({
          operation: 'DLQ_REPLAY_EXECUTE',
          replayedCount: 1,
        }),
      }),
    );

    await expect(
      svc.replayDlq('admin-2', {
        dryRun: false,
        reason: 'Replaying into bad queue',
        targetQueue: 'unknown_q',
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
