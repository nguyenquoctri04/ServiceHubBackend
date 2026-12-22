import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { hostname } from 'node:os';
import { InboxService, NotificationEventType } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  NOTIFICATION_CONSUMERS,
  NOTIFICATION_LEASED_PAYLOAD_KIND,
} from './notification-consumer.constants';
import { NotificationEventsService } from './notification-events.consumer';
import { NotificationsService } from './notifications.service';

export const NOTIFICATION_IN_APP_COMMAND_CONSUMER = NOTIFICATION_CONSUMERS.DISPATCH_IN_APP_CMD;

@Injectable()
export class NotificationLeasedWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationLeasedWorker.name);
  private readonly workerId = `notif-leased-${hostname()}-${process.pid}`;
  private timer?: NodeJS.Timeout;
  private isProcessing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    @Optional() private readonly eventsService?: NotificationEventsService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  onModuleInit() {
    if (process.env.NOTIFICATION_LEASED_WORKER_ENABLED === 'false') return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 1000);
    this.timer.unref();
    this.logger.log('NotificationLeasedWorker started (Model B leased_work_item loop, 1s interval)');
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  async tick(batchSize = 25): Promise<number> {
    if (this.isProcessing || typeof (this.prisma as any).$queryRaw !== 'function') {
      return 0;
    }
    this.isProcessing = true;
    let processed = 0;

    try {
      const consumers = [
        NOTIFICATION_CONSUMERS.DOMAIN_EVENT,
        NOTIFICATION_CONSUMERS.DISPATCH_IN_APP_CMD,
      ];

      for (const consumerName of consumers) {
        const items = await this.inboxService.claimLeasedBatch(this.prisma, {
          consumerName,
          workerId: this.workerId,
          batchSize,
          leaseSeconds: 45,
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
            : {}) as Record<string, any>;

          try {
            await this.inboxService.markExternalStatus(this.prisma, key, 'SENDING');

            if (payload.kind === NOTIFICATION_LEASED_PAYLOAD_KIND.IN_APP_COMMAND) {
              const recipientId = payload.recipientId;
              if (recipientId && this.notificationsService) {
                await this.notificationsService.createEventNotification({
                  recipientIds: [recipientId],
                  eventType: NotificationEventType.SYSTEM_EVENT,
                  title: payload.title,
                  content: payload.content,
                  payload: payload.type ? { type: payload.type } : undefined,
                });
              }
            } else if (
              payload.kind === NOTIFICATION_LEASED_PAYLOAD_KIND.DOMAIN_EVENT &&
              payload.envelope &&
              this.eventsService
            ) {
              await this.eventsService.executeDomainEventDelivery(payload.envelope);
            } else {
              await this.inboxService.quarantineLeased(
                this.prisma,
                key,
                `UNKNOWN_LEASED_PAYLOAD_KIND:${String(payload.kind || consumerName)}`,
              );
              continue;
            }

            await this.inboxService.markExternalStatus(this.prisma, key, 'SENT');
            await this.inboxService.completeLeased(this.prisma, key);
            processed++;
          } catch (err: any) {
            const msg = String(err?.message || err || 'NOTIFICATION_LEASED_ERROR');
            await this.inboxService.markExternalStatus(this.prisma, key, 'FAILED');
            await this.inboxService.scheduleRetryLeased(this.prisma, key, {
              nextRetryAt: new Date(Date.now() + 10_000),
              lastError: msg,
            });
          }
        }
      }

      return processed;
    } catch (error: any) {
      this.logger.warn(`[NotificationLeasedWorker] Loop error: ${error?.message || error}`);
      return processed;
    } finally {
      this.isProcessing = false;
    }
  }
}
