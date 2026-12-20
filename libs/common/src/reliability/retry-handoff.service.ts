import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { RmqContext } from '@nestjs/microservices';
import * as amqp from 'amqp-connection-manager';
import { ChannelWrapper } from 'amqp-connection-manager';
import { randomUUID } from 'crypto';
import { AMQP_HEADERS } from '../contracts/amqp-headers.constants';
import { injectTraceContextForHop } from '../observability/otel-context.util';
import { redactString } from '../observability/structured-logger.service';
import { RETRY_EXCHANGE } from '../rabbitmq/rabbitmq-topology.service';
import { RmqMessageSettlementService } from './rmq-message-settlement.service';

export const DEFAULT_MAX_CONSUMER_RETRIES = 5;

export class RetryPublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryPublishError';
  }
}

@Injectable()
export class RetryHandoffService implements OnModuleDestroy {
  private readonly logger = new Logger(RetryHandoffService.name);
  private connection?: amqp.AmqpConnectionManager;
  private channelWrapper?: ChannelWrapper;
  private readonly returnedAttempts = new Map<string, { replyText: string; ts: number }>();
  private readonly declaredRetryQueues = new Set<string>();

  constructor(
    private readonly settlement: RmqMessageSettlementService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private getChannel(): ChannelWrapper {
    if (this.channelWrapper) {
      return this.channelWrapper;
    }
    const url = this.config?.get<string>('RABBITMQ_URL') || process.env.RABBITMQ_URL;
    if (!url) {
      throw new RetryPublishError('RABBITMQ_URL is not configured for RetryHandoffService');
    }

    this.connection = amqp.connect([url]);
    this.channelWrapper = this.connection.createChannel({
      confirm: true,
      json: false,
      publishTimeout: 10_000,
      setup: async (channel: any) => {
        await channel.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true });
        if (typeof channel.on === 'function') {
          channel.on('return', (msg: any) => {
            const attemptId =
              msg?.properties?.headers?.[AMQP_HEADERS.PUBLISH_ATTEMPT_ID] ||
              msg?.properties?.messageId;
            if (attemptId) {
              this.returnedAttempts.set(String(attemptId), {
                replyText: msg?.fields?.replyText || 'NO_ROUTE',
                ts: Date.now(),
              });
            }
          });
          channel.on('close', () => this.returnedAttempts.clear());
        }
      },
    });
    this.channelWrapper.on('connect', () => this.declaredRetryQueues.clear());
    this.channelWrapper.on('error', (err: any) => {
      this.logger.warn(`RetryHandoff channel error: ${err?.message || err}`);
    });
    this.channelWrapper.on('close', () => {
      this.returnedAttempts.clear();
      this.declaredRetryQueues.clear();
    });
    this.connection.on('connectFailed', (info: any) => {
      this.logger.warn(`RetryHandoff connection failed: ${info?.err?.message || 'unknown'}`);
    });
    this.connection.on('disconnect', () => {
      this.returnedAttempts.clear();
      this.declaredRetryQueues.clear();
    });

