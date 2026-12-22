import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as amqplib from 'amqplib';
import { COMMAND_EXCHANGE, COMMAND_REGISTRY } from '../contracts/registries/command.registry';
import { DOMAIN_EVENT_REGISTRY } from '../contracts/registries/event.registry';
import { OPERATIONAL_EVENT_REGISTRY } from '../contracts/registries/operational-event.registry';
import { PROJECTION_REGISTRY } from '../contracts/registries/projection.registry';
import {
  DLQ_QUEUE,
  SERVICE_COMMAND_QUEUES,
  SERVICE_EVENT_QUEUES,
  SERVICE_PROJECTION_QUEUES,
  SERVICE_QUEUES,
  TOPIC_EXCHANGE,
} from './rabbitmq-topology.service';

export interface DlqReplayFilter {
  eventType?: string;
  commandType?: string;
  messageId?: string;
  targetQueue?: string;
}

export interface DlqReplayOptions extends DlqReplayFilter {
  rabbitmqUrl?: string;
  sourceQueue?: string;
  dryRun?: boolean;
  reason?: string;
  actorId?: string;
  limit?: number;
}

export interface DlqInspectedItem {
  messageId: string | null;
  messageKind: 'COMMAND' | 'EVENT' | 'UNKNOWN';
  pattern: string | null;
  matched: boolean;
  eligible: boolean;
  action: 'WOULD_REPLAY' | 'REPLAYED' | 'SKIPPED_FILTER' | 'REJECTED_INVALID' | 'FAILED_PUBLISH';
  reason?: string;
  targetExchange?: string;
  targetRoutingKey?: string;
  targetQueue?: string;
}

export interface DlqReplayResult {
  dryRun: boolean;
  sourceQueue: string;
  actorId?: string;
  reason?: string;
  inspectedCount: number;
  matchedCount: number;
  eligibleCount: number;
  replayedCount: number;
  skippedCount: number;
  items: DlqInspectedItem[];
}

const ALLOWED_REPLAY_TARGET_QUEUES = new Set<string>([
  ...Object.values(SERVICE_QUEUES),
  ...Object.values(SERVICE_COMMAND_QUEUES),
  ...Object.values(SERVICE_EVENT_QUEUES),
  ...Object.values(SERVICE_PROJECTION_QUEUES),
]);

const ACTIVE_PROJECTION_ROUTING_KEYS = new Set<string>(
  Object.values(PROJECTION_REGISTRY)
    .filter((p) => p.status === 'ACTIVE')
    .flatMap((p) => [...p.routingKeys]),
);

export function assertValidReplayTargetQueue(targetQueue?: string): void {
  if (!targetQueue) return;
  if (!ALLOWED_REPLAY_TARGET_QUEUES.has(targetQueue)) {
    throw new Error(`INVALID_TARGET_QUEUE:${targetQueue}`);
  }
}

