import { RmqContext } from '@nestjs/microservices';
import { ConsumerReliabilityMetrics } from '../reliability/consumer-reliability.metrics';
import { RmqMessageSettlementService } from '../reliability/rmq-message-settlement.service';
import { ServiceHubRmqServer } from './servicehub-rmq-server';

describe('ServiceHubRmqServer (AMQP 406 guard for Split RMQ Servers)', () => {
  it('prevents channel.ack() on noAck:true pub/sub deliveries without replyTo and allows ack on noAck:false durable queues', async () => {
    const metrics = new ConsumerReliabilityMetrics();
    const settlement = new RmqMessageSettlementService(metrics);
    settlement.registerQueueAckMode('notification_queue', true);
    settlement.registerQueueAckMode('notification_events_queue', false);

    const legacyServer = new ServiceHubRmqServer(
      {
        urls: ['amqp://localhost:5672'],
        queue: 'notification_queue',
        noAck: true,
      },
      settlement,
    );

    const durableServer = new ServiceHubRmqServer(
      {
        urls: ['amqp://localhost:5672'],
        queue: 'notification_events_queue',
        noAck: false,
      },
      settlement,
    );

    const legacyAck = jest.fn();
    const legacyChannel = {
      assertQueue: jest.fn().mockResolvedValue({}),
      prefetch: jest.fn().mockResolvedValue({}),
      consume: jest.fn(),
      ack: legacyAck,
      nack: jest.fn(),
    };

    const durableAck = jest.fn();
    const durableChannel = {
      assertQueue: jest.fn().mockResolvedValue({}),
      prefetch: jest.fn().mockResolvedValue({}),
      consume: jest.fn(),
      ack: durableAck,
      nack: jest.fn(),
    };

    await legacyServer.setupChannel(legacyChannel, jest.fn());
    await durableServer.setupChannel(durableChannel, jest.fn());

    let capturedLegacyCtx: RmqContext | undefined;
    let capturedDurableCtx: RmqContext | undefined;

    await legacyServer.addHandler(
      'contract.sent_for_signing.v1',
      async (_data: unknown, ctx: RmqContext) => {
        capturedLegacyCtx = ctx;
      },
      true,
    );
    await durableServer.addHandler(
      'contract.sent_for_signing.v1',
      async (_data: unknown, ctx: RmqContext) => {
        capturedDurableCtx = ctx;
      },
      true,
    );

    const legacyRawMessage = {
      content: Buffer.from(
        JSON.stringify({
          pattern: 'contract.sent_for_signing.v1',
          data: { id: 'evt-1' },
        }),
      ),
      fields: {
        deliveryTag: 1,
        redelivered: false,
        exchange: 'servicehub.events',
        routingKey: 'contract.sent_for_signing.v1',
      },
      properties: {
        headers: {},
      },
    };

    const durableRawMessage = {
      content: Buffer.from(
        JSON.stringify({
          pattern: 'contract.sent_for_signing.v1',
          data: { id: 'evt-1' },
        }),
      ),
      fields: {
        deliveryTag: 2,
        redelivered: false,
        exchange: 'servicehub.events',
        routingKey: 'contract.sent_for_signing.v1',
      },
      properties: {
        headers: {},
      },
    };

    await legacyServer.handleMessage(legacyRawMessage, legacyChannel);
    await durableServer.handleMessage(durableRawMessage, durableChannel);

    expect(capturedLegacyCtx).toBeDefined();
    expect(capturedDurableCtx).toBeDefined();

    expect(settlement.isNoAckContext(capturedLegacyCtx!)).toBe(true);
    expect(settlement.ackOnce(capturedLegacyCtx!)).toBe(false);
    expect(legacyAck).not.toHaveBeenCalled();

    expect(settlement.isNoAckContext(capturedDurableCtx!)).toBe(false);
    expect(settlement.ackOnce(capturedDurableCtx!)).toBe(true);
    expect(durableAck).toHaveBeenCalledTimes(1);
    expect((durableRawMessage.fields as any).consumerQueue).toBe('notification_events_queue');
  });
});
