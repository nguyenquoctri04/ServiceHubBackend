import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { hostname } from 'node:os';
import { InboxService } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import { RefundReservationService } from './refund-reservation.service';

export const BILLING_REFUND_LEASED_CONSUMER = 'billing-violation-refund-worker';

@Injectable()
export class BillingLeasedWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingLeasedWorker.name);
  private readonly workerId = `billing-leased-${hostname()}-${process.pid}`;
  private timer?: NodeJS.Timeout;
  private isProcessing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    @Optional() private readonly refundReservationService?: RefundReservationService,
  ) {}

  onModuleInit() {
    if (process.env.BILLING_LEASED_WORKER_ENABLED === 'false') return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 2000);
    this.timer.unref();
    this.logger.log('BillingLeasedWorker started (Model B leased_work_item loop, 2s interval)');
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  async tick(batchSize = 10): Promise<number> {
    if (
      this.isProcessing ||
      !this.refundReservationService ||
      typeof (this.prisma as any).$queryRaw !== 'function'
    ) {
      return 0;
    }
    this.isProcessing = true;
    let processed = 0;

    try {
      const items = await this.inboxService.claimLeasedBatch(this.prisma, {
        consumerName: BILLING_REFUND_LEASED_CONSUMER,
        workerId: this.workerId,
        batchSize,
        leaseSeconds: 60,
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
          : {}) as { reservationId?: string };
        const reservationId = payload.reservationId || item.durableRef;
        if (!reservationId) {
          await this.inboxService.quarantineLeased(
            this.prisma,
            key,
            'MISSING_REFUND_RESERVATION_ID',
          );
          continue;
        }

        try {
          await this.inboxService.markExternalStatus(this.prisma, key, 'SENDING');
          const result = await this.refundReservationService.executeRefundReservationWithPayOS(
            reservationId,
          );

          if (result?.status === 'COMMITTED') {
            await this.inboxService.markExternalStatus(
              this.prisma,
              key,
              'SENT',
              result.providerRefundId ?? undefined,
            );
            await this.inboxService.completeLeased(this.prisma, key);
          } else if (result?.status === 'RELEASED') {
            await this.inboxService.markExternalStatus(this.prisma, key, 'FAILED');
            await this.inboxService.completeLeased(this.prisma, key);
          } else if (
            result?.status === 'UNKNOWN' ||
            result?.status === 'RECONCILIATION_REQUIRED'
          ) {
            await this.inboxService.markExternalStatus(this.prisma, key, 'UNKNOWN');
            await this.inboxService.failLeased(
              this.prisma,
              key,
              'PSP_OUTCOME_UNKNOWN_DEFERRED_TO_RECONCILER',
            );
          } else {
            await this.inboxService.scheduleRetryLeased(this.prisma, key, {
              nextRetryAt: new Date(Date.now() + 15_000),
              lastError: `NON_TERMINAL_REFUND_STATE:${result?.status || 'UNKNOWN'}`,
            });
          }
          processed++;
        } catch (err: any) {
          const message = String(err?.message || err || 'BILLING_LEASED_EXECUTION_ERROR');
          if (message.includes('UNKNOWN')) {
            await this.inboxService.markExternalStatus(this.prisma, key, 'UNKNOWN');
            await this.inboxService.failLeased(this.prisma, key, message);
          } else {
            await this.inboxService.markExternalStatus(this.prisma, key, 'FAILED');
            await this.inboxService.scheduleRetryLeased(this.prisma, key, {
              nextRetryAt: new Date(Date.now() + 30_000),
              lastError: message,
            });
          }
        }
      }
      return processed;
    } catch (error: any) {
      this.logger.warn(
        `[BillingLeasedWorker] Loop error: ${error?.message || error}`,
      );
      return processed;
    } finally {
      this.isProcessing = false;
    }
  }
}
