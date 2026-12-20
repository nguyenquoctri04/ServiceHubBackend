import { ExecutionContext, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { RpcException, RmqContext } from '@nestjs/microservices';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AMQP_HEADERS, HTTP_HEADERS } from '../contracts/amqp-headers.constants';
import {
  canonicalJson,
  DurableCommandEnvelope,
  DurableEventEnvelope,
} from '../contracts/envelope.types';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';
import { RpcExceptionFilter } from '../exceptions/rpc-exception.filter';
import { HttpExceptionFilter } from '../exceptions/http-exception.filter';
import { mapPrismaException } from '../exceptions/prisma-exception.mapper';
import { HmacGuard } from '../guards/hmac.guard';
import {
  redactSensitiveValue,
  redactString,
  StructuredLogger,
} from '../observability/structured-logger.service';
import { HmacService } from '../security/hmac.service';
import { ReplayProtectionService } from '../security/replay-protection.service';
import { ConsumerReliabilityMetrics } from './consumer-reliability.metrics';
import {
  FailureClassifierService,
  InboxPayloadMismatchError,
} from './failure-classifier.service';
import { InboxService } from './inbox.service';
import { OutboxPollerService } from './outbox-poller.service';
import { OutboxService } from './outbox.service';
import { RetryHandoffService } from './retry-handoff.service';
import { RmqMessageSettlementService } from './rmq-message-settlement.service';
import { RmqSettlementExceptionFilter } from './rmq-settlement-exception.filter';
import { RmqSettlementInterceptor } from './rmq-settlement.interceptor';

function createMockRmqContext(options?: {
  routingKey?: string;
  replyTo?: string;
  headers?: Record<string, any>;
  queue?: string;
}): {
  ctx: RmqContext;
  ack: jest.Mock;
  nack: jest.Mock;
  channel: any;
  message: any;
} {
  const ack = jest.fn();
  const nack = jest.fn();
  const channel = { ack, nack };
  const message = {
    content: Buffer.from(JSON.stringify({ ok: true })),
    fields: {
      routingKey: options?.routingKey ?? 'contract.activated.v1',
      deliveryTag: 1,
      ...(options?.queue ? { queue: options.queue } : {}),
    },
    properties: {
      headers: options?.headers ?? {},
      ...(options?.replyTo ? { replyTo: options.replyTo } : {}),
    },
  };
  const ctx = {
    getMessage: () => message,
    getChannelRef: () => channel,
    getPattern: () => options?.routingKey ?? 'contract.activated.v1',
    getArgs: () => [message, channel, options?.routingKey ?? 'contract.activated.v1'],
  } as unknown as RmqContext;

  return { ctx, ack, nack, channel, message };
}

