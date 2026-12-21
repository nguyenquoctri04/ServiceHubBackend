import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OutboxPollerService, RabbitMqEventBusService } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class IdentityOutboxWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IdentityOutboxWorker.name);
  private timer?: NodeJS.Timeout;
  private processing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxPoller: OutboxPollerService,
    private readonly eventBus: RabbitMqEventBusService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), 2000);
    this.timer.unref();
    this.logger.log('IdentityOutboxWorker started (2s polling).');
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.processing) return;
    this.processing = true;
    try {
      await this.outboxPoller.processPendingMessages(this.prisma, this.eventBus as any, 50);
    } catch (error: any) {
      this.logger.error(`Identity Outbox polling failed: ${error?.message || error}`);
    } finally {
      this.processing = false;
    }
  }
}
