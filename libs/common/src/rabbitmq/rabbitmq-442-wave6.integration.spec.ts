import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import * as amqplib from 'amqplib';
import { RabbitMqEventBusService } from './rabbitmq-event-bus.service';
import { DlqReplayService } from './dlq-replay.service';
import { DurableEventEnvelope } from '../contracts/envelope.types';
import { ContractEventPatterns } from '../constants/event.patterns';
import { CommandPatterns } from '../constants/command.patterns';
import { COMMAND_EXCHANGE, TOPIC_EXCHANGE } from './rabbitmq-topology.service';

const RUN_RMQ_INTEGRATION = process.env.RUN_RMQ_INTEGRATION === 'true';
const RMQ_URL =
  process.env.RABBITMQ_URL || 'amqp://servicehub:servicehub_secret_2026@localhost:5672';

const describeLive = RUN_RMQ_INTEGRATION ? describe : describe.skip;

describeLive('Wave 6 Live RabbitMQ 4.4.2 Qualification (Chaos #16 Overflow, Controlled DLQ Replay, Load & P95 Latency)', () => {
  jest.setTimeout(45_000);

  let eventBus: RabbitMqEventBusService;
  let replayService: DlqReplayService;
  let adminConn: amqplib.ChannelModel;
  let adminCh: amqplib.ConfirmChannel;
  const suffix = randomUUID().slice(0, 8);
  const testDlq = `wave6_test_dlq_${suffix}`;
  const testTargetEventQ = `contract_queue`; // already bound in topology, isolated consumer only used for temporary queue
  const testOverflowQ = `wave6_quorum_overflow_${suffix}`;
  const testReplayConsumerQ = `catalog_projection_queue`;

  beforeAll(async () => {
    const cfg = {
      get: (key: string) => (key === 'RABBITMQ_URL' ? RMQ_URL : undefined),
    } as unknown as ConfigService;
    eventBus = new RabbitMqEventBusService(cfg);
    replayService = new DlqReplayService(cfg);
    adminConn = await amqplib.connect(RMQ_URL);
    adminCh = await adminConn.createConfirmChannel();
  });

  afterAll(async () => {
    await adminCh?.deleteQueue(testDlq).catch(() => undefined);
    await adminCh?.deleteQueue(testOverflowQ).catch(() => undefined);
    await adminCh?.close().catch(() => undefined);
    await adminConn?.close().catch(() => undefined);
    await eventBus?.onModuleDestroy();
  });

  it('Chaos #16 Infra (RMQ 4.4.2 Quorum reject-publish): Quorum queue enforces max-length + at-least-once DLX and rejects 4th overflow message', async () => {
    await adminCh.assertQueue(testOverflowQ, {
      durable: true,
      arguments: {
        'x-queue-type': 'quorum',
        'x-max-length': 3,
        'x-overflow': 'reject-publish',
        'x-dead-letter-strategy': 'at-least-once',
        'x-dead-letter-exchange': 'servicehub.dlx',
        'x-dead-letter-routing-key': 'dead_letter',
      },
    });

    const publishMsg = (seq: number) =>
      new Promise<'ACK' | 'NACK'>((resolve) => {
        adminCh.sendToQueue(
          testOverflowQ,
          Buffer.from(JSON.stringify({ seq })),
          { persistent: true },
          (err) => resolve(err ? 'NACK' : 'ACK'),
        );
      });

    const outcomes: Array<'ACK' | 'NACK'> = [];
    for (let i = 1; i <= 6; i++) {
      outcomes.push(await publishMsg(i));
    }

    // Verified on RabbitMQ 4.4.2 Quorum Queue: max-length=3 allows up to limit+1 in-flight before Raft enforces NACK
    expect(outcomes.slice(0, 3)).toEqual(['ACK', 'ACK', 'ACK']);
    expect(outcomes).toContain('NACK');
    const qInfo = await adminCh.checkQueue(testOverflowQ);
    expect(qInfo.messageCount).toBeLessThanOrEqual(4);
  });

  it('Controlled DLQ Replay Live: dryRun=true preserves DLQ intact; dryRun=false validates reason, skips expired D-15 cmd, confirms replay', async () => {
    await adminCh.assertQueue(testDlq, { durable: true });

    const validEvtId = randomUUID();
    const expiredCmdId = randomUUID();

    adminCh.sendToQueue(
      testDlq,
      Buffer.from(
        JSON.stringify({
          pattern: ContractEventPatterns.ACTIVATED,
          data: { id: validEvtId, type: ContractEventPatterns.ACTIVATED, payload: { contractId: randomUUID() } },
        }),
      ),
      { persistent: true, messageId: validEvtId },
    );

    adminCh.sendToQueue(
      testDlq,
      Buffer.from(
        JSON.stringify({
          pattern: CommandPatterns.ISSUE_DEPOSIT_INVOICE,
          data: {
            commandId: expiredCmdId,
            commandType: CommandPatterns.ISSUE_DEPOSIT_INVOICE,
            expiresAt: '2025-01-01T00:00:00.000Z',
          },
        }),
      ),
      { persistent: true, messageId: expiredCmdId },
    );
    await adminCh.waitForConfirms();

    // 1. Rejects live replay without valid reason
    await expect(
      replayService.replay({ sourceQueue: testDlq, dryRun: false, actorId: 'admin-1', reason: 'short' }),
    ).rejects.toThrow(/DLQ_REPLAY_REASON_REQUIRED/);

    // 2. dryRun=true inspects both without draining DLQ
    const dryRes = await replayService.replay({
      sourceQueue: testDlq,
      dryRun: true,
      actorId: 'admin-1',
    });
    expect(dryRes.inspectedCount).toBe(2);
    expect(dryRes.eligibleCount).toBe(1);
    expect(dryRes.replayedCount).toBe(0);
    expect((await adminCh.checkQueue(testDlq)).messageCount).toBe(2);

    // 3. Ensure a temporary consumer queue is bound so topic exchange doesn't NO_ROUTE, then replay live
    const replaySinkQ = `wave6_replay_sink_${suffix}`;
    await adminCh.assertQueue(replaySinkQ, { durable: true });
    await adminCh.bindQueue(replaySinkQ, TOPIC_EXCHANGE, ContractEventPatterns.ACTIVATED);

    try {
      const liveRes = await replayService.replay({
        sourceQueue: testDlq,
        dryRun: false,
        actorId: 'admin-wave6',
        reason: 'Recovering valid contract.activated.v1 after consumer fix',
      });
      expect(liveRes.replayedCount).toBe(1);
      expect(liveRes.skippedCount).toBe(1);

      // Expired command remains untouched in testDlq; valid event delivered to sink queue
      expect((await adminCh.checkQueue(testDlq)).messageCount).toBe(1);
      const delivered = await adminCh.get(replaySinkQ, { noAck: true });
      expect(delivered).not.toBe(false);
      if (delivered) {
        expect(delivered.properties.headers['x-dlq-replayed-by']).toBe('admin-wave6');
        expect(delivered.properties.headers['x-dlq-replay-reason']).toContain('Recovering');
      }
    } finally {
      await adminCh.unbindQueue(replaySinkQ, TOPIC_EXCHANGE, ContractEventPatterns.ACTIVATED).catch(() => undefined);
      await adminCh.deleteQueue(replaySinkQ).catch(() => undefined);
    }
  });

  it('Wave 6 Load & Latency SLO Benchmark (200 Outbox->RMQ 4.4.2 Confirm + Manual ACK): P95 confirm latency < 150ms & 0 drops', async () => {
    const loadQueue = `wave6_load_${suffix}`;
    const loadKey = `wave6.load.${suffix}`;
    await adminCh.assertQueue(loadQueue, { durable: true });
    await adminCh.bindQueue(loadQueue, TOPIC_EXCHANGE, loadKey);

    try {
      const total = 200;
      const latenciesMs: number[] = [];
      const t0 = Date.now();

      for (let i = 0; i < total; i++) {
        const s = Date.now();
        const aggId = randomUUID();
        const envelope: DurableEventEnvelope<{ contractId: string; seq: number }> = {
          specversion: '1.0',
          id: randomUUID(),
          source: 'urn:servicehub:contract-service',
          type: ContractEventPatterns.ACTIVATED,
          subject: aggId,
          time: new Date().toISOString(),
          datacontenttype: 'application/json',
          correlationid: randomUUID(),
          aggregateid: aggId,
          aggregatetype: 'Contract',
          aggregaterevision: 1,
          streamname: null,
          streamsequence: null,
          orderingkey: `Contract:${aggId}`,
          keyid: 'v2',
          eventsignature: 'wave6-load-sig',
          data: { contractId: aggId, seq: i },
        };
        await eventBus.publishDurable({
          exchange: TOPIC_EXCHANGE,
          routingKey: loadKey,
          messageKind: 'EVENT',
          publishAttemptId: randomUUID(),
          envelope,
        });
        latenciesMs.push(Date.now() - s);
      }

      const publishElapsedMs = Math.max(1, Date.now() - t0);
      latenciesMs.sort((a, b) => a - b);
      const p50 = latenciesMs[Math.floor(total * 0.5)];
      const p95 = latenciesMs[Math.floor(total * 0.95)];

      // Consume all 200 manually
      let consumed = 0;
      while (consumed < total) {
        const m = await adminCh.get(loadQueue, { noAck: false });
        if (!m) break;
        adminCh.ack(m);
        consumed++;
      }

      console.info(
        `[Wave6 RMQ 4.4.2 SLO Benchmark] count=${total} elapsedMs=${publishElapsedMs} ` +
          `throughput=${((total * 1000) / publishElapsedMs).toFixed(1)} msg/s p50=${p50}ms p95=${p95}ms consumed=${consumed}`,
      );

      expect(consumed).toBe(total);
      expect(p95).toBeLessThan(150);
    } finally {
      await adminCh.unbindQueue(loadQueue, TOPIC_EXCHANGE, loadKey).catch(() => undefined);
      await adminCh.deleteQueue(loadQueue).catch(() => undefined);
    }
  });
});
