import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { AMQP_HEADERS, HTTP_HEADERS } from '../contracts/amqp-headers.constants';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';
import {
  IdempotencyGuard,
  parseRfc9651StringHeader,
  resolveIdempotencyKeyFromHeaders,
} from '../guards/idempotency.guard';
import { SharedClientRMQ, SyncRpcNotExecutedError } from '../rabbitmq/shared-client-rmq';
import { DomainIdempotencyService } from '../reliability/domain-idempotency.service';
import { OutboxService } from '../reliability/outbox.service';
import { RequestJobService } from '../reliability/request-job.service';
import {
  assertDeadlineNotExpired,
  clampTimeoutToDeadline,
  mintDeadlineEpochMs,
} from './deadline-context.util';
import { RetryBudgetService } from './retry-budget.service';
import { RpcBulkheadService } from './rpc-bulkhead.service';
import { RpcCircuitBreakerService } from './rpc-circuit-breaker.service';
import { SecureRpcService } from '../security/secure-rpc.service';
import { of, throwError } from 'rxjs';

describe('C3 Resilience Primitives, RFC 9651 Idempotency & RequestJob (T06-T38)', () => {
  beforeAll(() => {
    process.env.OUTBOX_HMAC_SECRET = 'test-outbox-secret-32-chars-minimum-len';
  });

  describe('1. Non-buffering SharedClientRMQ (T21 / T22 / T23)', () => {
    it('fails fast with 503 NOT_EXECUTED when broker channel is disconnected without RAM buffering', async () => {
      const client = new SharedClientRMQ({ urls: ['amqp://localhost:5672'], queue: 'contract_rpc_queue' });
      // Inject disconnected state directly onto client wrapper
      (client as any).client = { isConnected: () => false };
      (client as any).channel = null;

      expect(client.isTransportReady()).toBe(false);

      const err = await new Promise<any>((resolve) => {
        (client as any).publish({ pattern: 'contracts.get', data: {} }, (packet: any) => {
          resolve(packet.err);
        });
      });

      expect(err).toBeInstanceOf(SyncRpcNotExecutedError);
      expect(err.getStatus()).toBe(503);
      expect(err.errorCode).toBe(ServiceHubErrorCode.NOT_EXECUTED);
      expect(err.outcome).toBe('NOT_EXECUTED');
    });

    it('allows concurrent healthy calls below saturation threshold while failing fast when saturated (>= 64)', () => {
      const client = new SharedClientRMQ({ urls: ['amqp://localhost:5672'], queue: 'billing_queue' });
      (client as any).client = { isConnected: () => true };
      (client as any).channel = { _channel: {}, queueLength: () => 4 };
      expect(client.isTransportReady()).toBe(true);

      (client as any).channel = { _channel: {}, queueLength: () => 64 };
      expect(client.isTransportReady()).toBe(false);
    });
  });

  describe('2. RpcBulkheadService, RpcCircuitBreakerService (T11/T12), RetryBudget & DeadlineContext (T18/T24/T25)', () => {
    it('enforces maxConcurrent + maxQueue fail-fast 503 NOT_EXECUTED on bulkhead saturation', async () => {
      const bulkhead = new RpcBulkheadService();
      const release1 = await bulkhead.acquirePermit('billing-service', {
        maxConcurrent: 1,
        maxQueue: 1,
        queueTimeoutMs: 500,
      });

      // Second caller queues cleanly
      const pendingRelease2 = bulkhead.acquirePermit('billing-service', {
        maxConcurrent: 1,
        maxQueue: 1,
        queueTimeoutMs: 500,
      });

      // Third caller overflows maxQueue -> immediate 503 NOT_EXECUTED
      await expect(
        bulkhead.acquirePermit('billing-service', { maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 500 }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      release1();
      const release2 = await pendingRelease2;
      release2();
      expect(bulkhead.getMetrics('billing-service')).toEqual({ active: 0, queued: 0 });

      // Custom maxConcurrent > 32 wakes queued waiter cleanly on release
      const customReleases = await Promise.all(
        Array.from({ length: 40 }, () =>
          bulkhead.acquirePermit('heavy-service', { maxConcurrent: 40, maxQueue: 2, queueTimeoutMs: 500 }),
        ),
      );
      const queuedHeavy = bulkhead.acquirePermit('heavy-service', {
        maxConcurrent: 40,
        maxQueue: 2,
        queueTimeoutMs: 500,
      });
      customReleases[0]();
      const wokenRelease = await queuedHeavy;
      wokenRelease();
      customReleases.slice(1).forEach((r) => r());
      expect(bulkhead.getMetrics('heavy-service')).toEqual({ active: 0, queued: 0 });
    });

    it('trips CircuitBreaker on 50%+ failures -> OPEN (503 NOT_EXECUTED), transitions to HALF_OPEN -> CLOSED after probes', async () => {
      const cb = new RpcCircuitBreakerService();
      const cfg = {
        slidingWindowSize: 6,
        minimumNumberOfCalls: 4,
        failureRateThresholdPercent: 50,
        slowCallRateThresholdPercent: 90,
        slowCallDurationMs: 2000,
        openWaitMs: 40,
        maxHalfOpenProbes: 2,
      };

      for (let i = 0; i < 4; i++) {
        const done = cb.beforeCall('catalog-service', cfg);
        done();
        cb.recordOutcome('catalog-service', { failed: i < 3, durationMs: 10 }, cfg);
      }

      expect(cb.getState('catalog-service', cfg)).toBe('OPEN');
      expect(() => cb.beforeCall('catalog-service', cfg)).toThrow(ServiceUnavailableException);

      // Wait openWaitMs for HALF_OPEN
      await new Promise((r) => setTimeout(r, 60));
      expect(cb.getState('catalog-service', cfg)).toBe('HALF_OPEN');

      const p1 = cb.beforeCall('catalog-service', cfg);
      const p2 = cb.beforeCall('catalog-service', cfg);
      // 3rd concurrent probe rejected while maxHalfOpenProbes=2
      expect(() => cb.beforeCall('catalog-service', cfg)).toThrow(ServiceUnavailableException);

      p1();
      cb.recordOutcome('catalog-service', { failed: false, durationMs: 5 }, cfg);
      p2();
      cb.recordOutcome('catalog-service', { failed: false, durationMs: 5 }, cfg);

      expect(cb.getState('catalog-service', cfg)).toBe('CLOSED');
    });

    it('limits retries via RetryBudgetService and rejects expired 3-point deadlines (504 NOT_EXECUTED)', () => {
      const budget = new RetryBudgetService();
      const cfg = { maxTokens: 10, refillPerSecond: 0, retryCost: 6, successCredit: 1 };
      expect(budget.tryConsumeRetry('signature-service', cfg)).toBe(true);
      expect(budget.tryConsumeRetry('signature-service', cfg)).toBe(false);

      const future = mintDeadlineEpochMs('DEFAULT');
      expect(clampTimeoutToDeadline(50_000, future)).toBeLessThanOrEqual(8_000);

      expect(() =>
        assertDeadlineNotExpired(Date.now() - 10, 'GATEWAY_PRE_PUBLISH', 'http'),
      ).toThrow();
      expect(() =>
        assertDeadlineNotExpired(Date.now() - 10, 'SERVICE_ENTRY', 'rpc'),
      ).toThrow();
    });
  });

  describe('3. RFC 9651 Idempotency-Key Gateway Adapter & Guard (D-16 / T37)', () => {
    it('parses RFC 9651 quoted strings cleanly and preserves quoted escapes without trimming inner whitespace', () => {
      expect(parseRfc9651StringHeader('"550e8400-e29b-41d4-a716-446655440000"')).toBe(
        '550e8400-e29b-41d4-a716-446655440000',
      );
      expect(parseRfc9651StringHeader('"key-with-\\"quote\\"-and-\\\\slash"')).toBe(
        'key-with-"quote"-and-\\slash',
      );
      expect(() => parseRfc9651StringHeader('unquoted-key')).toThrow(BadRequestException);
    });

    it('prefers Idempotency-Key, accepts X-Idempotency-Key alias, and rejects conflicting pair with 400 IDEMPOTENCY_HEADER_CONFLICT', () => {
      expect(
        resolveIdempotencyKeyFromHeaders({ [HTTP_HEADERS.IDEMPOTENCY_KEY]: '"abc-123"' }),
      ).toBe('abc-123');

      expect(
        resolveIdempotencyKeyFromHeaders({ [HTTP_HEADERS.LEGACY_IDEMPOTENCY_KEY]: 'legacy-456' }),
      ).toBe('legacy-456');

      // Identical values across both headers -> allowed
      expect(
        resolveIdempotencyKeyFromHeaders({
          [HTTP_HEADERS.IDEMPOTENCY_KEY]: '"same-key"',
          [HTTP_HEADERS.LEGACY_IDEMPOTENCY_KEY]: 'same-key',
        }),
      ).toBe('same-key');

      // Different values -> 400 IDEMPOTENCY_HEADER_CONFLICT
      try {
        resolveIdempotencyKeyFromHeaders({
          [HTTP_HEADERS.IDEMPOTENCY_KEY]: '"key-1"',
          [HTTP_HEADERS.LEGACY_IDEMPOTENCY_KEY]: 'key-2',
        });
        fail('Expected BadRequestException');
      } catch (err: any) {
        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.getResponse()).toMatchObject({
          statusCode: 400,
          errorCode: ServiceHubErrorCode.IDEMPOTENCY_HEADER_CONFLICT,
        });
      }

      // Guard attaches decoded key onto request
      const guard = new IdempotencyGuard();
      const req: any = {
        headers: { [HTTP_HEADERS.IDEMPOTENCY_KEY]: '"decoded-99"' },
      };
      const httpCtx: any = {
        getType: () => 'http',
        switchToHttp: () => ({ getRequest: () => req }),
      };
      expect(guard.canActivate(httpCtx)).toBe(true);
      expect(req.idempotencyKey).toBe('decoded-99');
    });
  });

  describe('4. DomainIdempotencyService (Strategy A & B) & RequestJobService (Option A / D-10 / D-13 / A4)', () => {
    it('replays stored snapshot on COMPLETED duplicate, throws 422 on payload mismatch, and 409 on lock_timeout', async () => {
      const idem = new DomainIdempotencyService();

      // Replaying COMPLETED record
      const completedPrisma: any = {
        $transaction: async (cb: any) =>
          cb({
            $executeRawUnsafe: jest.fn(),
            $queryRaw: jest
              .fn()
              .mockResolvedValueOnce([]) // INSERT ON CONFLICT DO NOTHING
              .mockResolvedValueOnce([
                {
                  id: 'rec-1',
                  request_hash: 'hash-same',
                  status: 'COMPLETED',
                  response_status: 202,
                  response_snapshot: { jobId: 'job-1', location: '/api/operations/billing/job-1' },
                  last_error_code: null,
                  expires_at: new Date(Date.now() + 60_000),
                },
              ]),
          }),
      };

      const replayRes = await idem.executeShortAtomicTx({
        prisma: completedPrisma,
        scope: 'PAYMENT_CREATE',
        actorId: 'user-1',
        tenantId: 'tenant-1',
        key: 'k-1',
        requestHash: 'hash-same',
        ttlSeconds: 3600,
        handler: async () => ({ statusCode: 202, body: { unexpected: true } }),
      });
      expect(replayRes).toEqual({
        statusCode: 202,
        body: { jobId: 'job-1', location: '/api/operations/billing/job-1' },
        replayed: true,
      });

      // Hash mismatch -> 422 IDEMPOTENCY_KEY_REUSED
      await expect(
        idem.executeShortAtomicTx({
          prisma: completedPrisma,
          scope: 'PAYMENT_CREATE',
          actorId: 'user-1',
          tenantId: 'tenant-1',
          key: 'k-1',
          requestHash: 'different-hash',
          ttlSeconds: 3600,
          handler: async () => ({ statusCode: 202, body: {} }),
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          statusCode: 422,
          errorCode: ServiceHubErrorCode.IDEMPOTENCY_KEY_REUSED,
        }),
      });

      // Postgres lock timeout 55P03 -> 409 IDEMPOTENCY_IN_PROGRESS
      const lockTimeoutPrisma: any = {
        $transaction: async () => {
          const e: any = new Error('canceling statement due to lock timeout');
          e.code = '55P03';
          throw e;
        },
      };
      await expect(
        idem.executeShortAtomicTx({
          prisma: lockTimeoutPrisma,
          scope: 'PAYMENT_CREATE',
          actorId: 'user-1',
          key: 'k-2',
          requestHash: 'hash-2',
          ttlSeconds: 3600,
          handler: async () => ({ statusCode: 200, body: {} }),
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          statusCode: 409,
          errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS,
        }),
      });
    });

    it('creates RequestJob(ACCEPTED) + OutboxMessage(COMMAND) in same local TX without RabbitMQ preflight and enforces D-13 owner/actor check', async () => {
      const config = {
        get: jest.fn(() => 'test-outbox-secret-32-chars-minimum-len'),
      } as any;
      const outbox = new OutboxService(config, { name: 'billing-service', secret: 's' });
      const requestJobSvc = new RequestJobService(outbox);

      const createdOutbox: any[] = [];
      const createdJobs: any[] = [];
      const txMock: any = {
        outboxMessage: {
          create: jest.fn(async (arg: any) => {
            createdOutbox.push(arg.data);
            return { id: arg.data.id };
          }),
        },
        requestJob: {
          create: jest.fn(async (arg: any) => {
            createdJobs.push(arg.data);
            return arg.data;
          }),
        },
      };

      const res = await requestJobSvc.createAcceptedJobWithCommand(txMock, {
        owner: 'billing',
        actorId: '10000000-0000-4000-8000-000000000101',
        tenantId: 'tenant-A',
        operation: 'INVOICE_BULK_NOTIFY',
        idempotencyKey: 'client-key-01',
        payloadHash: 'sha256-req',
        expiresAt: new Date(Date.now() + 300_000),
        command: {
          commandId: '77777777-7777-4777-8777-777777777777',
          commandType: 'OpenDisputeConversation',
          targetService: 'notification-service',
          correlationId: '88888888-8888-4888-8888-888888888888',
          aggregateType: 'Notification',
          aggregateId: '22222222-2222-4222-8222-222222222222',
          payload: { violationCaseId: 'vc-1', contractId: 'c-1' },
        },
      });

      expect(res.location).toBe(`/api/operations/billing/${res.jobId}`);
      expect(createdOutbox[0].messageKind).toBe('COMMAND');
      expect(createdOutbox[0].idempotencyKey).toMatch(/^cmd:v1:[0-9a-f]{64}$/);
      expect(createdJobs[0]).toMatchObject({
        id: res.jobId,
        ownerDomain: 'billing',
        status: 'ACCEPTED',
        tenantScope: 'tenant-A',
        outboxMessageId: res.outboxMessageId,
      });

      // Cross-tenant / wrong-actor poll must throw 404 NotFoundException (D-13)
      const jobPrisma: any = {
        requestJob: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
      };
      await expect(
        requestJobSvc.getAuthorizedStatus(jobPrisma, {
          owner: 'billing',
          jobId: res.jobId,
          actorId: 'attacker-user',
          tenantId: 'tenant-A',
        }),
      ).rejects.toThrow();
    });

    it('SecureRpcService awaits RPC completion before releasing bulkhead and retries idempotent reads via RetryBudget', async () => {
      const bulkhead = new RpcBulkheadService();
      const cb = new RpcCircuitBreakerService();
      const retryBudget = new RetryBudgetService();
      const hmacService: any = {
        createRequest: jest.fn((svc: string, _sec: string, data: any, pat: string, opts: any) => ({
          data,
          meta: { service: svc, requestId: `req-${Math.random()}`, pattern: pat, ...opts },
        })),
      };
      const secureRpc = new SecureRpcService(
        hmacService,
        bulkhead,
        cb,
        { name: 'api-gateway', secret: 'test-secret' },
        retryBudget,
      );

      let callCount = 0;
      const client: any = {
        options: { queue: 'contract_rpc_queue' },
        send: jest.fn(() => {
          callCount++;
          if (callCount === 1) {
            return throwError(() => ({ statusCode: 503, message: 'Transient down' }));
          }
          return of({ ok: true });
        }),
      };

      const res = await secureRpc.send(client, { cmd: 'contract.read' }, { id: 'c-1' }, {
        retryableRead: true,
        maxAttempts: 2,
        retryDelayMs: 5,
      });

      expect(res).toEqual({ ok: true });
      expect(callCount).toBe(2);
      // Bulkhead permit must be released after completion
      expect(bulkhead.getMetrics('contract_rpc_queue').active).toBe(0);
    });
  });
});
