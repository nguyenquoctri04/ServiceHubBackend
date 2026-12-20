import { CustomClientOptions, RmqOptions, Transport } from '@nestjs/microservices';
import { DLX_EXCHANGE } from '../rabbitmq/rabbitmq-topology.service';
import { SharedClientRMQ } from '../rabbitmq/shared-client-rmq';

export interface DurableServerExtraOptions {
  prefetchCount?: number;
  quorum?: boolean;
  singleActiveConsumer?: boolean;
}

/**
 * Bounded Synchronous RPC Server options (noAck: true, Direct Reply-To).
 */
export function getRpcServerOptions(queueName: string, urlStr?: string): RmqOptions {
  const url = urlStr || process.env.RABBITMQ_URL || 'amqp://localhost:5672';
  return {
    transport: Transport.RMQ,
    options: {
      urls: [url],
      queue: queueName,
      prefetchCount: 20,
      isGlobalPrefetchCount: false,
      noAck: true,
      queueOptions: {
        durable: true,
        arguments: {
          'x-dead-letter-exchange': DLX_EXCHANGE,
          'x-dead-letter-routing-key': 'dead_letter',
        },
      },
      socketOptions: {
        heartbeatIntervalInSeconds: 30,
        reconnectTimeInSeconds: 5,
      },
    },
  };
}

/**
 * Durable Command / Event / Projection Consumer Server options (noAck: false — Manual ACK/NACK via RmqConsumerReliabilityModule).
 */
export function getDurableServerOptions(
  queueName: string,
  urlStr?: string,
  extra: DurableServerExtraOptions = {},
): RmqOptions {
  const url = urlStr || process.env.RABBITMQ_URL || 'amqp://localhost:5672';
  const useQuorum = extra.quorum ?? process.env.RABBITMQ_QUORUM_QUEUES === 'true';
  const args: Record<string, unknown> = {
    'x-dead-letter-exchange': DLX_EXCHANGE,
    'x-dead-letter-routing-key': 'dead_letter',
  };
  if (useQuorum) {
    args['x-queue-type'] = 'quorum';
    args['x-dead-letter-strategy'] = 'at-least-once';
    args['x-overflow'] = 'reject-publish';
  }
  if (extra.singleActiveConsumer) {
    args['x-single-active-consumer'] = true;
  }

  return {
    transport: Transport.RMQ,
    options: {
      urls: [url],
      queue: queueName,
      prefetchCount: extra.prefetchCount ?? 10,
      isGlobalPrefetchCount: false,
      noAck: false,
      queueOptions: {
        durable: true,
        arguments: args,
      },
      socketOptions: {
        heartbeatIntervalInSeconds: 30,
        reconnectTimeInSeconds: 5,
      },
    },
  };
}

/**
 * Backward-compatible alias for legacy single-queue server options (noAck: true).
 */
export function getRabbitMqOptions(queueName: string, urlStr?: string): RmqOptions {
  return getRpcServerOptions(queueName, urlStr);
}

export function getRabbitMqClientOptions(queueName: string, urlStr?: string): CustomClientOptions {
  const baseOpts = getRpcServerOptions(queueName, urlStr);
  return {
    customClass: SharedClientRMQ,
    options: {
      ...baseOpts.options,
      noAssert: true,
    },
  };
}
