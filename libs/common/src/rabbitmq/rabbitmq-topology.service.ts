import { Injectable, OnModuleInit, Logger, Optional, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as amqplib from 'amqplib';
import { SERVICE_IDENTITY } from '../security/secure-rpc.service';
import { ServiceIdentity } from '../security/hmac.type';
import { DOMAIN_EVENT_REGISTRY } from '../contracts/registries/event.registry';
import { OPERATIONAL_EVENT_REGISTRY } from '../contracts/registries/operational-event.registry';
import { COMMAND_EXCHANGE, COMMAND_REGISTRY } from '../contracts/registries/command.registry';
import { PROJECTION_REGISTRY } from '../contracts/registries/projection.registry';
import { NotificationPatterns } from '../constants/notification.patterns';

export const TOPIC_EXCHANGE = 'servicehub.events';
export const DLX_EXCHANGE = 'servicehub.dlx';
export const DLQ_QUEUE = 'servicehub_dlq';
export const RETRY_EXCHANGE = 'servicehub.retry';
export { COMMAND_EXCHANGE };

export const SERVICE_QUEUES = {
  IDENTITY: 'identity_queue',
  CATALOG: 'catalog_queue',
  CONTRACT: 'contract_queue',
  SIGNATURE: 'signature_queue',
  BILLING: 'billing_queue',
  NOTIFICATION: 'notification_queue',
  AUDIT: 'audit_queue',
} as const;

export const SERVICE_RPC_QUEUES = {
  IDENTITY: 'identity_rpc_queue',
  CATALOG: 'catalog_rpc_queue',
  CONTRACT: 'contract_rpc_queue',
  SIGNATURE: 'signature_rpc_queue',
  BILLING: 'billing_rpc_queue',
  NOTIFICATION: 'notification_rpc_queue',
  AUDIT: 'audit_rpc_queue',
} as const;

export const SERVICE_COMMAND_QUEUES = {
  IDENTITY: 'identity_commands_queue',
  CATALOG: 'catalog_commands_queue',
  CONTRACT: 'contract_commands_queue',
  SIGNATURE: 'signature_commands_queue',
  BILLING: 'billing_commands_queue',
  NOTIFICATION: 'notification_commands_queue',
} as const;

export const SERVICE_EVENT_QUEUES = {
  IDENTITY: 'identity_events_queue',
  CATALOG: 'catalog_events_queue',
  CONTRACT: 'contract_events_queue',
  SIGNATURE: 'signature_events_queue',
  BILLING: 'billing_events_queue',
  NOTIFICATION: 'notification_events_queue',
  AUDIT: 'audit_events_queue',
} as const;

export const SERVICE_PROJECTION_QUEUES = {
  CATALOG: 'catalog_projection_queue',
  SIGNATURE: 'signature_projection_queue',
  CONTRACT: 'contract_projection_queue',
  BILLING: 'billing_projection_queue',
  NOTIFICATION: 'notification_projection_queue',
} as const;

export function buildQueueTopicBindingsFromRegistries(): Record<string, string[]> {
  const bindings: Record<string, string[]> = {
    [SERVICE_QUEUES.CATALOG]: [],
    [SERVICE_QUEUES.BILLING]: [],
    [SERVICE_QUEUES.CONTRACT]: [],
    [SERVICE_QUEUES.NOTIFICATION]: [],
    [SERVICE_QUEUES.IDENTITY]: [],
    [SERVICE_QUEUES.AUDIT]: ['audit.#', 'security.#', 'trigger.#', 'compliance.#'],
  };

  // 1. Aggregate from 67 Domain Events (skip RESERVED events!)
  for (const contract of Object.values(DOMAIN_EVENT_REGISTRY)) {
    if (contract.status === 'RESERVED') {
      continue;
    }
    for (const queue of contract.bindings) {
      if (!bindings[queue]) {
        bindings[queue] = [];
      }
      if (!bindings[queue].includes(contract.eventType)) {
        bindings[queue].push(contract.eventType);
      }
    }
  }

  // 2. Legacy Operational Event binding (kept only during transition until Wave 3 drain-before-unbind)
  for (const op of Object.values(OPERATIONAL_EVENT_REGISTRY)) {
    if (op.legacyTopicBinding) {
      if (!bindings[op.targetQueue]) bindings[op.targetQueue] = [];
      if (!bindings[op.targetQueue].includes(op.pattern)) {
        bindings[op.targetQueue].push(op.pattern);
      }
    }
  }

  // 4. Active Projection queues
  for (const proj of Object.values(PROJECTION_REGISTRY)) {
    if (proj.status === 'ACTIVE') {
      bindings[proj.consumerQueue] = [...proj.routingKeys];
    }
  }

  return bindings;
}

export const QUEUE_TOPIC_BINDINGS: Record<string, string[]> = buildQueueTopicBindingsFromRegistries();

@Injectable()
export class RabbitMqTopologyService implements OnModuleInit {
  private readonly logger = new Logger(RabbitMqTopologyService.name);

  constructor(
    private readonly config: ConfigService,
    @Optional() @Inject(SERVICE_IDENTITY) private readonly identity?: ServiceIdentity,
  ) {}

  async onModuleInit() {
    const url = this.config.get<string>('RABBITMQ_URL');
    if (!url) {
      return;
    }

    const gatewayName = this.config.get<string>('API_GATEWAY_NAME') || 'api-gateway';
    const isGateway = this.identity?.name === gatewayName;
    if (!isGateway) {
      return;
    }

    const useQuorum = this.config.get<string>('RABBITMQ_QUORUM_QUEUES') === 'true';

    let conn: amqplib.ChannelModel | undefined;
    let ch: amqplib.Channel | undefined;
    try {
      this.logger.log('Initializing RabbitMQ Topology from 4 contracts registries...');
      conn = await amqplib.connect(url);
      conn.on('error', () => undefined);
      ch = await conn.createChannel();
      ch.on('error', () => undefined);

      // 1. Exchanges
      await ch.assertExchange(TOPIC_EXCHANGE, 'topic', { durable: true });
      await ch.assertExchange(COMMAND_EXCHANGE, 'direct', { durable: true });
      await ch.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true });

      const dlxCh = await conn.createChannel();
      dlxCh.on('error', () => undefined);
      try {
        await dlxCh.assertExchange(DLX_EXCHANGE, 'direct', { durable: true });
        await dlxCh.close();
      } catch (dlxErr: any) {
        if (dlxErr?.code === 406) {
          this.logger.warn(
            `${DLX_EXCHANGE} already exists with legacy type; preserving existing exchange and continuing topology setup.`,
          );
        } else {
          throw dlxErr;
        }
      }

      // 2. DLQ
      await ch.assertQueue(DLQ_QUEUE, { durable: true });
      await ch.bindQueue(DLQ_QUEUE, DLX_EXCHANGE, 'dead_letter');

      const baseQueueArgs: Record<string, unknown> = {
        'x-dead-letter-exchange': DLX_EXCHANGE,
        'x-dead-letter-routing-key': 'dead_letter',
      };

      // 3. Legacy unified queues (kept for zero-downtime transition)
      for (const queue of Object.values(SERVICE_QUEUES)) {
        await ch.assertQueue(queue, { durable: true, arguments: baseQueueArgs });
      }

      // 4. Split RPC queues (noAck: true, classic non-quorum)
      for (const rpcQueue of Object.values(SERVICE_RPC_QUEUES)) {
        await ch.assertQueue(rpcQueue, { durable: true, arguments: baseQueueArgs });
      }

      // 5. Split Durable Command queues & bindings on servicehub.commands
      const durableArgs: Record<string, unknown> = useQuorum
        ? {
            ...baseQueueArgs,
            'x-queue-type': 'quorum',
            'x-dead-letter-strategy': 'at-least-once',
            'x-overflow': 'reject-publish',
          }
        : baseQueueArgs;

      for (const cmdQueue of Object.values(SERVICE_COMMAND_QUEUES)) {
        await ch.assertQueue(cmdQueue, { durable: true, arguments: durableArgs });
      }
      for (const cmd of Object.values(COMMAND_REGISTRY)) {
        await ch.bindQueue(cmd.targetQueue, COMMAND_EXCHANGE, cmd.routingKey);
        await ch.bindQueue(cmd.targetQueue, COMMAND_EXCHANGE, cmd.commandType);
      }

      // 6. Split Durable Event queues
      for (const evtQueue of Object.values(SERVICE_EVENT_QUEUES)) {
        await ch.assertQueue(evtQueue, { durable: true, arguments: durableArgs });
      }

      // 7. Unbind greedy legacy wildcards & bind explicit keys from registries
      const staleBindings: Array<[string, string]> = [
        [SERVICE_QUEUES.NOTIFICATION, NotificationPatterns.CREATE_IN_APP],
        [SERVICE_QUEUES.NOTIFICATION, NotificationPatterns.SESSION_DISPLACED],
        [SERVICE_QUEUES.BILLING, 'billing.deposit_refund_requested.v1'],
        [SERVICE_QUEUES.CONTRACT, 'catalog.booking.completed.v1'],
        [SERVICE_QUEUES.CONTRACT, 'catalog.booking.cancelled.v1'],
        [SERVICE_QUEUES.CONTRACT, 'contract.service_completed.v1'],
        [SERVICE_QUEUES.CONTRACT, 'dispute.opened.v1'],
        [SERVICE_QUEUES.CONTRACT, 'dispute.resolved.v1'],
        [SERVICE_QUEUES.BILLING, 'violation.refund_requested.v1'],
        [SERVICE_QUEUES.CATALOG, 'contract.#'],
        [SERVICE_QUEUES.BILLING, 'contract.#'],
        [SERVICE_QUEUES.BILLING, 'violation.#'],
        [SERVICE_QUEUES.BILLING, 'billing.#'],
        [SERVICE_QUEUES.CONTRACT, 'billing.#'],
        [SERVICE_QUEUES.CONTRACT, 'contract.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'contract.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'billing.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'metering.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'services.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'compliance.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'security.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'trigger.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'violation.#'],
      ];
      const staleBindingsDrained =
        this.config.get<string>('EVENT_AUDIT_STALE_BINDINGS_REMOVED') === 'true' ||
        this.config.get<string>('EVENT_AUDIT_LEGACY_COMPAT_REMOVED') === 'true';
      if (!staleBindingsDrained) {
        this.logger.warn(
          'Keeping stale event bindings: set EVENT_AUDIT_STALE_BINDINGS_REMOVED=true only after the affected queues, retry queues, and DLQs have been drained or quarantined. Source/HMAC compatibility uses EVENT_AUDIT_SOURCE_COMPAT_REMOVED separately.',
        );
      } else {
        for (const [queue, routingKey] of staleBindings) {
          try {
            await ch.unbindQueue(queue, TOPIC_EXCHANGE, routingKey);
          } catch {
            // Ignore if already unbound
          }
        }
      }

      const dynamicBindings = buildQueueTopicBindingsFromRegistries();
      for (const [queue, routingKeys] of Object.entries(dynamicBindings)) {
        if (queue.endsWith('_projection_queue')) {
          await ch.assertQueue(queue, { durable: true, arguments: durableArgs });
        }
        for (const routingKey of routingKeys) {
          await ch.bindQueue(queue, TOPIC_EXCHANGE, routingKey);
          // Mirror bindings onto split *_events_queue for C2+ consumers
          const splitEventQueue = queue.replace(/_queue$/, '_events_queue');
          if (splitEventQueue !== queue && Object.values(SERVICE_EVENT_QUEUES).includes(splitEventQueue as any)) {
            await ch.bindQueue(splitEventQueue, TOPIC_EXCHANGE, routingKey);
          }
        }
      }

      this.logger.log('✅ RabbitMQ Topology initialized cleanly from 4 registries.');
    } catch (err: any) {
      this.logger.warn(
        `Could not initialize RabbitMQ Topology now (${err?.message || err}). Will retry on reconnect.`,
      );
    } finally {
      await ch?.close().catch(() => undefined);
      await conn?.close().catch(() => undefined);
    }
  }
}
