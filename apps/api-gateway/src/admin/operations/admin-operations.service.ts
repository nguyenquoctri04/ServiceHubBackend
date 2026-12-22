import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DlqReplayService } from '@app/common';
import { AuditEmitterService } from '../../shared/audit-emitter.service';
import { InspectDlqQueryDto, ReplayDlqDto } from './dto/dlq-replay.dto';

@Injectable()
export class AdminOperationsService {
  private readonly logger = new Logger(AdminOperationsService.name);

  constructor(
    private readonly dlqReplayService: DlqReplayService,
    private readonly auditEmitter: AuditEmitterService,
  ) {}

  async inspectDlq(adminUserId: string, query: InspectDlqQueryDto) {
    const result = await this.dlqReplayService.replay({
      ...query,
      actorId: adminUserId,
      dryRun: true,
    });

    this.auditEmitter.emit({
      userId: adminUserId,
      serviceName: 'api-gateway',
      action: 'OTHER',
      entityType: 'DeadLetterQueue',
      entityId: result.sourceQueue,
      newData: {
        operation: 'DLQ_INSPECT',
        inspectedCount: result.inspectedCount,
        matchedCount: result.matchedCount,
        eligibleCount: result.eligibleCount,
        filter: {
          eventType: query.eventType ?? null,
          commandType: query.commandType ?? null,
          messageId: query.messageId ?? null,
        },
      },
      description: `Admin ${adminUserId} inspected ${result.sourceQueue} (${result.inspectedCount} items)`,
    });

    return result;
  }

  async replayDlq(adminUserId: string, dto: ReplayDlqDto) {
    try {
      const result = await this.dlqReplayService.replay({
        sourceQueue: dto.sourceQueue,
        eventType: dto.eventType,
        commandType: dto.commandType,
        messageId: dto.messageId,
        targetQueue: dto.targetQueue,
        limit: dto.limit,
        dryRun: dto.dryRun ?? true,
        reason: dto.reason,
        actorId: adminUserId,
      });

      this.auditEmitter.emit({
        userId: adminUserId,
        serviceName: 'api-gateway',
        action: 'OTHER',
        entityType: 'DeadLetterQueue',
        entityId: result.sourceQueue,
        newData: {
          operation: result.dryRun ? 'DLQ_REPLAY_DRY_RUN' : 'DLQ_REPLAY_EXECUTE',
          reason: dto.reason,
          targetQueue: dto.targetQueue ?? null,
          inspectedCount: result.inspectedCount,
          matchedCount: result.matchedCount,
          eligibleCount: result.eligibleCount,
          replayedCount: result.replayedCount,
          skippedCount: result.skippedCount,
        },
        description: `Admin ${adminUserId} DLQ replay (${result.dryRun ? 'DRY_RUN' : 'LIVE'}): ${dto.reason}`,
      });

      this.logger.log(
        `Admin ${adminUserId} ran DLQ replay (dryRun=${result.dryRun}, replayed=${result.replayedCount}, skipped=${result.skippedCount})`,
      );

      return result;
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (
        msg.startsWith('INVALID_TARGET_QUEUE:') ||
        msg.startsWith('DLQ_REPLAY_REASON_REQUIRED:') ||
        msg.startsWith('DLQ_REPLAY_ACTOR_REQUIRED:')
      ) {
        throw new BadRequestException(msg);
      }
      throw err;
    }
  }
}
