import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as amqp from 'amqp-connection-manager';
import { ChannelWrapper } from 'amqp-connection-manager';
import { randomUUID } from 'crypto';
import { AMQP_HEADERS } from '../contracts/amqp-headers.constants';
import {
  DurableCommandEnvelope,
  DurableEventEnvelope,
  IReliablePublisher,
} from '../contracts/envelope.types';
import { injectTraceContextForHop } from '../observability/otel-context.util';
import { COMMAND_EXCHANGE } from '../contracts/registries/command.registry';
import { TOPIC_EXCHANGE } from './rabbitmq-topology.service';

const PUBLISH_TIMEOUT_MS = 10_000;
const MAX_RETURN_TRACKING_ENTRIES = 10_000;
const MAX_IN_FLIGHT_PUBLISHES = 200;

export class UnroutableMessageError extends Error {
  public readonly replyText: string;
  public readonly publishAttemptId: string;
  public readonly routingKey: string;

  constructor(publishAttemptId: string, routingKey: string, replyText = 'NO_ROUTE') {
    super(`Unroutable message (routingKey=${routingKey}, publishAttemptId=${publishAttemptId}): ${replyText}`);
    this.name = 'UnroutableMessageError';
    this.publishAttemptId = publishAttemptId;
    this.routingKey = routingKey;
    this.replyText = replyText;
  }
}

@Injectable()
export class RabbitMqEventBusService implements IReliablePublisher, OnModuleDestroy {
  private readonly logger = new Logger(RabbitMqEventBusService.name);
  private connection?: amqp.AmqpConnectionManager;
  private channelWrapper?: ChannelWrapper;
  private readonly returnedAttempts = new Map<string, { replyText: string; routingKey: string; ts: number }>();
  private inFlightCount = 0;
  public unroutableMessagesTotal = 0;

  constructor(private readonly config: ConfigService) {}

  private getChannel(): ChannelWrapper {
    if (this.channelWrapper) {
      return this.channelWrapper;
    }

    const url = this.config.get<string>('RABBITMQ_URL');
    if (!url) {
      throw new Error('RABBITMQ_URL chưa được cấu hình.');
    }

    this.connection = amqp.connect([url]);
    this.connection.on('connectFailed', (info: any) => {
      this.logger.warn(`ReliablePublisher connection failed: ${info?.err?.message || 'unknown'}`);
    });
    this.connection.on('disconnect', () => {
      this.returnedAttempts.clear();
    });

    this.channelWrapper = this.connection.createChannel({
      confirm: true,
      json: false,
      publishTimeout: PUBLISH_TIMEOUT_MS,
      setup: async (channel: any) => {
        await channel.assertExchange(TOPIC_EXCHANGE, 'topic', { durable: true });
        await channel.assertExchange(COMMAND_EXCHANGE, 'direct', { durable: true });
        if (typeof channel.on === 'function') {
          channel.on('return', (msg: any) => {
            const attemptId =
              msg?.properties?.headers?.[AMQP_HEADERS.PUBLISH_ATTEMPT_ID] ||
              msg?.properties?.messageId;
            const routingKey = msg?.fields?.routingKey || 'unknown';
            const replyText =
              msg?.fields?.replyText ||
              msg?.properties?.headers?.['x-first-death-reason'] ||
              'NO_ROUTE';
            this.unroutableMessagesTotal += 1;
            if (attemptId) {
              if (this.returnedAttempts.size >= MAX_RETURN_TRACKING_ENTRIES) {
                const oldestKey = this.returnedAttempts.keys().next().value;
                if (oldestKey) this.returnedAttempts.delete(oldestKey);
              }
              this.returnedAttempts.set(String(attemptId), {
                replyText,
                routingKey,
                ts: Date.now(),
              });
            }
            this.logger.warn(
              `[RMQ RETURN] routingKey="${routingKey}" attemptId="${attemptId || 'n/a'}" unroutable (${replyText}).`,
            );
          });
          channel.on('close', () => {
            this.returnedAttempts.clear();
          });
        }
      },
    });

    this.channelWrapper.on('connect', () => {
      this.logger.log('✅ ReliablePublisher (RabbitMqEventBusService) connected with Publisher Confirms ON');
    });

    this.channelWrapper.on('close', () => {
      this.returnedAttempts.clear();
    });

    this.channelWrapper.on('error', (err: any) => {
      this.logger.error(`ReliablePublisher channel error: ${err?.message || err}`);
    });

    return this.channelWrapper;
  }

