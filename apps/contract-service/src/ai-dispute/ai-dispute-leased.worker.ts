import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { hostname } from 'node:os';
import { InboxService } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import { AI_DISPUTE_LEASED_CONSUMER, AiDisputeWorker } from './ai-dispute.worker';

@Injectable()
export class AiDisputeLeasedWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiDisputeLeasedWorker.name);
  private readonly workerId = `ai-dispute-leased-${hostname()}-${process.pid}`;
  private timer?: NodeJS.Timeout;
  private isProcessing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    @Optional() private readonly aiDisputeWorker?: AiDisputeWorker,
  ) {}

  onModuleInit() {
    if (process.env.AI_DISPUTE_LEASED_WORKER_ENABLED === 'false') return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 2000);
    this.timer.unref();
    this.logger.log('AiDisputeLeasedWorker started (Model B leased_work_item loop, 2s interval)');
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  async tick(batchSize = 3): Promise<number> {
    if (
      this.isProcessing ||
      !this.aiDisputeWorker ||
      typeof (this.prisma as any).$queryRaw !== 'function'
    ) {
      return 0;
    }
    this.isProcessing = true;
    let processed = 0;

    try {
      const items = await this.inboxService.claimLeasedBatch(this.prisma, {
        consumerName: AI_DISPUTE_LEASED_CONSUMER,
        workerId: this.workerId,
        batchSize,
        leaseSeconds: 120,
      });

      for (const item of items) {
        const key = {
          consumerName: item.consumerName,
          source: item.source,
          messageId: item.messageId,
          claimGeneration: item.claimGeneration,
        };
        const payload = (item.payload && typeof item.payload === 'object'
          ? item.payload
          : {}) as { envelope?: any };

        if (!payload.envelope) {
          await this.inboxService.quarantineLeased(
            this.prisma,
            key,
            'MISSING_AI_DISPUTE_ENVELOPE',
          );
          continue;
        }

        try {
          await this.inboxService.markExternalStatus(this.prisma, key, 'SENDING');
          await this.aiDisputeWorker.executeRequestedDossierPipeline(payload.envelope);
          await this.inboxService.markExternalStatus(this.prisma, key, 'SENT');
          await this.inboxService.completeLeased(this.prisma, key);
          processed++;
        } catch (err: any) {
          await this.inboxService.markExternalStatus(this.prisma, key, 'FAILED');
          await this.inboxService.scheduleRetryLeased(this.prisma, key, {
            nextRetryAt: new Date(Date.now() + 15_000),
            lastError: String(err?.message || err || 'AI_DISPUTE_LEASED_ERROR'),
          });
        }
      }

      return processed;
    } catch (error: any) {
      this.logger.warn(`[AiDisputeLeasedWorker] Loop error: ${error?.message || error}`);
      return processed;
    } finally {
      this.isProcessing = false;
    }
  }
}