export function evaluateDlqCandidate(
  rawBody: Buffer | string,
  properties: { messageId?: string; headers?: Record<string, any> } | undefined,
  filter: DlqReplayFilter,
  now: Date = new Date(),
): {
  envelope: any;
  parsedPacket: any;
  matched: boolean;
  eligible: boolean;
  messageId: string | null;
  messageKind: 'COMMAND' | 'EVENT' | 'UNKNOWN';
  pattern: string | null;
  targetExchange?: string;
  targetRoutingKey?: string;
  reason?: string;
} {
  let parsedPacket: any;
  try {
    parsedPacket = JSON.parse(typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8'));
  } catch {
    return {
      envelope: null,
      parsedPacket: null,
      matched: false,
      eligible: false,
      messageId: properties?.messageId ?? null,
      messageKind: 'UNKNOWN',
      pattern: null,
      reason: 'INVALID_JSON_PAYLOAD',
    };
  }

  const envelope =
    parsedPacket?.data && typeof parsedPacket.data === 'object'
      ? parsedPacket.data
      : parsedPacket?.payload && typeof parsedPacket.payload === 'object' && !parsedPacket.eventType && !parsedPacket.type
        ? parsedPacket.payload
        : parsedPacket;

  const pattern: string | null =
    envelope?.commandType ||
    envelope?.type ||
    envelope?.eventType ||
    (typeof parsedPacket?.pattern === 'string' ? parsedPacket.pattern : null) ||
    null;

  const messageId: string | null =
    envelope?.commandId ||
    envelope?.id ||
    envelope?.eventId ||
    properties?.messageId ||
    null;

  const isCommand = Boolean(envelope?.commandType || (pattern && COMMAND_REGISTRY[pattern]));
  const messageKind: 'COMMAND' | 'EVENT' | 'UNKNOWN' = isCommand
    ? 'COMMAND'
    : pattern
      ? 'EVENT'
      : 'UNKNOWN';

  if (filter.messageId && messageId !== filter.messageId) {
    return { envelope, parsedPacket, matched: false, eligible: false, messageId, messageKind, pattern, reason: 'FILTER_MESSAGE_ID' };
  }
  if (filter.commandType && pattern !== filter.commandType) {
    return { envelope, parsedPacket, matched: false, eligible: false, messageId, messageKind, pattern, reason: 'FILTER_COMMAND_TYPE' };
  }
  if (filter.eventType && pattern !== filter.eventType) {
    return { envelope, parsedPacket, matched: false, eligible: false, messageId, messageKind, pattern, reason: 'FILTER_EVENT_TYPE' };
  }

  if (!messageId || !pattern) {
    return {
      envelope,
      parsedPacket,
      matched: true,
      eligible: false,
      messageId,
      messageKind,
      pattern,
      reason: 'MISSING_MESSAGE_IDENTITY',
    };
  }

  if (messageKind === 'COMMAND') {
    const cmdContract = COMMAND_REGISTRY[pattern];
    if (!cmdContract) {
      return {
        envelope,
        parsedPacket,
        matched: true,
        eligible: false,
        messageId,
        messageKind,
        pattern,
        reason: `UNREGISTERED_COMMAND:${pattern}`,
      };
    }

    if (envelope?.expiresAt) {
      const expMs = new Date(envelope.expiresAt).getTime();
      if (Number.isFinite(expMs) && expMs <= now.getTime()) {
        return {
          envelope,
          parsedPacket,
          matched: true,
          eligible: false,
          messageId,
          messageKind,
          pattern,
          reason: 'COMMAND_EXPIRED',
        };
      }
    }

    return {
      envelope,
      parsedPacket,
      matched: true,
      eligible: true,
      messageId,
      messageKind,
      pattern,
      targetExchange: COMMAND_EXCHANGE,
      targetRoutingKey: cmdContract.routingKey,
    };
  }

  const domainContract = DOMAIN_EVENT_REGISTRY[pattern];
  const operationalContract = OPERATIONAL_EVENT_REGISTRY[pattern];
  const isProjectionKey = ACTIVE_PROJECTION_ROUTING_KEYS.has(pattern);

  if (!domainContract && !operationalContract && !isProjectionKey) {
    return {
      envelope,
      parsedPacket,
      matched: true,
      eligible: false,
      messageId,
      messageKind,
      pattern,
      reason: `UNREGISTERED_EVENT:${pattern}`,
    };
  }

  if (domainContract && domainContract.status === 'RESERVED' && !isProjectionKey) {
    return {
      envelope,
      parsedPacket,
      matched: true,
      eligible: false,
      messageId,
      messageKind,
      pattern,
      reason: `RESERVED_EVENT:${pattern}`,
    };
  }

  return {
    envelope,
    parsedPacket,
    matched: true,
    eligible: true,
    messageId,
    messageKind,
    pattern,
    targetExchange: TOPIC_EXCHANGE,
    targetRoutingKey: pattern,
  };
}

@Injectable()
export class DlqReplayService {
  private readonly logger = new Logger(DlqReplayService.name);

  constructor(@Optional() private readonly config?: ConfigService) {}

  async replay(options: DlqReplayOptions): Promise<DlqReplayResult> {
    const dryRun = options.dryRun !== false;
    const sourceQueue = options.sourceQueue || DLQ_QUEUE;
    const limit = Math.min(Math.max(Number(options.limit ?? 100), 1), 500);
    const reason = options.reason?.trim();
    const actorId = options.actorId?.trim();

    assertValidReplayTargetQueue(options.targetQueue);

    if (!dryRun) {
      if (!reason || reason.length < 10) {
        throw new Error('DLQ_REPLAY_REASON_REQUIRED: reason must be at least 10 characters when dryRun=false');
      }
      if (!actorId) {
        throw new Error('DLQ_REPLAY_ACTOR_REQUIRED: actorId is required when dryRun=false');
      }
    }

    const url = options.rabbitmqUrl || this.config?.get<string>('RABBITMQ_URL') || process.env.RABBITMQ_URL;
    if (!url) {
      throw new Error('RABBITMQ_URL is not configured for DLQ replay.');
    }

    const conn = await amqplib.connect(url);
    const ch = await conn.createConfirmChannel();
    const unroutableReturns = new Set<string>();
    ch.on('return', (retMsg) => {
      const attemptId = retMsg?.properties?.headers?.['x-dlq-replay-attempt'];
      if (typeof attemptId === 'string') {
        unroutableReturns.add(attemptId);
      }
    });

    const items: DlqInspectedItem[] = [];
    let matchedCount = 0;
    let eligibleCount = 0;
    let replayedCount = 0;
    let skippedCount = 0;

    try {
      const maxScan = Math.min(limit * 5, 1000);
      const now = new Date();

      for (let i = 0; i < maxScan; i++) {
        if (eligibleCount >= limit && !dryRun) {
          break;
        }
        const msg = await ch.get(sourceQueue, { noAck: false });
        if (!msg) {
          break;
        }

        const evalResult = evaluateDlqCandidate(
          msg.content,
          { messageId: msg.properties?.messageId, headers: msg.properties?.headers },
          options,
          now,
        );

        if (!evalResult.matched) {
          skippedCount++;
          items.push({
            messageId: evalResult.messageId,
            messageKind: evalResult.messageKind,
            pattern: evalResult.pattern,
            matched: false,
            eligible: false,
            action: 'SKIPPED_FILTER',
            reason: evalResult.reason,
          });
          continue;
        }

        matchedCount++;

        if (!evalResult.eligible) {
          skippedCount++;
          items.push({
            messageId: evalResult.messageId,
            messageKind: evalResult.messageKind,
            pattern: evalResult.pattern,
            matched: true,
            eligible: false,
            action: 'REJECTED_INVALID',
            reason: evalResult.reason,
          });
          continue;
        }

        eligibleCount++;
        const destQueue = options.targetQueue;
        const destExchange = destQueue ? '' : evalResult.targetExchange!;
        const destRoutingKey = destQueue || evalResult.targetRoutingKey!;

        if (dryRun) {
          items.push({
            messageId: evalResult.messageId,
            messageKind: evalResult.messageKind,
            pattern: evalResult.pattern,
            matched: true,
            eligible: true,
            action: 'WOULD_REPLAY',
            targetExchange: destExchange || '(default)',
            targetRoutingKey: destRoutingKey,
            targetQueue: destQueue,
          });
          continue;
        }

        const attemptId = `dlq-replay-${Date.now()}-${i}`;
        const nextHeaders = {
          ...(msg.properties?.headers || {}),
          'x-dlq-replayed-at': new Date().toISOString(),
          'x-dlq-replayed-by': actorId,
          'x-dlq-replay-reason': reason,
          'x-dlq-replay-attempt': attemptId,
        };

        try {
          if (destQueue) {
            ch.sendToQueue(destQueue, msg.content, {
              persistent: true,
              contentType: msg.properties?.contentType || 'application/json',
              messageId: evalResult.messageId || msg.properties?.messageId,
              correlationId: msg.properties?.correlationId,
              headers: nextHeaders,
            });
          } else {
            ch.publish(destExchange, destRoutingKey, msg.content, {
              mandatory: true,
              persistent: true,
              contentType: msg.properties?.contentType || 'application/json',
              messageId: evalResult.messageId || msg.properties?.messageId,
              correlationId: msg.properties?.correlationId,
              headers: nextHeaders,
            });
          }

          await ch.waitForConfirms();
          if (unroutableReturns.has(attemptId)) {
            unroutableReturns.delete(attemptId);
            skippedCount++;
            items.push({
              messageId: evalResult.messageId,
              messageKind: evalResult.messageKind,
              pattern: evalResult.pattern,
              matched: true,
              eligible: true,
              action: 'FAILED_PUBLISH',
              reason: 'NO_ROUTE_RETURNED',
              targetExchange: destExchange || '(default)',
              targetRoutingKey: destRoutingKey,
              targetQueue: destQueue,
            });
            continue;
          }

          ch.ack(msg);
          replayedCount++;
          items.push({
            messageId: evalResult.messageId,
            messageKind: evalResult.messageKind,
            pattern: evalResult.pattern,
            matched: true,
            eligible: true,
            action: 'REPLAYED',
            targetExchange: destExchange || '(default)',
            targetRoutingKey: destRoutingKey,
            targetQueue: destQueue,
          });
        } catch (err: any) {
          this.logger.error(`[DlqReplayService] Failed replaying ${evalResult.messageId}: ${err?.message || err}`);
          skippedCount++;
          items.push({
            messageId: evalResult.messageId,
            messageKind: evalResult.messageKind,
            pattern: evalResult.pattern,
            matched: true,
            eligible: true,
            action: 'FAILED_PUBLISH',
            reason: err?.message || 'CONFIRM_FAILED',
            targetExchange: destExchange || '(default)',
            targetRoutingKey: destRoutingKey,
            targetQueue: destQueue,
          });
        }
      }

      this.logger.log(
        `[DlqReplayService] sourceQueue=${sourceQueue} dryRun=${dryRun} actor=${actorId || 'inspect'} inspected=${items.length} replayed=${replayedCount} skipped=${skippedCount}`,
      );

      return {
        dryRun,
        sourceQueue,
        actorId,
        reason,
        inspectedCount: items.length,
        matchedCount,
        eligibleCount,
        replayedCount,
        skippedCount,
        items,
      };
    } finally {
      // Closing channel cleanly requeues any unacked (peeked / skipped / failed) messages intact.
      await ch.close().catch(() => undefined);
      await conn.close().catch(() => undefined);
    }
  }
}
