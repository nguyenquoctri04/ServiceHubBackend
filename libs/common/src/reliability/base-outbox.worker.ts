import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OutboxPollerService, OutboxPublisherLike } from './outbox-poller.service';

/**
 * Shared BaseOutboxWorker (C2):
 * Reused across Identity, Catalog, Signature, Contract, and Billing services without copy-paste.
 */
export abstract class BaseOutboxWorker implements OnModuleInit, OnModuleDestroy {
  protected readonly logger: Logger;
  private timer?: NodeJS.Timeout;
  private isProcessing = false;
  private isShuttingDown = false;

  constructor(
    protected readonly prisma: any,
    protected readonly outboxPoller: OutboxPollerService,
    protected readonly publisher: OutboxPublisherLike,
    workerName: string,
    protected readonly intervalMs = 2000,
    protected readonly batchSize = 50,
  ) {
    this.logger = new Logger(workerName);
  }

  onModuleInit() {
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref();
    this.logger.log(`${this.constructor.name} started (interval=${this.intervalMs}ms, batchSize=${this.batchSize})`);
  }

  onModuleDestroy() {
    this.isShuttingDown = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async tick(): Promise<number> {
    if (this.isProcessing || this.isShuttingDown) {
      return 0;
    }
    this.isProcessing = true;
    try {
      return await this.outboxPoller.processPendingMessages(
        this.prisma,
        this.publisher,
        this.batchSize,
      );
    } catch (error: any) {
      this.logger.error(`Outbox poll cycle failed: ${error?.message || error}`);
      return 0;
    } finally {
      this.isProcessing = false;
    }
  }
}
