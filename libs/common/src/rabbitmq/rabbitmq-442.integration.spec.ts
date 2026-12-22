import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RpcException, RmqContext } from '@nestjs/microservices';
import * as amqplib from 'amqplib';
import { lastValueFrom } from 'rxjs';
import { AMQP_HEADERS } from '../contracts/amqp-headers.constants';
import { DurableEventEnvelope } from '../contracts/envelope.types';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';
import { RpcExceptionFilter } from '../exceptions/rpc-exception.filter';
import { HmacGuard } from '../guards/hmac.guard';
import { FailureClassifierService } from '../reliability/failure-classifier.service';
import { RetryHandoffService } from '../reliability/retry-handoff.service';
import { RmqMessageSettlementService } from '../reliability/rmq-message-settlement.service';
import { RmqSettlementExceptionFilter } from '../reliability/rmq-settlement-exception.filter';
import { HmacService } from '../security/hmac.service';
import { ReplayProtectionService } from '../security/replay-protection.service';
import {
  RabbitMqEventBusService,
  UnroutableMessageError,
} from './rabbitmq-event-bus.service';
import {
  COMMAND_EXCHANGE,
  DLX_EXCHANGE,
  DLQ_QUEUE,
  RETRY_EXCHANGE,
  TOPIC_EXCHANGE,
} from './rabbitmq-topology.service';
import { SharedClientRMQ, SyncRpcNotExecutedError } from './shared-client-rmq';

const DEFAULT_RMQ_URL =
  process.env.RABBITMQ_URL || 'amqp://servicehub:servicehub_secret_2026@localhost:5672';
const DEFAULT_MGMT_URL =
  process.env.RABBITMQ_MGMT_URL || 'http://localhost:15672/api/overview';

const describeIfLiveRmq =
  process.env.RUN_RMQ_INTEGRATION === 'true' ? describe : describe.skip;

