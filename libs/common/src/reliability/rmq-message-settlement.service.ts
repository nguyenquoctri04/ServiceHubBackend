import { Injectable, Logger, Optional } from '@nestjs/common';
import type { RmqContext } from '@nestjs/microservices';
import { AMQP_HEADERS } from '../contracts/amqp-headers.constants';
import { IRmqMessageSettlementService } from '../contracts/envelope.types';
import { ConsumerReliabilityMetrics } from './consumer-reliability.metrics';
import { redactString } from '../observability/structured-logger.service';

@Injectable()
export class RmqMessageSettlementService implements IRmqMessageSettlementService {
  private readonly logger = new Logger(RmqMessageSettlementService.name);
  private readonly settledMessages = new WeakMap<object, string>();
  private readonly queueNoAckRegistry = new Map<string, boolean>();
  private readonly channelNoAckRegistry = new WeakMap<object, boolean>();

  constructor(@Optional() private readonly metrics?: ConsumerReliabilityMetrics) {}

  /**
   * Registers queue ACK mode (`noAck: true` vs `noAck: false`).
   * Prevents calling channel.ack()/nack() on `noAck: true` RPC queues (AMQP 406).
   */
  registerQueueAckMode(queueName: string, noAck: boolean): void {
    this.queueNoAckRegistry.set(queueName, noAck);
  }

  registerChannelAckMode(channelRef: object, noAck: boolean): void {
    if (channelRef && typeof channelRef === 'object') {
      this.channelNoAckRegistry.set(channelRef, noAck);
    }
  }

  isNoAckContext(ctx: RmqContext): boolean {
    if (!ctx || typeof ctx.getMessage !== 'function') {
      return true;
    }
    const msg = ctx.getMessage() as any;
    const channel = typeof ctx.getChannelRef === 'function' ? ctx.getChannelRef() : null;

    if (channel && typeof channel === 'object' && this.channelNoAckRegistry.has(channel)) {
      return Boolean(this.channelNoAckRegistry.get(channel));
    }

    // Direct Reply-To sync RPC messages are always noAck: true
    if (msg?.properties?.replyTo === 'amq.rabbitmq.reply-to') {
      return true;
    }

    const queueHint =
      msg?.fields?.queue ||
      msg?.fields?.consumerQueue ||
      (typeof ctx.getPattern === 'function' ? undefined : undefined);
    if (queueHint && this.queueNoAckRegistry.has(queueHint)) {
      return Boolean(this.queueNoAckRegistry.get(queueHint));
    }

    const routingKey = String(msg?.fields?.routingKey || '');
    if (routingKey && this.queueNoAckRegistry.has(routingKey)) {
      return Boolean(this.queueNoAckRegistry.get(routingKey));
    }

    // Heuristic safeguard: *_rpc_queue is strictly noAck: true
    if (routingKey.endsWith('_rpc_queue')) {
      return true;
    }

    return false;
  }

  isSettled(ctx: RmqContext): boolean {
    const msg = ctx?.getMessage?.();
    if (!msg || typeof msg !== 'object') {
      return true;
    }
    return this.settledMessages.has(msg);
  }

  ackOnce(ctx: RmqContext): boolean {
    if (this.isNoAckContext(ctx)) {
      if (this.metrics) this.metrics.noAckSkippedCount += 1;
      return false;
    }
    const msg = ctx.getMessage() as any;
    const channel = ctx.getChannelRef() as any;
    if (!msg || typeof msg !== 'object' || !channel || typeof channel.ack !== 'function') {
      return false;
    }
    if (this.settledMessages.has(msg)) {
      if (this.metrics) this.metrics.doubleSettlePreventedCount += 1;
      return false;
    }
    this.settledMessages.set(msg, 'ACK');
    channel.ack(msg);
    if (this.metrics) this.metrics.ackCount += 1;
    return true;
  }

  nackToDlqOnce(ctx: RmqContext, reason: string): boolean {
    if (this.isNoAckContext(ctx)) {
      if (this.metrics) this.metrics.noAckSkippedCount += 1;
      return false;
    }
    const msg = ctx.getMessage() as any;
    const channel = ctx.getChannelRef() as any;
    if (!msg || typeof msg !== 'object' || !channel || typeof channel.nack !== 'function') {
      return false;
    }
    if (this.settledMessages.has(msg)) {
      if (this.metrics) this.metrics.doubleSettlePreventedCount += 1;
      return false;
    }
    this.settledMessages.set(msg, 'NACK_DLQ');
    if (msg.properties) {
      msg.properties.headers = {
        ...(msg.properties.headers || {}),
        [AMQP_HEADERS.FAILURE_REASON]: redactString(reason).slice(0, 240),
      };
    }
    channel.nack(msg, false, false);
    if (this.metrics) this.metrics.nackDlqCount += 1;
    this.logger.warn(`Message nacked to DLQ (reason=${redactString(reason).slice(0, 120)})`);
    return true;
  }

  /**
   * Note: Full confirm-before-ACK delayed retry publish is orchestrated by RetryHandoffService.
   * When invoked directly on settlement service, transitions via DLQ/retry callback safely once.
   */
  async handoffToRetryAndAckOnce(
    ctx: RmqContext,
    retryMeta: { attempt: number; delayMs: number; reason: string },
    publishRetryCopy?: () => Promise<void>,
  ): Promise<boolean> {
    if (this.isNoAckContext(ctx)) {
      if (this.metrics) this.metrics.noAckSkippedCount += 1;
      return false;
    }
    const msg = ctx.getMessage() as any;
    const channel = ctx.getChannelRef() as any;
    if (!msg || typeof msg !== 'object' || !channel || typeof channel.ack !== 'function') {
      return false;
    }
    if (this.settledMessages.has(msg)) {
      if (this.metrics) this.metrics.doubleSettlePreventedCount += 1;
      return false;
    }

    if (publishRetryCopy) {
      // Confirm-before-ACK: if publishRetryCopy throws (timeout or basic.return), DO NOT ACK original!
      await publishRetryCopy();
    }

    // Re-check settle map after await
    if (this.settledMessages.has(msg)) {
      if (this.metrics) this.metrics.doubleSettlePreventedCount += 1;
      return false;
    }

    this.settledMessages.set(msg, `RETRY_${retryMeta.attempt}`);
    channel.ack(msg);
    if (this.metrics) this.metrics.retryHandoffCount += 1;
    return true;
  }
}
