import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import {
  OutboxPollerService,
  RabbitMqEventBusService,
  ReliabilityRetentionService,
  RedisService,
} from '@app/common';

/**
 * Worker nền chạy chu kỳ quét Outbox table của contract-service
 * Áp dụng SELECT ... FOR UPDATE SKIP LOCKED chống concurrency race condition giữa các instance.
 * Sử dụng RabbitMqEventBusService phát tán lên Topic Exchange 'servicehub.events'.
 */
@Injectable()
export class ContractOutboxWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ContractOutboxWorker.name);
  private timer?: NodeJS.Timeout;
  private retentionTimer?: NodeJS.Timeout;
  private isProcessing = false;
  private isPurging = false;
  private lastPurgeDate?: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxPoller: OutboxPollerService,
    private readonly eventBus: RabbitMqEventBusService,
    @Optional() private readonly retentionService?: ReliabilityRetentionService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      void this.tick();
    }, 2000);
    this.timer.unref();

    this.retentionTimer = setInterval(() => {
      void this.checkAndPurge();
    }, 60 * 60 * 1000);
    this.retentionTimer.unref();

    this.logger.log('ContractOutboxWorker đã khởi động (chu kỳ 2s/lần với SKIP LOCKED, Retention 02:00 hàng ngày)');
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = undefined;
    }
  }

  private async tick() {
    if (this.isProcessing) return;
    this.isProcessing = true;
    try {
      await this.outboxPoller.processPendingMessages(this.prisma, this.eventBus as any, 50);
    } catch (error: any) {
      this.logger.error(`Lỗi trong chu kỳ quét Contract Outbox: ${error?.message || error}`);
    } finally {
      this.isProcessing = false;
    }
  }

  async checkAndPurge() {
    if (!this.retentionService) return;
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    if (now.getHours() !== 2 || this.lastPurgeDate === todayStr || this.isPurging) {
      return;
    }

    let lockToken: string | null = 'local';
    const lockKey = `sh:lock:contract:retention:${todayStr}`;
    try {
      const client = this.redisService?.getClient();
      if (client && client.status === 'ready') {
        const token = randomUUID();
        const acquired = await client.set(lockKey, token, 'EX', 3600, 'NX');
        lockToken = acquired === 'OK' ? token : null;
      }
    } catch {
      lockToken = 'local';
    }

    if (!lockToken) return;

    this.isPurging = true;
    try {
      const result = await this.retentionService.purgeOldRecords(this.prisma, {
        olderThanDays: 7,
        batchSize: 1000,
      });
      this.lastPurgeDate = todayStr;
      this.logger.log(
        `[ContractRetention] Dọn dẹp hoàn tất: ${result.purgedOutbox} Outbox, ${result.purgedInbox} Inbox.`,
      );
    } catch (err: any) {
      this.logger.error(`[ContractRetention] Lỗi dọn dẹp: ${err?.message || err}`);
    } finally {
      this.isPurging = false;
    }
  }
}
