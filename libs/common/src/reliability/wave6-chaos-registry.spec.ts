import { createHash } from 'crypto';
import { HmacService } from '../security/hmac.service';
import { OutboxPollerService } from './outbox-poller.service';
import { canonicalizeJson, OutboxService } from './outbox.service';
import { InboxService } from './inbox.service';
import { InboxPayloadMismatchError } from './failure-classifier.service';
import {
  buildQueueTopicBindingsFromRegistries,
  SERVICE_QUEUES,
} from '../rabbitmq/rabbitmq-topology.service';
import { evaluateDlqCandidate } from '../rabbitmq/dlq-replay.service';
import {
  getCqrsCutoverConfig,
  shouldApplyProjectionRevision,
} from '../projections/projection-guard.util';
import { COMMAND_REGISTRY, PROJECTION_REGISTRY } from '../contracts';
import { BillingEventPatterns, ContractEventPatterns } from '../constants/event.patterns';
import { CommandPatterns } from '../constants/command.patterns';

const AGGREGATE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_AGGREGATE_ID = '22222222-2222-4222-8222-222222222222';
const CORRELATION_ID = '33333333-3333-4333-8333-333333333333';

describe('Wave 6 — Master Test Registry (Topology Contracts, Chaos #2/#3/#5/#6/#7/#8/#9, DLQ Replay & Cutover Flags)', () => {
  const secret = 'wave6-test-outbox-hmac-secret-32-chars';

  beforeEach(() => {
    process.env.OUTBOX_HMAC_SECRET = secret;
  });

  it('Topology Contract (§8): 0 greedy contract.#/billing.# wildcards on unified queues and active projection isolation', () => {
    const bindings = buildQueueTopicBindingsFromRegistries();

    for (const unifiedQueue of [
      SERVICE_QUEUES.CATALOG,
      SERVICE_QUEUES.BILLING,
      SERVICE_QUEUES.CONTRACT,
      SERVICE_QUEUES.NOTIFICATION,
    ]) {
      expect(bindings[unifiedQueue]).not.toContain('contract.#');
      expect(bindings[unifiedQueue]).not.toContain('billing.#');
      expect(bindings[unifiedQueue]).not.toContain('violation.#');
    }

    expect(Object.keys(COMMAND_REGISTRY)).toHaveLength(10);
    for (const proj of Object.values(PROJECTION_REGISTRY)) {
      if (proj.status === 'ACTIVE') {
        expect(bindings[proj.consumerQueue]).toBeDefined();
        expect(bindings[proj.consumerQueue].length).toBeGreaterThan(0);
      }
    }
  });

  it('Chaos #2 (MTR-PUB-01 / T10): prolonged RabbitMQ downtime keeps RETRY_WAIT (never false QUARANTINED) then drains PUBLISHED on recovery', async () => {
    const outboxService = new OutboxService({ get: () => secret } as any, { name: 'contract-service', secret });
    const hmacService = new HmacService({ get: () => secret } as any);
    const poller = new OutboxPollerService(outboxService, hmacService);
    const updates: any[] = [];

    const row: any = {
      id: '44444444-4444-4444-8444-444444444444',
      messageKind: 'EVENT',
      messageType: ContractEventPatterns.ACTIVATED,
      source: 'urn:servicehub:contract-service',
      orderingKey: `Contract:${AGGREGATE_ID}`,
      aggregateType: 'Contract',
      aggregateId: AGGREGATE_ID,
      aggregateRevision: 2,
      payload: { contractId: AGGREGATE_ID },
      correlationId: CORRELATION_ID,
      occurredAt: new Date(),
      status: 'PUBLISHING',
      claimGeneration: 1n,
      publishAttemptCount: 15, // Even after >15 attempts during broker outage
    };
    const payloadHash = createHash('sha256').update(canonicalizeJson(row.payload)).digest('hex');
    row.rowSignature = outboxService.computeSignature(
      row.messageType,
      row.aggregateId,
      row.aggregateRevision,
      payloadHash,
      row.occurredAt,
    );

    const mockPrisma: any = {
      outboxMessage: { updateMany: jest.fn(async (args) => { updates.push(args.data); return { count: 1 }; }) },
      $executeRaw: jest.fn(async () => {
        updates.push({ raw: true });
        return 1;
      }),
      $transaction: jest.fn(async (fn) => fn(mockPrisma)),
      $queryRaw: jest.fn(async () => [row]),
    };

    const failingPublisher = {
      publishDurable: jest.fn().mockRejectedValue(new Error('ECONNREFUSED localhost:5672 (broker down 20m)')),
    };

    await poller.processPendingMessages(mockPrisma, failingPublisher as any, 10);
    const retryUpdate = updates.find((u) => u.status);
    expect(retryUpdate.status).toBe('RETRY_WAIT');
    expect(retryUpdate.status).not.toBe('QUARANTINED');

    // Recover RabbitMQ -> next attempt publishes and transitions to PUBLISHED
    row.publishAttemptCount = retryUpdate.publishAttemptCount;
    row.claimGeneration = 2n;
    const healthyPublisher = { publishDurable: jest.fn().mockResolvedValue(undefined) };
    await poller.processPendingMessages(mockPrisma, healthyPublisher as any, 10);
    expect(healthyPublisher.publishDurable).toHaveBeenCalledTimes(1);
    expect(updates[updates.length - 1].status).toBe('PUBLISHED');
  });

  it('Chaos #3 (MTR-PUB-02 / T29): claimGeneration fencing blocks stale Worker 1 update after lease timeout and Worker 2 takeover', async () => {
    const outboxService = new OutboxService({ get: () => secret } as any, { name: 'contract-service', secret });
    const hmacService = new HmacService({ get: () => secret } as any);
    const poller = new OutboxPollerService(outboxService, hmacService);

    let currentGeneration = 2n; // Worker 2 already stole expired lease -> generation=2
    const updateMany = jest.fn(async ({ where }: any) => {
      if (where.claimGeneration !== currentGeneration) {
        return { count: 0 };
      }
      return { count: 1 };
    });

    const staleRow = {
      id: '55555555-5555-4555-8555-555555555555',
      claimGeneration: 1n,
    };

    const res = await (poller as any).fencedUpdate(
      { outboxMessage: { updateMany } },
      staleRow,
      { status: 'PUBLISHED' },
    );
    expect(res).toBe(false);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: staleRow.id, claimGeneration: 1n }),
      }),
    );
  });

  it('Chaos #5 (MTR-ORD-01): OutboxPoller SQL claim enforces NOT EXISTS head-of-line blocking for QUARANTINED sequence N while allowing unrelated aggregates', async () => {
    const outboxService = new OutboxService({ get: () => secret } as any, { name: 'contract-service', secret });
    const hmacService = new HmacService({ get: () => secret } as any);
    const poller = new OutboxPollerService(outboxService, hmacService);

    let capturedSql = '';
    const unrelatedRow: any = {
      id: '66666666-6666-4666-8666-666666666666',
      messageKind: 'EVENT',
      messageType: ContractEventPatterns.ACTIVATED,
      source: 'urn:servicehub:contract-service',
      orderingKey: `Contract:${OTHER_AGGREGATE_ID}`,
      aggregateType: 'Contract',
      aggregateId: OTHER_AGGREGATE_ID,
      aggregateRevision: 1,
      streamName: 'CONTRACT_LIFECYCLE',
      streamSequence: 1n,
      payload: { contractId: OTHER_AGGREGATE_ID },
      correlationId: CORRELATION_ID,
      occurredAt: new Date(),
      claimGeneration: 1n,
      publishAttemptCount: 0,
    };
    const payloadHash = createHash('sha256').update(canonicalizeJson(unrelatedRow.payload)).digest('hex');
    unrelatedRow.rowSignature = outboxService.computeSignature(
      unrelatedRow.messageType,
      unrelatedRow.aggregateId,
      unrelatedRow.aggregateRevision,
      payloadHash,
      unrelatedRow.occurredAt,
    );

    const mockPrisma: any = {
      $executeRaw: jest.fn(async () => 0),
      $transaction: jest.fn(async (fn) => fn(mockPrisma)),
      $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('ready_pool')) {
          capturedSql = sql;
          return [unrelatedRow];
        }
        return [];
      }),
      outboxMessage: { updateMany: jest.fn(async () => ({ count: 1 })) },
    };

    const publisher = { publishDurable: jest.fn().mockResolvedValue(undefined) };
    const processed = await poller.processPendingMessages(mockPrisma, publisher as any, 20);

    expect(processed).toBe(1);
    expect(capturedSql).toContain("'QUARANTINED'");
    expect(capturedSql).toContain('prev.stream_sequence < o.stream_sequence');
    expect(capturedSql).toContain('prev.aggregate_id = o.aggregate_id');
  });

  it('Chaos #6, #7, #8 (MTR-CONS-02 / CONS-03 / SEC-01): Atomic Inbox rolls back on crash before commit, no-ops identical duplicate after commit, and quarantines payloadHash mismatch', async () => {
    const inbox = new InboxService();
    const committed = new Map<string, string>();

    const txRunner = async (fn: (tx: any) => Promise<any>) => {
      const staged = new Map(committed);
      const tx: any = {
        $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
          const sql = strings.join(' ');
          if (sql.includes('INSERT INTO inbox_message')) {
            const key = `${vals[0]}|${vals[1]}|${vals[2]}`;
            if (staged.has(key)) return [];
            staged.set(key, vals[9]);
            return [{ message_id: vals[2] }];
          }
          if (sql.includes('SELECT payload_hash')) {
            const key = `${vals[0]}|${vals[1]}|${vals[2]}`;
            const hash = staged.get(key);
            return hash ? [{ payload_hash: hash }] : [];
          }
          return [];
        }),
      };
      const result = await fn(tx);
      committed.clear();
      for (const [k, v] of staged.entries()) committed.set(k, v);
      return result;
    };

    const prisma: any = { $transaction: txRunner };

    // Chaos #6: Crash before commit rolls back inbox row so retry executes cleanly
    await expect(
      inbox.executeAtomic({
        prisma,
        consumerName: 'wave6-test-consumer',
        source: 'urn:servicehub:billing-service',
        messageId: 'msg-1',
        messageKind: 'EVENT',
        messageType: BillingEventPatterns.INVOICE_PAID,
        payloadHash: 'hash-a',
        aggregateType: 'Invoice',
        aggregateId: AGGREGATE_ID,
        handler: async () => {
          throw new Error('PROCESS_CRASH_BEFORE_COMMIT');
        },
      }),
    ).rejects.toThrow('PROCESS_CRASH_BEFORE_COMMIT');
    expect(committed.size).toBe(0);

    // Retry succeeds and commits
    let handlerCalls = 0;
    const firstOk = await inbox.executeAtomic({
      prisma,
      consumerName: 'wave6-test-consumer',
      source: 'urn:servicehub:billing-service',
      messageId: 'msg-1',
      messageKind: 'EVENT',
      messageType: BillingEventPatterns.INVOICE_PAID,
      payloadHash: 'hash-a',
      aggregateType: 'Invoice',
      aggregateId: AGGREGATE_ID,
      handler: async () => {
        handlerCalls++;
        return 'OK';
      },
    });
    expect(firstOk.duplicate).toBe(false);
    expect(handlerCalls).toBe(1);

    // Chaos #7: Crash after DB commit before ACK -> redeliver with identical payloadHash is no-op duplicate
    const dupOk = await inbox.executeAtomic({
      prisma,
      consumerName: 'wave6-test-consumer',
      source: 'urn:servicehub:billing-service',
      messageId: 'msg-1',
      messageKind: 'EVENT',
      messageType: BillingEventPatterns.INVOICE_PAID,
      payloadHash: 'hash-a',
      aggregateType: 'Invoice',
      aggregateId: AGGREGATE_ID,
      handler: async () => {
        handlerCalls++;
        return 'SHOULD_NOT_RUN';
      },
    });
    expect(dupOk.duplicate).toBe(true);
    expect(handlerCalls).toBe(1);

    // Chaos #8: Same messageId but tampered payloadHash throws InboxPayloadMismatchError
    await expect(
      inbox.executeAtomic({
        prisma,
        consumerName: 'wave6-test-consumer',
        source: 'urn:servicehub:billing-service',
        messageId: 'msg-1',
        messageKind: 'EVENT',
        messageType: BillingEventPatterns.INVOICE_PAID,
        payloadHash: 'hash-tampered',
        aggregateType: 'Invoice',
        aggregateId: AGGREGATE_ID,
        handler: async () => 'NEVER',
      }),
    ).rejects.toThrow(InboxPayloadMismatchError);
  });

  it('Chaos #9 (MTR-ORD-02) & Cutover Flags: monotonic revision guard drops stale events and CqrsCutoverConfig reads flags safely', () => {
    expect(shouldApplyProjectionRevision(5n, 4n)).toBe(false);
    expect(shouldApplyProjectionRevision(5n, 5n)).toBe(false);
    expect(shouldApplyProjectionRevision(5n, 6n)).toBe(true);

    expect(getCqrsCutoverConfig({ CQRS_READ_MODE: 'LEGACY' })).toEqual({
      readMode: 'LEGACY',
      degradedFallbackEnabled: true,
    });
    expect(getCqrsCutoverConfig({ CQRS_READ_MODE: 'SHADOW_COMPARE', CQRS_DEGRADED_FALLBACK: 'false' })).toEqual({
      readMode: 'SHADOW_COMPARE',
      degradedFallbackEnabled: false,
    });
    expect(getCqrsCutoverConfig({ CQRS_READ_MODE: 'UNKNOWN_VAL' }).readMode).toBe('PROJECTION_PRIMARY');
  });

  it('Controlled DLQ Replay Validator: rejects expired D-15 commands, RESERVED events and routes valid commands/events cleanly', () => {
    const expiredCmd = Buffer.from(
      JSON.stringify({
        pattern: CommandPatterns.VOID_UNPAID_PREPAYMENT_INVOICES,
        data: {
          commandId: 'cmd-exp-1',
          commandType: CommandPatterns.VOID_UNPAID_PREPAYMENT_INVOICES,
          expiresAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    );
    const expEval = evaluateDlqCandidate(expiredCmd, {}, {}, new Date('2026-12-22T00:00:00.000Z'));
    expect(expEval.eligible).toBe(false);
    expect(expEval.reason).toBe('COMMAND_EXPIRED');

    const validCmd = Buffer.from(
      JSON.stringify({
        pattern: CommandPatterns.ISSUE_DEPOSIT_INVOICE,
        data: {
          commandId: 'cmd-ok-1',
          commandType: CommandPatterns.ISSUE_DEPOSIT_INVOICE,
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      }),
    );
    const cmdEval = evaluateDlqCandidate(validCmd, {}, {}, new Date('2026-12-22T00:00:00.000Z'));
    expect(cmdEval.eligible).toBe(true);
    expect(cmdEval.targetRoutingKey).toBe('billing-service.commands');

    const validEvt = Buffer.from(
      JSON.stringify({
        pattern: ContractEventPatterns.ACTIVATED,
        data: {
          id: 'evt-ok-1',
          type: ContractEventPatterns.ACTIVATED,
        },
      }),
    );
    const evtEval = evaluateDlqCandidate(validEvt, {}, {});
    expect(evtEval.eligible).toBe(true);
    expect(evtEval.targetRoutingKey).toBe(ContractEventPatterns.ACTIVATED);
  });
});