    return this.channelWrapper;
  }

  getAttemptCount(ctx: RmqContext): number {
    const msg = ctx?.getMessage?.() as any;
    const raw = msg?.properties?.headers?.[AMQP_HEADERS.DELIVERY_ATTEMPT];
    const parsed = Number(raw ?? 0);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }

  computeBackoffDelayMs(attempt: number): number {
    return Math.min(Math.pow(2, Math.max(0, attempt - 1)) * 1000, 60_000);
  }

  /**
   * Publishes a delayed retry copy (confirm + mandatory + basic.return check) BEFORE ACKing original message.
   * If maxRetries is exceeded, routes to DLQ via nackToDlqOnce.
   */
  async handoffOrDlq(
    ctx: RmqContext,
    reason: string,
    maxRetries = DEFAULT_MAX_CONSUMER_RETRIES,
  ): Promise<'RETRY_HANDOFF' | 'DLQ' | 'SKIPPED'> {
    if (this.settlement.isNoAckContext(ctx) || this.settlement.isSettled(ctx)) {
      return 'SKIPPED';
    }

    const currentAttempt = this.getAttemptCount(ctx);
    const nextAttempt = currentAttempt + 1;
    if (nextAttempt > maxRetries) {
      this.settlement.nackToDlqOnce(ctx, `MAX_RETRIES_EXCEEDED: ${reason}`);
      return 'DLQ';
    }

    const msg = ctx.getMessage() as any;
    const delayMs = this.computeBackoffDelayMs(nextAttempt);
    const consumerQueue = String(msg?.fields?.queue || msg?.fields?.consumerQueue || '').trim();
    const originalExchange = String(msg?.fields?.exchange || '');
    const originalRoutingKey = String(msg?.fields?.routingKey || '');
    // Dead-letter back directly to the failing consumer queue when known so fan-out sibling queues are not re-triggered.
    const dlxExchange = consumerQueue ? '' : originalExchange;
    const dlxRoutingKey = consumerQueue || originalRoutingKey;
    const retryTarget = consumerQueue || originalRoutingKey || 'default';
    const retryRoutingKey = `retry.${retryTarget}`;
    const retryQueue = `${retryTarget}.retry`;
    const publishAttemptId = randomUUID();
    const traceCarrier = injectTraceContextForHop();

    try {
      await this.settlement.handoffToRetryAndAckOnce(
        ctx,
        { attempt: nextAttempt, delayMs, reason },
        async () => {
          const ch = this.getChannel();
          await ch.waitForConnect();
          if (!this.declaredRetryQueues.has(retryQueue)) {
            const rawChannel = (ch as any)._channel || (ch as any).channel;
            if (!rawChannel || typeof rawChannel.assertQueue !== 'function') {
              throw new RetryPublishError('RabbitMQ channel not ready for retry queue declaration');
            }
            await rawChannel.assertQueue(retryQueue, {
              durable: true,
              arguments: {
                'x-dead-letter-exchange': dlxExchange,
                'x-dead-letter-routing-key': dlxRoutingKey,
              },
            });
            await rawChannel.bindQueue(retryQueue, RETRY_EXCHANGE, retryRoutingKey);
            this.declaredRetryQueues.add(retryQueue);
          }

          try {
            await ch.publish(RETRY_EXCHANGE, retryRoutingKey, msg.content, {
              persistent: true,
              mandatory: true,
              expiration: String(delayMs),
              messageId: publishAttemptId,
              contentType: msg?.properties?.contentType || 'application/json',
              headers: {
                ...(msg?.properties?.headers || {}),
                [AMQP_HEADERS.PUBLISH_ATTEMPT_ID]: publishAttemptId,
                [AMQP_HEADERS.DELIVERY_ATTEMPT]: nextAttempt,
                [AMQP_HEADERS.FAILURE_REASON]: redactString(reason).slice(0, 240),
                [AMQP_HEADERS.TRACEPARENT]: traceCarrier.traceparent,
              },
            });

            await new Promise<void>((resolve) => setImmediate(resolve));

            if (this.returnedAttempts.has(publishAttemptId)) {
              const ret = this.returnedAttempts.get(publishAttemptId)!;
              throw new RetryPublishError(`Retry message returned (${ret.replyText})`);
            }
          } finally {
            this.returnedAttempts.delete(publishAttemptId);
          }
        },
      );
      return 'RETRY_HANDOFF';
    } catch (err: any) {
      this.logger.warn(
        `RetryHandoff failed (attempt=${nextAttempt}); routing to DLQ: ${err?.message || err}`,
      );
      this.settlement.nackToDlqOnce(ctx, `RETRY_HANDOFF_FAILED: ${reason}`);
      return 'DLQ';
    }
  }

  async onModuleDestroy() {
    this.returnedAttempts.clear();
    this.declaredRetryQueues.clear();
    await this.channelWrapper?.close().catch(() => undefined);
    await this.connection?.close().catch(() => undefined);
  }
}