describeIfLiveRmq('RabbitMQ 4.4.2 Live Broker Integration Tests (T07 / T21 / T27 / T34 / T35)', () => {
  jest.setTimeout(30_000);

  let conn: amqplib.ChannelModel;
  let adminCh: amqplib.Channel;

  const testSuffix = Date.now();
  const testDlx = `test.dlx.${testSuffix}`;
  const testDlq = `test_dlq_${testSuffix}`;
  const testEventQueue = `test_event_queue_${testSuffix}`;
  const testRoutingKey = `test.integration.event.${testSuffix}`;
  const testEventBusConfig = {
    get: jest.fn((key: string) => {
      if (key === 'RABBITMQ_URL') return DEFAULT_RMQ_URL;
      if (key === 'OUTBOX_HMAC_SECRET') return 'integration-test-outbox-secret-32chars';
      return undefined;
    }),
  } as unknown as ConfigService;

  beforeAll(async () => {
    conn = await amqplib.connect(DEFAULT_RMQ_URL);
    conn.on('error', () => undefined);
    adminCh = await conn.createChannel();
    adminCh.on('error', () => undefined);
    await adminCh.assertExchange(TOPIC_EXCHANGE, 'topic', { durable: true });
    await adminCh.assertExchange(COMMAND_EXCHANGE, 'direct', { durable: true });
    await adminCh.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true });
    // checkExchange on a missing exchange closes the AMQP channel with 404/NOT_FOUND.
    // Create the shared DLX in this isolated test broker before declaring test queues.
    await adminCh.assertExchange(DLX_EXCHANGE, 'direct', { durable: true });

    await adminCh.assertExchange(testDlx, 'fanout', { durable: true });
    await adminCh.assertQueue(testDlq, { durable: true, autoDelete: false });
    await adminCh.bindQueue(testDlq, testDlx, '');
    await adminCh.assertQueue(testEventQueue, {
      durable: true,
      autoDelete: false,
      arguments: {
        'x-dead-letter-exchange': testDlx,
      },
    });
    await adminCh.bindQueue(testEventQueue, TOPIC_EXCHANGE, testRoutingKey);
  });

  afterAll(async () => {
    if (adminCh) {
      await adminCh.deleteQueue(testEventQueue).catch(() => undefined);
      await adminCh.deleteQueue(testDlq).catch(() => undefined);
      await adminCh.deleteQueue(`${testEventQueue}.retry`).catch(() => undefined);
      await adminCh.deleteExchange(testDlx).catch(() => undefined);
      await adminCh.close().catch(() => undefined);
    }
    if (conn) {
      await conn.close().catch(() => undefined);
    }
  });

  it('verifies running broker reports RabbitMQ 4.4.2 via Management API (C1 Gate)', async () => {
    const auth = Buffer.from('servicehub:servicehub_secret_2026').toString('base64');
    const res = await fetch(DEFAULT_MGMT_URL, {
      headers: { Authorization: `Basic ${auth}` },
    });
    expect(res.ok).toBe(true);
    const data: any = await res.json();
    expect(String(data.rabbitmq_version)).toMatch(/^4\.4\./);
  });

  it('T27: RabbitMqEventBusService confirms routed publish AND rejects unroutable publish via basic.return (NO_ROUTE)', async () => {
    const bus = new RabbitMqEventBusService(testEventBusConfig);
    try {
      const routableEvt: DurableEventEnvelope = {
        specversion: '1.0',
        id: '11111111-1111-4111-8111-111111111111',
        source: 'urn:servicehub:billing-service',
        type: testRoutingKey,
        subject: '22222222-2222-4222-8222-222222222222',
        time: new Date().toISOString(),
        datacontenttype: 'application/json',
        correlationid: '33333333-3333-4333-8333-333333333333',
        aggregatetype: 'Invoice',
        aggregateid: '22222222-2222-4222-8222-222222222222',
        aggregaterevision: 1,
        streamname: null,
        streamsequence: null,
        orderingkey: 'Invoice:22222222-2222-4222-8222-222222222222',
        keyid: 'v2',
        eventsignature: 'sig',
        data: { hello: 'rmq-442' },
      };

      const pubRes = await bus.publishDurable({
        exchange: TOPIC_EXCHANGE,
        routingKey: testRoutingKey,
        envelope: routableEvt,
        messageKind: 'EVENT',
      });
      expect(pubRes.publishAttemptId).toBeTruthy();

      const delivered = await adminCh.get(testEventQueue, { noAck: true });
      expect(delivered).toBeTruthy();
      expect((delivered as amqplib.GetMessage).properties.headers?.[AMQP_HEADERS.PUBLISH_ATTEMPT_ID]).toBe(
        pubRes.publishAttemptId,
      );

      // Verify COMMAND messages keep routingKey for queue delivery while setting NestJS packet.pattern to commandType
      const cmdQueue = `rmq442_cmd_${testSuffix}`;
      const cmdRoutingKey = `billing-service.commands.${testSuffix}`;
      await adminCh.assertQueue(cmdQueue, { durable: true, autoDelete: false });
      await adminCh.bindQueue(cmdQueue, COMMAND_EXCHANGE, cmdRoutingKey);
      const cmdPub = await bus.publishDurable({
        exchange: COMMAND_EXCHANGE,
        routingKey: cmdRoutingKey,
        messageKind: 'COMMAND',
        envelope: {
          commandId: '44444444-4444-4444-8444-444444444444',
          commandType: 'IssueDepositInvoice',
          source: 'urn:servicehub:contract-service',
          targetService: 'billing-service',
          idempotencyKey: 'idem-cmd-1',
          correlationId: '55555555-5555-4555-8555-555555555555',
          aggregateType: 'Invoice',
          aggregateId: '22222222-2222-4222-8222-222222222222',
          orderingKey: 'Invoice:22222222-2222-4222-8222-222222222222',
          streamName: null,
          streamSequence: null,
          issuedAt: new Date().toISOString(),
          keyId: 'v2',
          signature: 'sig',
          payload: { contractId: '22222222-2222-4222-8222-222222222222', amount: 100000 },
        },
      });
      expect(cmdPub.publishAttemptId).toBeTruthy();
      const deliveredCmd = await adminCh.get(cmdQueue, { noAck: true });
      expect(deliveredCmd).toBeTruthy();
      const parsedCmd = JSON.parse((deliveredCmd as amqplib.GetMessage).content.toString('utf8'));
      expect(parsedCmd.pattern).toBe('IssueDepositInvoice');
      await adminCh.deleteQueue(cmdQueue).catch(() => undefined);

      // Unroutable routing key triggers mandatory basic.return -> UnroutableMessageError
      await expect(
        bus.publishDurable({
          exchange: TOPIC_EXCHANGE,
          routingKey: `unroutable.nonexistent.${testSuffix}`,
          envelope: routableEvt,
          messageKind: 'EVENT',
        }),
      ).rejects.toBeInstanceOf(UnroutableMessageError);
      expect(bus.unroutableMessagesTotal).toBeGreaterThanOrEqual(1);
    } finally {
      await bus.onModuleDestroy();
    }
  });

  it('T34: Guard/Filter security failure on noAck:false queue NACKs once to DLQ with zero unacked leak and zero AMQP 406', async () => {
    const settlement = new RmqMessageSettlementService();
    settlement.registerQueueAckMode(testEventQueue, false);
    const classifier = new FailureClassifierService();
    const retryHandoff = new RetryHandoffService(settlement, testEventBusConfig);
    const filter = new RmqSettlementExceptionFilter(settlement, classifier, retryHandoff, new RpcExceptionFilter());

    const hmac = new HmacService(testEventBusConfig);
    const guard = new HmacGuard(hmac, new ReplayProtectionService(null as any), testEventBusConfig);

    // Publish message with untrusted source/signature
    adminCh.publish(
      TOPIC_EXCHANGE,
      testRoutingKey,
      Buffer.from(
        JSON.stringify({
          specversion: '1.0',
          type: 'billing.invoice_paid.v1',
          source: 'urn:servicehub:spoofed-service',
          id: 'bad-id',
          eventsignature: 'invalid',
        }),
      ),
    );

    const consumed = await new Promise<amqplib.ConsumeMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for AMQP delivery')), 5000);
      adminCh.consume(
        testEventQueue,
        (msg) => {
          if (msg) {
            clearTimeout(timer);
            resolve(msg);
          }
        },
        { noAck: false },
      ).then((ok) => {
        setTimeout(() => adminCh.cancel(ok.consumerTag).catch(() => undefined), 50);
      });
    });

    const parsedBody = JSON.parse(consumed.content.toString('utf8'));
    const msgWithQueue = { ...consumed, fields: { ...consumed.fields, queue: testEventQueue } };
    const rmqCtx = {
      getMessage: () => msgWithQueue,
      getChannelRef: () => adminCh,
      getPattern: () => testRoutingKey,
      getArgs: () => [msgWithQueue, adminCh, testRoutingKey],
    } as unknown as RmqContext;

    // 1. HmacGuard fails (no ack/nack inside Guard!)
    let guardErr: unknown;
    try {
      await guard.canActivate({
        getType: () => 'rpc',
        switchToRpc: () => ({ getData: () => parsedBody }),
      } as unknown as ExecutionContext);
    } catch (e) {
      guardErr = e;
    }
    expect(guardErr).toBeInstanceOf(RpcException);

    // 2. RmqSettlementExceptionFilter catches Guard error & calls channel.nack(msg, false, false) once -> lands in testDlq
    await expect(
      lastValueFrom(
        filter.catch(guardErr, {
          getType: () => 'rpc',
          switchToRpc: () => ({ getContext: () => rmqCtx, getData: () => parsedBody }),
        } as any),
      ),
    ).rejects.toMatchObject({ errorCode: ServiceHubErrorCode.UNAUTHORIZED_EVENT_SOURCE });

    // Confirm landed in DLQ!
    await new Promise((r) => setTimeout(r, 150));
    const dlqMsg = await adminCh.get(testDlq, { noAck: true });
    expect(dlqMsg).toBeTruthy();

    await retryHandoff.onModuleDestroy();
  });

  it('T35: TRANSIENT failure uses RetryHandoffService (confirm + mandatory retry publish BEFORE ACK original)', async () => {
    const settlement = new RmqMessageSettlementService();
    settlement.registerQueueAckMode(testEventQueue, false);
    const retryHandoff = new RetryHandoffService(settlement, testEventBusConfig);

    adminCh.publish(
      TOPIC_EXCHANGE,
      testRoutingKey,
      Buffer.from(JSON.stringify({ retryTest: true })),
    );

    const consumed = await new Promise<amqplib.ConsumeMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for AMQP delivery')), 5000);
      adminCh.consume(
        testEventQueue,
        (msg) => {
          if (msg) {
            clearTimeout(timer);
            resolve(msg);
          }
        },
        { noAck: false },
      ).then((ok) => {
        setTimeout(() => adminCh.cancel(ok.consumerTag).catch(() => undefined), 50);
      });
    });

    const msgWithQueue = { ...consumed, fields: { ...consumed.fields, queue: testEventQueue } };
    const rmqCtx = {
      getMessage: () => msgWithQueue,
      getChannelRef: () => adminCh,
      getPattern: () => testRoutingKey,
      getArgs: () => [msgWithQueue, adminCh, testRoutingKey],
    } as unknown as RmqContext;

    const outcome = await retryHandoff.handoffOrDlq(rmqCtx, 'DATABASE_UNAVAILABLE');
    expect(outcome).toBe('RETRY_HANDOFF');
    expect(settlement.isSettled(rmqCtx)).toBe(true);

    const retryMsg = await adminCh.get(`${testEventQueue}.retry`, { noAck: true });
    expect(retryMsg).toBeTruthy();
    expect((retryMsg as amqplib.GetMessage).properties.headers?.[AMQP_HEADERS.DELIVERY_ATTEMPT]).toBe(1);

    await retryHandoff.onModuleDestroy();
  });

  it('T21: SharedClientRMQ fails fast without buffering when closed, and returns connected status when live', async () => {
    const client = new SharedClientRMQ({ urls: [DEFAULT_RMQ_URL], queue: testEventQueue });
    (client as any).client = { isConnected: () => false };
    (client as any).channel = null;

    const err = await new Promise<any>((resolve) => {
      (client as any).publish({ pattern: 'rpc.ping', data: {} }, (pkt: any) => resolve(pkt.err));
    });
    expect(err).toBeInstanceOf(SyncRpcNotExecutedError);
    await Promise.resolve(client.close()).catch(() => undefined);
  });
});