  /**
   * ReliablePublisher canonical entry point (C2):
   * - Generates unique publishAttemptId per physical publish
   * - Uses ConfirmChannel + mandatory: true
   * - Correlates basic.return strictly by publishAttemptId and throws UnroutableMessageError
   * - Cleans up tracking map in finally/close/disconnect
   */
  async publishDurable(params: {
    exchange: 'servicehub.events' | 'servicehub.commands';
    routingKey: string;
    envelope: DurableEventEnvelope | DurableCommandEnvelope;
    messageKind: 'EVENT' | 'COMMAND';
    publishAttemptId?: string;
    timeoutMs?: number;
  }): Promise<{ publishAttemptId: string; confirmedAt: Date }> {
    if (this.inFlightCount >= MAX_IN_FLIGHT_PUBLISHES) {
      throw new Error(`ReliablePublisher in-flight limit (${MAX_IN_FLIGHT_PUBLISHES}) reached`);
    }

    const attemptId = params.publishAttemptId || randomUUID();
    const timeoutMs = params.timeoutMs ?? PUBLISH_TIMEOUT_MS;
    const ch = this.getChannel();
    const traceCarrier = injectTraceContextForHop();

    // Durable commands route over COMMAND_EXCHANGE by service routingKey (e.g. billing-service.commands),
    // while NestJS ServerRMQ dispatches @MessagePattern(...) handlers by envelope.commandType.
    const packetPattern =
      params.messageKind === 'COMMAND'
        ? (params.envelope as DurableCommandEnvelope)?.commandType || params.routingKey
        : params.routingKey;

    const packet = {
      pattern: packetPattern,
      data: params.envelope,
    };

    this.inFlightCount += 1;
    try {
      await ch.publish(
        params.exchange,
        params.routingKey,
        Buffer.from(JSON.stringify(packet)),
        {
          persistent: true,
          mandatory: true,
          contentType: 'application/json',
          messageId: attemptId,
          timeout: timeoutMs,
          headers: {
            [AMQP_HEADERS.PUBLISH_ATTEMPT_ID]: attemptId,
            [AMQP_HEADERS.MESSAGE_KIND]: params.messageKind,
            [AMQP_HEADERS.TRACEPARENT]: traceCarrier.traceparent,
            ...(traceCarrier.tracestate ? { [AMQP_HEADERS.TRACESTATE]: traceCarrier.tracestate } : {}),
          },
        },
      );

      // Give event loop one microtask/nextTick turn for 'return' emitted immediately before 'ack'
      await new Promise<void>((resolve) => setImmediate(resolve));

      if (this.returnedAttempts.has(attemptId)) {
        const ret = this.returnedAttempts.get(attemptId)!;
        throw new UnroutableMessageError(attemptId, params.routingKey, ret.replyText);
      }

      return {
        publishAttemptId: attemptId,
        confirmedAt: new Date(),
      };
    } finally {
      this.returnedAttempts.delete(attemptId);
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }

  /**
   * Backward-compatible emit wrapper that delegates to publishDurable.
   */
  async emit(eventType: string, envelope: any): Promise<void> {
    await this.publishDurable({
      exchange: TOPIC_EXCHANGE,
      routingKey: eventType,
      envelope,
      messageKind: 'EVENT',
    });
  }

  async onModuleDestroy() {
    this.returnedAttempts.clear();
    await this.channelWrapper?.close().catch(() => undefined);
    await this.connection?.close().catch(() => undefined);
  }
}