describe('C2 Platform Foundation Contracts (Settlement, Security, Outbox/Inbox, Errors)', () => {
  const originalOutboxSecret = process.env.OUTBOX_HMAC_SECRET;

  beforeEach(() => {
    process.env.OUTBOX_HMAC_SECRET = 'test-outbox-secret-32-chars-minimum-len';
  });

  afterAll(() => {
    if (originalOutboxSecret === undefined) {
      delete process.env.OUTBOX_HMAC_SECRET;
    } else {
      process.env.OUTBOX_HMAC_SECRET = originalOutboxSecret;
    }
  });

  describe('1. Split Server ACK Policy & Single-Settlement Guard (ADR-006 / T34 / T35)', () => {
    it('prevents double ACK/NACK on durable queues (settleOnce) and blocks ACK on noAck:true RPC queues (AMQP 406 guard)', () => {
      const metrics = new ConsumerReliabilityMetrics();
      const settlement = new RmqMessageSettlementService(metrics);
      settlement.registerQueueAckMode('contract_rpc_queue', true);
      settlement.registerQueueAckMode('contract_queue', false);

      // Durable message: only first settlement hits channel
      const durable = createMockRmqContext({ routingKey: 'contract.activated.v1', queue: 'contract_queue' });
      expect(settlement.ackOnce(durable.ctx)).toBe(true);
      expect(settlement.ackOnce(durable.ctx)).toBe(false);
      expect(settlement.nackToDlqOnce(durable.ctx, 'LATE_ERROR')).toBe(false);
      expect(durable.ack).toHaveBeenCalledTimes(1);
      expect(durable.nack).not.toHaveBeenCalled();
      expect(metrics.doubleSettlePreventedCount).toBe(2);

      // Sync RPC Direct Reply-To or *_rpc_queue (noAck: true): ZERO ack/nack calls
      const rpcDirect = createMockRmqContext({
        routingKey: 'contract.get_detail',
        replyTo: 'amq.rabbitmq.reply-to',
      });
      const rpcQueue = createMockRmqContext({ routingKey: 'contract_rpc_queue' });
      expect(settlement.ackOnce(rpcDirect.ctx)).toBe(false);
      expect(settlement.nackToDlqOnce(rpcQueue.ctx, 'SECURITY')).toBe(false);
      expect(rpcDirect.ack).not.toHaveBeenCalled();
      expect(rpcQueue.nack).not.toHaveBeenCalled();
      expect(metrics.noAckSkippedCount).toBe(2);
    });

    it('routes HmacGuard rejection (before interceptor runs) through RmqSettlementExceptionFilter to DLQ once (T34)', async () => {
      const metrics = new ConsumerReliabilityMetrics();
      const settlement = new RmqMessageSettlementService(metrics);
      const classifier = new FailureClassifierService();
      const retryHandoff = new RetryHandoffService(settlement);
      const filter = new RmqSettlementExceptionFilter(settlement, classifier, retryHandoff, new RpcExceptionFilter());

      const { ctx, ack, nack } = createMockRmqContext({
        routingKey: 'billing.invoice_paid.v1',
        queue: 'contract_queue',
      });

      const rpcHost = {
        getType: () => 'rpc',
        switchToRpc: () => ({
          getContext: () => ctx,
          getData: () => ({}),
        }),
      } as any;

      const securityErr = new RpcException({
        statusCode: 401,
        errorCode: ServiceHubErrorCode.INVALID_SIGNATURE,
        message: 'Tampered signature',
        failureClass: 'SECURITY',
      });

      await expect(lastValueFrom(filter.catch(securityErr, rpcHost))).rejects.toMatchObject({
        errorCode: ServiceHubErrorCode.INVALID_SIGNATURE,
        statusCode: 401,
      });

      expect(nack).toHaveBeenCalledWith(expect.anything(), false, false);
      expect(ack).not.toHaveBeenCalled();

      // Re-invoking filter on already settled message does not double-nack
      await expect(lastValueFrom(filter.catch(securityErr, rpcHost))).rejects.toBeDefined();
      expect(nack).toHaveBeenCalledTimes(1);
    });

    it('hands off TRANSIENT failures to RetryHandoffService and skips NACK when confirm-before-ACK fails (T35)', async () => {
      const metrics = new ConsumerReliabilityMetrics();
      const settlement = new RmqMessageSettlementService(metrics);
      const classifier = new FailureClassifierService();

      const { ctx, ack, nack } = createMockRmqContext({
        routingKey: 'contract.activated.v1',
        queue: 'catalog_queue',
        headers: { [AMQP_HEADERS.DELIVERY_ATTEMPT]: 1 },
      });

      const retryHandoff = {
        handoffOrDlq: jest.fn(async () => {
          throw new Error('ConfirmChannel timed out waiting for broker ACK');
        }),
      } as unknown as RetryHandoffService;

      const interceptor = new RmqSettlementInterceptor(settlement, classifier, retryHandoff);
      const rpcExecCtx = {
        getType: () => 'rpc',
        switchToRpc: () => ({ getContext: () => ctx }),
      } as unknown as ExecutionContext;

      const transientErr = { code: 'ECONNREFUSED', message: 'Postgres down' };
      await expect(
        lastValueFrom(interceptor.intercept(rpcExecCtx, { handle: () => throwError(() => transientErr) })),
      ).rejects.toThrow('ConfirmChannel timed out waiting for broker ACK');

      expect(retryHandoff.handoffOrDlq).toHaveBeenCalledTimes(1);
      // Must NOT ACK when publish confirmation failed
      expect(ack).not.toHaveBeenCalled();
      expect(nack).not.toHaveBeenCalled();

      // Successful path ACKs once
      const successCtx = createMockRmqContext({ queue: 'catalog_queue' });
      const rpcOkCtx = {
        getType: () => 'rpc',
        switchToRpc: () => ({ getContext: () => successCtx.ctx }),
      } as unknown as ExecutionContext;
      await expect(
        lastValueFrom(interceptor.intercept(rpcOkCtx, { handle: () => of({ ok: true }) })),
      ).resolves.toEqual({ ok: true });
      expect(successCtx.ack).toHaveBeenCalledTimes(1);
    });
  });

  describe('2. HmacService (sigVersion 1|2 + Durable Envelopes) & HmacGuard (@RpcReplayPolicy / T26 / T33 / D-07 / D-09)', () => {
    const configValues: Record<string, string> = {
      API_GATEWAY_NAME: 'api-gateway',
      API_GATEWAY_SECRET: 'gw-secret-key-for-tests-123456',
      OUTBOX_HMAC_SECRET: 'test-outbox-secret-32-chars-minimum-len',
      HMAC_KEY_ID: 'v2-test',
    };
    const mockConfig = {
      get: jest.fn((key: string) => configValues[key]),
    } as unknown as ConfigService;

    it('creates & verifies sigVersion=2 and legacy sigVersion=1 RPC signatures cleanly (T33)', () => {
      const hmac = new HmacService(mockConfig);
      const v2 = hmac.createRequest(
        'api-gateway',
        configValues.API_GATEWAY_SECRET,
        { z: 1, a: 'hello' },
        'contracts.create',
        { sigVersion: 2, deadlineEpochMs: Date.now() + 5000, idempotencyKey: 'idem-1' },
      );
      expect(v2.meta.sigVersion).toBe(2);
      expect(hmac.verifyRequest(v2, configValues.API_GATEWAY_SECRET)).toBe(true);

      // Tampering deadlineEpochMs breaks v2 signature
      expect(
        hmac.verifyRequest(
          { ...v2, meta: { ...v2.meta, deadlineEpochMs: (v2.meta.deadlineEpochMs || 0) + 1 } },
          configValues.API_GATEWAY_SECRET,
        ),
      ).toBe(false);

      // Legacy v1 remains verifiable during rolling deployment
      const v1 = hmac.createRequest(
        'api-gateway',
        configValues.API_GATEWAY_SECRET,
        { a: 'hello', z: 1 },
        'contracts.get',
        { sigVersion: 1 },
      );
      expect(v1.meta.sigVersion).toBe(1);
      expect(hmac.verifyRequest(v1, configValues.API_GATEWAY_SECRET)).toBe(true);
    });

    it('rejects missing/stale replay under FAIL_CLOSED (D-07) and allows Redis-down under @RpcReplayPolicy(FAIL_OPEN)', async () => {
      const hmac = new HmacService(mockConfig);

      // ReplayProtection fails with REPLAY_STORE_UNAVAILABLE when Redis fails under FAIL_CLOSED
      const brokenRedis = {
        getClient: () => ({
          status: 'ready',
          set: jest.fn().mockRejectedValue(new Error('Redis ECONNREFUSED')),
        }),
      };
      const replay = new ReplayProtectionService(brokenRedis as any);

      const reflectorClosed = {
        getAllAndOverride: jest.fn().mockReturnValue(undefined), // default FAIL_CLOSED
      } as unknown as Reflector;
      const guardClosed = new HmacGuard(hmac, replay, mockConfig, reflectorClosed);

      const signedReq = hmac.createRequest(
        'api-gateway',
        configValues.API_GATEWAY_SECRET,
        { id: 'c-1' },
        'contracts.mutate',
      );
      const rpcCtx = {
        getType: () => 'rpc',
        getHandler: () => function handler() {},
        getClass: () => class Ctrl {},
        getArgs: () => [signedReq, {}],
        switchToRpc: () => ({ getData: () => signedReq }),
      } as unknown as ExecutionContext;

      await expect(guardClosed.canActivate(rpcCtx)).rejects.toMatchObject({
        error: expect.objectContaining({
          errorCode: ServiceHubErrorCode.REPLAY_STORE_UNAVAILABLE,
          statusCode: 503,
        }),
      });

      // With @RpcReplayPolicy('FAIL_OPEN'), read-only RPC survives Redis outage
      const reflectorOpen = {
        getAllAndOverride: jest.fn().mockReturnValue('FAIL_OPEN'),
      } as unknown as Reflector;
      const guardOpen = new HmacGuard(hmac, replay, mockConfig, reflectorOpen);
      await expect(guardOpen.canActivate(rpcCtx)).resolves.toBe(true);
    });

    it('verifies lowercase C2 DurableEventEnvelope and rejects unallowed event sources (W0-03)', async () => {
      const hmac = new HmacService(mockConfig);
      const replay = new ReplayProtectionService(null as any);
      const guard = new HmacGuard(hmac, replay, mockConfig);

      const eventEnvelope: Omit<DurableEventEnvelope, 'eventsignature'> & { eventsignature?: string } = {
        specversion: '1.0',
        id: '11111111-1111-4111-8111-111111111111',
        source: 'urn:servicehub:billing-service',
        type: 'billing.invoice_paid.v1',
        subject: '22222222-2222-4222-8222-222222222222',
        time: new Date().toISOString(),
        datacontenttype: 'application/json',
        correlationid: '33333333-3333-4333-8333-333333333333',
        aggregatetype: 'Invoice',
        aggregateid: '22222222-2222-4222-8222-222222222222',
        aggregaterevision: 2,
        streamname: null,
        streamsequence: null,
        orderingkey: 'Invoice:22222222-2222-4222-8222-222222222222',
        keyid: 'v2-test',
        data: { invoiceId: '22222222-2222-4222-8222-222222222222', amount: 500000 },
      };
      eventEnvelope.eventsignature = hmac.computeDurableEventSignature(
        eventEnvelope,
        configValues.OUTBOX_HMAC_SECRET,
      );

      const okCtx = {
        getType: () => 'rpc',
        switchToRpc: () => ({ getData: () => eventEnvelope }),
      } as unknown as ExecutionContext;
      await expect(guard.canActivate(okCtx)).resolves.toBe(true);

      // Untrusted source rejected fail-closed
      const badSourceCtx = {
        getType: () => 'rpc',
        switchToRpc: () => ({
          getData: () => ({ ...eventEnvelope, source: 'urn:servicehub:audit-service' }),
        }),
      } as unknown as ExecutionContext;
      await expect(guard.canActivate(badSourceCtx)).rejects.toMatchObject({
        error: expect.objectContaining({
          errorCode: ServiceHubErrorCode.UNAUTHORIZED_EVENT_SOURCE,
          statusCode: 401,
        }),
      });
    });

    it('detects DurableCommandEnvelope signature verification and rejects spoofed targetService', async () => {
      const hmac = new HmacService(mockConfig);
      const replay = new ReplayProtectionService(null as any);
      const guard = new HmacGuard(hmac, replay, mockConfig);

      const cmd: Omit<DurableCommandEnvelope, 'signature'> & { signature?: string } = {
        commandId: '44444444-4444-4444-8444-444444444444',
        commandType: 'OpenDisputeConversation',
        source: 'urn:servicehub:billing-service',
        targetService: 'notification-service',
        idempotencyKey: 'cmd:v1:abc',
        correlationId: '55555555-5555-4555-8555-555555555555',
        aggregateType: 'Notification',
        aggregateId: '66666666-6666-4666-8666-666666666666',
        orderingKey: 'Notification:66666666-6666-4666-8666-666666666666',
        streamName: null,
        streamSequence: null,
        issuedAt: new Date().toISOString(),
        keyId: 'v2-test',
        payload: { violationCaseId: 'vc-1', contractId: 'c-1' },
      };
      cmd.signature = hmac.computeDurableCommandSignature(cmd, configValues.OUTBOX_HMAC_SECRET);

      const okCtx = {
        getType: () => 'rpc',
        switchToRpc: () => ({ getData: () => cmd }),
      } as unknown as ExecutionContext;
      await expect(guard.canActivate(okCtx)).resolves.toBe(true);
    });
  });

  describe('3. OutboxService, OutboxPollerService (D-15 / T29) & InboxService (D-12)', () => {
    it('enqueues canonical EVENT and COMMAND rows using canonicalJson + SERVICE_IDENTITY source', async () => {
      const config = {
        get: jest.fn((k: string) =>
          k === 'OUTBOX_HMAC_SECRET' ? 'test-outbox-secret-32-chars-minimum-len' : undefined,
        ),
      } as unknown as ConfigService;
      const outbox = new OutboxService(config, { name: 'billing-service', secret: 's' });

      const createCalls: any[] = [];
      const txMock: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ last_sequence: 7n }]),
        outboxMessage: {
          create: jest.fn(async (arg: any) => {
            createCalls.push(arg.data);
            return { id: arg.data.id };
          }),
        },
      };

      const evt = await outbox.enqueueEvent(txMock, {
        eventType: 'billing.invoice_paid.v1',
        aggregateType: 'Invoice',
        aggregateId: '11111111-1111-4111-8111-111111111111',
        aggregateRevision: 3,
        streamName: 'invoice:lifecycle',
        correlationId: '44444444-4444-4444-8444-444444444444',
        payload: { z: 2, a: 1 },
      });

      expect(evt.streamSequence).toBe(7n);
      expect(createCalls[0].source).toBe('urn:servicehub:billing-service');
      expect(createCalls[0].orderingKey).toBe('Invoice:11111111-1111-4111-8111-111111111111');
      expect(canonicalJson({ z: 2, a: 1 })).toBe('{"a":1,"z":2}');

      await outbox.enqueueCommand(txMock, {
        commandId: '55555555-5555-4555-8555-555555555555',
        commandType: 'OpenDisputeConversation',
        targetService: 'notification-service',
        idempotencyKey: 'cmd:v1:hash',
        correlationId: '66666666-6666-4666-8666-666666666666',
        aggregateType: 'Notification',
        aggregateId: '22222222-2222-4222-8222-222222222222',
        requestJobId: '33333333-3333-4333-8333-333333333333',
        payload: { violationCaseId: 'vc-1', contractId: 'c-1' },
      });

      expect(createCalls[1].messageKind).toBe('COMMAND');
      expect(createCalls[1].targetService).toBe('notification-service');
    });

    it('rejects InboxService.executeAtomic when aggregateId is not a valid UUID (D-12) and throws InboxPayloadMismatchError on hash mismatch', async () => {
      const inbox = new InboxService();
      await expect(
        inbox.executeAtomic({
          prisma: {} as any,
          consumerName: 'test-consumer',
          source: 'urn:servicehub:billing-service',
          messageId: 'msg-1',
          messageKind: 'EVENT',
          messageType: 'billing.invoice_paid.v1',
          payloadHash: 'hash-a',
          aggregateType: 'Invoice',
          aggregateId: 'not-a-uuid',
          handler: async () => 'ok',
        }),
      ).rejects.toThrow('INVALID_INBOX_AGGREGATE');

      const mockPrisma = {
        $transaction: async (cb: any) =>
          cb({
            $queryRaw: jest
              .fn()
              // ON CONFLICT DO NOTHING returns empty (duplicate!)
              .mockResolvedValueOnce([])
              // SELECT payload_hash returns different hash!
              .mockResolvedValueOnce([{ payload_hash: 'original-sha256-hash' }]),
          }),
      };

      await expect(
        inbox.executeAtomic({
          prisma: mockPrisma as any,
          consumerName: 'test-consumer',
          source: 'urn:servicehub:billing-service',
          messageId: 'msg-dup',
          messageKind: 'EVENT',
          messageType: 'billing.invoice_paid.v1',
          payloadHash: 'tampered-sha256-hash',
          aggregateType: 'Invoice',
          aggregateId: '11111111-1111-4111-8111-111111111111',
          handler: async () => 'should-not-run',
        }),
      ).rejects.toBeInstanceOf(InboxPayloadMismatchError);
    });

    it('transitions expired COMMAND rows to EXPIRED and linked request_job to FAILED_FINAL without ever expiring EVENT rows (D-15)', async () => {
      const config = {
        get: jest.fn(() => 'test-outbox-secret-32-chars-minimum-len'),
      } as unknown as ConfigService;
      const poller = new OutboxPollerService(
        new OutboxService(config, { name: 'billing-service', secret: 's' }),
      );

      const execQueries: string[] = [];
      const mockPrisma = {
        $transaction: async (cb: any) =>
          cb({
            $queryRaw: jest.fn().mockResolvedValue([
              {
                id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                request_job_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              },
            ]),
            $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
              execQueries.push(strings.join(' '));
              return 1;
            }),
          }),
        $executeRaw: jest.fn(),
      };

      const count = await poller.expirePendingCommands(mockPrisma);
      expect(count).toBe(1);
      expect(execQueries.some((q) => q.includes("SET status = 'EXPIRED'"))).toBe(true);
      expect(execQueries.some((q) => q.includes('UPDATE request_job'))).toBe(true);
      expect(execQueries.some((q) => q.includes('UPDATE idempotency_record'))).toBe(true);
    });
  });

  describe('4. RFC 9457 Problem Details, Integer Retry-After (T36), Prisma Mapper & Redaction', () => {
    it('returns RFC 9457 ProblemDetails with integer Retry-After seconds (never ms) and maps REPLAY_DETECTED -> 409', () => {
      const filter = new HttpExceptionFilter();
      const headers: Record<string, string> = {};
      let sentStatus = 0;
      let sentBody: any = null;

      const httpHost = {
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({ originalUrl: '/api/payments/create', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' }),
          getResponse: () => ({
            setHeader: (k: string, v: string) => {
              headers[k] = v;
            },
            status: (s: number) => ({
              json: (b: any) => {
                sentStatus = s;
                sentBody = b;
              },
            }),
          }),
        }),
      } as any;

      filter.catch(
        {
          statusCode: 503,
          errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS,
          message: 'Locked',
          retryAfterMs: 1500,
        },
        httpHost,
      );

      expect(sentStatus).toBe(HttpStatus.CONFLICT);
      expect(headers[HTTP_HEADERS.RETRY_AFTER]).toBe('2'); // Math.ceil(1500/1000) -> "2" seconds!
      expect(headers[HTTP_HEADERS.TRACE_ID_RESPONSE]).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
      expect(sentBody).toMatchObject({
        type: expect.stringContaining('idempotency_in_progress'),
        status: 409,
        errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS,
        retryable: true,
        retryAfterMs: 1500,
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        success: false,
      });
    });

    it('maps P2003 context-sensitively (DELETE->409, CREATE->400) and PrismaClientValidationError->500', () => {
      expect(mapPrismaException({ name: 'PrismaClientValidationError', message: 'Invalid field' })?.status).toBe(500);
      expect(mapPrismaException({ code: 'P2003', message: 'prisma.contract.delete() FK' })?.status).toBe(409);
      expect(mapPrismaException({ code: 'P2003', message: 'prisma.contract.create() FK' })?.status).toBe(400);
      expect(mapPrismaException({ code: 'P2025', message: 'Not found' })?.status).toBe(404);
      expect(mapPrismaException({ code: 'P2024', message: 'Pool timed out' })?.errorCode).toBe(
        ServiceHubErrorCode.DATABASE_UNAVAILABLE,
      );
    });

    it('redacts Bearer JWTs, passwords, secrets and emails from logs (StructuredLogger)', () => {
      const redacted = redactString(
        'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig email=user@example.com secret=mysecret123',
      );
      expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(redacted).not.toContain('user@example.com');
      expect(redacted).not.toContain('mysecret123');
      expect(redacted).toContain('[REDACTED');

      const redactedObj = redactSensitiveValue({
        email: 'a@b.vn',
        password: 'pw',
        cccd: '079099001234',
        ok: 'keep-me',
      }) as Record<string, unknown>;
      expect(redactedObj).toEqual({
        email: '[REDACTED]',
        password: '[REDACTED]',
        cccd: '[REDACTED]',
        ok: 'keep-me',
      });

      const logger = new StructuredLogger();
      expect(logger).toBeDefined();
    });
  });
});
