import { RmqOptions, ServerRMQ } from '@nestjs/microservices';
import { RmqMessageSettlementService } from '../reliability/rmq-message-settlement.service';

/**
 * Custom RMQ server strategy that binds each amqplib channel's ACK mode
 * (`noAck: true` vs `noAck: false`) to `RmqMessageSettlementService` and stamps
 * `fields.consumerQueue` on incoming messages so pub/sub deliveries on legacy
 * `noAck: true` queues never trigger AMQP 406 on `channel.ack()`/`nack()`.
 */
export class ServiceHubRmqServer extends ServerRMQ {
  constructor(
    options: RmqOptions['options'],
    private readonly settlement?: RmqMessageSettlementService,
  ) {
    super(options);
  }

  public override async setupChannel(channel: any, callback: Function): Promise<void> {
    this.settlement?.registerChannelAckMode(channel, Boolean(this.noAck));
    return super.setupChannel(channel, callback);
  }

  public override async handleMessage(
    message: Record<string, any>,
    channel: any,
  ): Promise<void> {
    if (channel && typeof channel === 'object') {
      this.settlement?.registerChannelAckMode(channel, Boolean(this.noAck));
    }
    if (
      message &&
      typeof message === 'object' &&
      message.fields &&
      !Object.isFrozen(message.fields) &&
      !message.fields.consumerQueue
    ) {
      message.fields.consumerQueue = this.queue;
    }
    return super.handleMessage(message, channel);
  }
}
