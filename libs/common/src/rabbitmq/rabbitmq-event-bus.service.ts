import { Injectable, OnModuleDestroy, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as amqp from 'amqp-connection-manager';
import { ChannelWrapper } from 'amqp-connection-manager';
import { TOPIC_EXCHANGE } from './rabbitmq-topology.service';

const PUBLISH_TIMEOUT_MS = 10_000;

@Injectable()
export class RabbitMqEventBusService implements OnModuleDestroy {
  private readonly logger = new Logger(RabbitMqEventBusService.name);
  private connection?: amqp.AmqpConnectionManager;
  private channelWrapper?: ChannelWrapper;

  constructor(private readonly config: ConfigService) {}

  /**
   * Kết nối lười (Lazy Connect) với ConfirmChannel bật Publisher Confirms và Return Listener
   * (bắt event unrouted khi mandatory=true theo RabbitMQ Reliability Guide).
   */
  private getChannel(): ChannelWrapper {
    if (this.channelWrapper) {
      return this.channelWrapper;
    }

    const url = this.config.get<string>('RABBITMQ_URL');
    if (!url) {
      throw new Error('RABBITMQ_URL chưa được cấu hình.');
    }

    this.connection = amqp.connect([url]);
    this.channelWrapper = this.connection.createChannel({
      confirm: true,
      json: false,
      publishTimeout: PUBLISH_TIMEOUT_MS,
      setup: async (channel: any) => {
        await channel.assertExchange(TOPIC_EXCHANGE, 'topic', { durable: true });
        if (typeof channel.on === 'function') {
          channel.on('return', (msg: any) => {
            const routingKey = msg?.fields?.routingKey || 'unknown';
            const replyText = msg?.properties?.headers?.['x-first-death-reason'] || msg?.fields?.replyText || 'NO_ROUTE';
            this.logger.warn(
              `[RMQ RETURN] Event routingKey="${routingKey}" không có queue nào bind nhận (${replyText}).`,
            );
          });
        }
      },
    });

    this.channelWrapper.on('connect', () => {
      this.logger.log('✅ RabbitMqEventBusService đã kết nối tới RabbitMQ Broker (Publisher Confirms ON)');
    });

    this.channelWrapper.on('error', (err: any) => {
      this.logger.error(`RabbitMqEventBusService channel error: ${err?.message || err}`);
    });

    return this.channelWrapper;
  }

  /**
   * Phát tán Domain Event lên Topic Exchange với Publisher Confirm + mandatory routing check.
   */
  async emit(eventType: string, envelope: any): Promise<void> {
    const ch = this.getChannel();
    const packet = { pattern: eventType, data: envelope };
    await ch.publish(
      TOPIC_EXCHANGE,
      eventType,
      Buffer.from(JSON.stringify(packet)),
      {
        persistent: true,
        mandatory: true,
        contentType: 'application/json',
        timeout: PUBLISH_TIMEOUT_MS,
      },
    );
  }

  async onModuleDestroy() {
    await this.channelWrapper?.close();
    await this.connection?.close();
  }
}
