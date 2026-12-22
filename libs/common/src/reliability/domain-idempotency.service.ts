import {
  ConflictException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  IDomainIdempotencyService,
  normalizeTenantScope,
  PrismaClientLike,
  PrismaTxLike,
} from '../contracts/envelope.types';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';

function isLockTimeoutError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return code === '55P03' || msg.includes('lock timeout') || msg.includes('canceling statement due to lock timeout');
}

@Injectable()
export class DomainIdempotencyService implements IDomainIdempotencyService {
  /**
   * Fast replay lookup for requests whose handler performs dependency reads before
   * reaching the owning database transaction. A committed result is returned even
   * when one of those dependencies is temporarily unavailable on the retry.
   * The atomic claim in executeShortAtomicTx remains the concurrency authority.
   */
  async replayExisting<T>(params: {
    prisma: PrismaClientLike;
    scope: string;
    actorId: string;
    tenantId?: string | null;
    key: string;
    requestHash: string;
  }): Promise<{ statusCode: number; body: T } | undefined> {
    const actorId = params.actorId || '__ANONYMOUS__';
    const tenantScope = normalizeTenantScope(params.tenantId);
    const rows = await params.prisma.$queryRaw<Array<{
      request_hash: string;
      status: string;
      response_status: number | null;
      response_snapshot: unknown;
      last_error_code: string | null;
      expires_at: Date;
    }>>`
      SELECT request_hash, status, response_status, response_snapshot,
             last_error_code, expires_at
      FROM idempotency_record
      WHERE scope = ${params.scope}
        AND actor_id = ${actorId}
        AND tenant_scope = ${tenantScope}
        AND key = ${params.key}
      LIMIT 1;
    `;
    const existing = rows?.[0];
    if (!existing || new Date(existing.expires_at).getTime() <= Date.now()) return undefined;
    if (existing.request_hash !== params.requestHash) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        errorCode: ServiceHubErrorCode.IDEMPOTENCY_KEY_REUSED,
        message: 'Idempotency-Key reused with a different request payload.',
        retryable: false,
      });
    }
    if (existing.status === 'COMPLETED') {
      return { statusCode: existing.response_status ?? 200, body: existing.response_snapshot as T };
    }
    if (existing.status === 'UNKNOWN') {
      throw new ServiceUnavailableException({
        statusCode: 503,
        errorCode: ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN,
        message: 'Previous operation outcome is unknown and pending reconciliation.',
        outcome: 'UNKNOWN',
        retryable: false,
      });
    }
    if (existing.status === 'IN_PROGRESS') {
      throw new ConflictException({
        statusCode: 409,
        errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS,
        message: 'Idempotent operation is currently in progress.',
        retryable: true,
        retryAfterMs: 1000,
      });
    }
    if (existing.status === 'FAILED_FINAL') {
      throw new HttpException({
        statusCode: existing.response_status ?? 409,
        errorCode: existing.last_error_code || ServiceHubErrorCode.CONFLICT,
        message: 'The previous operation failed permanently.',
        retryable: false,
      }, existing.response_status ?? 409);
    }
    return undefined;
  }

  /**
   * Strategy A — Short Database-Only Atomic Mutation (1 PostgreSQL TX):
   * - Uses `SET LOCAL lock_timeout` + `INSERT ... ON CONFLICT DO NOTHING`
   * - Concurrent tx2 waits on row lock until tx1 commits/rolls back or lock_timeout -> 409 IDEMPOTENCY_IN_PROGRESS
   * - Hash mismatch -> 422 IDEMPOTENCY_KEY_REUSED
   * - Works seamlessly for Async 202 admission (A4): stores COMPLETED + 202 snapshot so lost-reply retry gets 202 + Location.
   */
  async executeShortAtomicTx<T>(params: {
    prisma: PrismaClientLike;
    scope: string;
    actorId: string;
    tenantId?: string | null;
    key: string;
    requestHash: string;
    ttlSeconds: number;
    lockTimeoutMs?: number;
    handler: (tx: PrismaTxLike) => Promise<{ statusCode: number; body: T; operationId?: string }>;
  }): Promise<{ statusCode: number; body: T; replayed: boolean }> {
    const actorId = params.actorId || '__ANONYMOUS__';
    const tenantScope = normalizeTenantScope(params.tenantId);
    const lockTimeoutMs = params.lockTimeoutMs ?? 3000;
    const expiresAt = new Date(Date.now() + params.ttlSeconds * 1000);
    const recordId = randomUUID();

    try {
      return await params.prisma.$transaction(async (tx: PrismaTxLike) => {
        if (typeof tx.$executeRawUnsafe === 'function') {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${Math.max(100, Math.floor(lockTimeoutMs))}ms'`);
        }

        const inserted = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO idempotency_record (
            id, scope, actor_id, tenant_scope, key, request_hash,
            status, claim_generation, created_at, updated_at, expires_at
          )
          VALUES (
            ${recordId}::uuid,
            ${params.scope},
            ${actorId},
            ${tenantScope},
            ${params.key},
            ${params.requestHash},
            'IN_PROGRESS',
            1,
            NOW(),
            NOW(),
            ${expiresAt}
          )
          ON CONFLICT (scope, actor_id, tenant_scope, key) DO NOTHING
          RETURNING id;
        `;

        if (!inserted || inserted.length === 0) {
          const existingRows = await tx.$queryRaw<
            Array<{
              id: string;
              request_hash: string;
              status: string;
              response_status: number | null;
              response_snapshot: unknown;
              last_error_code: string | null;
              expires_at: Date;
            }>
          >`
            SELECT id, request_hash, status, response_status, response_snapshot, last_error_code, expires_at
            FROM idempotency_record
            WHERE scope = ${params.scope}
              AND actor_id = ${actorId}
              AND tenant_scope = ${tenantScope}
              AND key = ${params.key}
            LIMIT 1
            FOR UPDATE;
          `;

          const existing = existingRows?.[0];
          if (!existing) {
            throw new ConflictException({
              statusCode: 409,
              errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS,
              message: 'Idempotent operation is currently in progress.',
              retryable: true,
              retryAfterMs: 1000,
            });
          }

          if (existing.request_hash !== params.requestHash) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              errorCode: ServiceHubErrorCode.IDEMPOTENCY_KEY_REUSED,
              message: 'Idempotency-Key reused with a different request payload.',
              retryable: false,
            });
          }

          // Sync records may be reused after their documented retention window.
          // Claim the expired row under the lock instead of replaying stale data.
          if (new Date(existing.expires_at).getTime() <= Date.now()) {
            await tx.$executeRaw`
              UPDATE idempotency_record
              SET status = 'IN_PROGRESS',
                  claim_generation = claim_generation + 1,
                  response_status = NULL,
                  response_snapshot = NULL,
                  operation_id = NULL,
                  provider_request_ref = NULL,
                  last_error_code = NULL,
                  expires_at = ${expiresAt},
                  updated_at = NOW()
              WHERE id = ${existing.id}::uuid;
            `;
          } else {

          if (existing.status === 'COMPLETED') {
            return {
              statusCode: existing.response_status ?? 200,
              body: existing.response_snapshot as T,
              replayed: true,
            };
          }

          if (existing.status === 'UNKNOWN') {
            throw new ServiceUnavailableException({
              statusCode: 503,
              errorCode: ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN,
              message: 'Previous operation outcome is unknown and pending reconciliation.',
              outcome: 'UNKNOWN',
              retryable: false,
            });
          }

          if (existing.status === 'IN_PROGRESS') {
            throw new ConflictException({
              statusCode: 409,
              errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS,
              message: 'Idempotent operation is currently in progress.',
              retryable: true,
              retryAfterMs: 1000,
            });
          }

          // FAILED_FINAL -> allow deterministic retry if expired, otherwise replay failure
          if (existing.status === 'FAILED_FINAL' && new Date(existing.expires_at) > new Date()) {
            return {
              statusCode: existing.response_status ?? 400,
              body: existing.response_snapshot as T,
              replayed: true,
            };
          }

          await tx.$executeRaw`
            UPDATE idempotency_record
            SET status = 'IN_PROGRESS',
                request_hash = ${params.requestHash},
                claim_generation = claim_generation + 1,
                response_status = NULL,
                response_snapshot = NULL,
                last_error_code = NULL,
                expires_at = ${expiresAt},
                updated_at = NOW()
            WHERE id = ${existing.id}::uuid;
          `;
          }
        }

        const result = await params.handler(tx);
        const snapshotJson = result.body !== undefined ? JSON.stringify(result.body) : null;

        await tx.$executeRaw`
          UPDATE idempotency_record
          SET status = 'COMPLETED',
              operation_id = ${result.operationId ?? null},
              response_status = ${result.statusCode},
              response_reference = ${result.operationId ?? null},
              response_snapshot = ${snapshotJson}::jsonb,
              updated_at = NOW()
          WHERE scope = ${params.scope}
            AND actor_id = ${actorId}
            AND tenant_scope = ${tenantScope}
            AND key = ${params.key};
        `;

        return {
          statusCode: result.statusCode,
          body: result.body,
          replayed: false,
        };
      });
    } catch (err: any) {
      if (isLockTimeoutError(err)) {
        throw new ConflictException({
          statusCode: 409,
          errorCode: ServiceHubErrorCode.IDEMPOTENCY_IN_PROGRESS,
          message: 'Concurrent idempotent operation holds lock.',
          retryable: true,
          retryAfterMs: 1000,
        });
      }
      throw err;
    }
  }

  /**
   * Strategy B (Step 1) — Long-running / External API Claim (PayOS, eKYC, Cloudinary).
   * Commits IN_PROGRESS + lease_until + owner_token in short Tx 1 so concurrent callers immediately see IN_PROGRESS (409).
   */
  async claimExternalOperation(params: {
    prisma: PrismaClientLike;
    scope: string;
    actorId: string;
    tenantId?: string | null;
    key: string;
    requestHash: string;
    ownerToken: string;
    leaseSeconds: number;
    ttlSeconds: number;
    /** Disable automatic re-execution after lease expiry when the external effect cannot be safely deduplicated. */
    allowLeaseReclaim?: boolean;
  }): Promise<
    | { state: 'CLAIMED'; claimGeneration: bigint }
    | { state: 'COMPLETED'; statusCode: number; body: unknown }
    | { state: 'FAILED_FINAL'; statusCode: number; errorCode: string; body?: unknown }
    | { state: 'IN_PROGRESS'; retryAfterMs: number }
    | { state: 'UNKNOWN'; operationId?: string | null }
  > {
    const actorId = params.actorId || '__ANONYMOUS__';
    const tenantScope = normalizeTenantScope(params.tenantId);
    const expiresAt = new Date(Date.now() + params.ttlSeconds * 1000);
    const leaseUntil = new Date(Date.now() + params.leaseSeconds * 1000);
    const recordId = randomUUID();

    return params.prisma.$transaction(async (tx: PrismaTxLike) => {
      const inserted = await tx.$queryRaw<Array<{ claim_generation: bigint | number | string }>>`
        INSERT INTO idempotency_record (
          id, scope, actor_id, tenant_scope, key, request_hash,
          status, owner_token, claim_generation, lease_until,
          created_at, updated_at, expires_at
        )
        VALUES (
          ${recordId}::uuid,
          ${params.scope},
          ${actorId},
          ${tenantScope},
          ${params.key},
          ${params.requestHash},
          'IN_PROGRESS',
          ${params.ownerToken},
          1,
          ${leaseUntil},
          NOW(),
          NOW(),
          ${expiresAt}
        )
        ON CONFLICT (scope, actor_id, tenant_scope, key) DO NOTHING
        RETURNING claim_generation;
      `;

      if (inserted && inserted.length > 0) {
        return {
          state: 'CLAIMED' as const,
          claimGeneration: BigInt(inserted[0].claim_generation),
        };
      }

      const existingRows = await tx.$queryRaw<
        Array<{
          id: string;
          request_hash: string;
          status: string;
          claim_generation: bigint | number | string;
          lease_until: Date | null;
          operation_id: string | null;
          response_status: number | null;
          response_snapshot: unknown;
          last_error_code: string | null;
        }>
      >`
        SELECT id, request_hash, status, claim_generation, lease_until, operation_id,
               response_status, response_snapshot, last_error_code
        FROM idempotency_record
        WHERE scope = ${params.scope}
          AND actor_id = ${actorId}
          AND tenant_scope = ${tenantScope}
          AND key = ${params.key}
        LIMIT 1
        FOR UPDATE;
      `;

      const existing = existingRows?.[0];
      if (!existing) {
        return { state: 'IN_PROGRESS' as const, retryAfterMs: 1000 };
      }

      if (existing.request_hash !== params.requestHash) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          errorCode: ServiceHubErrorCode.IDEMPOTENCY_KEY_REUSED,
          message: 'Idempotency-Key reused with a different request payload.',
          retryable: false,
        });
      }

      if (existing.status === 'COMPLETED') {
        return {
          state: 'COMPLETED' as const,
          statusCode: existing.response_status ?? 200,
          body: existing.response_snapshot,
        };
      }

      if (existing.status === 'FAILED_FINAL') {
        return {
          state: 'FAILED_FINAL' as const,
          statusCode: existing.response_status ?? 400,
          errorCode: existing.last_error_code || ServiceHubErrorCode.VALIDATION_FAILED,
          body: existing.response_snapshot,
        };
      }

      if (existing.status === 'UNKNOWN') {
        return {
          state: 'UNKNOWN' as const,
          operationId: existing.operation_id,
        };
      }

      // IN_PROGRESS: check if lease expired
      const leaseExpired = !existing.lease_until || new Date(existing.lease_until) < new Date();
      if (leaseExpired && params.allowLeaseReclaim === false) {
        await tx.$executeRaw`
          UPDATE idempotency_record
          SET status = 'UNKNOWN',
              last_error_code = ${ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN},
              updated_at = NOW()
          WHERE id = ${existing.id}::uuid
            AND status = 'IN_PROGRESS'
            AND claim_generation = ${BigInt(existing.claim_generation)};
        `;
        return { state: 'UNKNOWN' as const, operationId: existing.operation_id };
      }
      if (!leaseExpired) {
        const retryAfterMs = Math.max(
          1000,
          new Date(existing.lease_until!).getTime() - Date.now(),
        );
        return { state: 'IN_PROGRESS' as const, retryAfterMs };
      }

      const reclaimed = await tx.$queryRaw<Array<{ claim_generation: bigint | number | string }>>`
        UPDATE idempotency_record
        SET owner_token = ${params.ownerToken},
            claim_generation = claim_generation + 1,
            lease_until = ${leaseUntil},
            expires_at = ${expiresAt},
            updated_at = NOW()
        WHERE id = ${existing.id}::uuid
          AND status = 'IN_PROGRESS'
          AND claim_generation = ${BigInt(existing.claim_generation)}
        RETURNING claim_generation;
      `;

      if (reclaimed && reclaimed.length > 0) {
        return {
          state: 'CLAIMED' as const,
          claimGeneration: BigInt(reclaimed[0].claim_generation),
        };
      }

      return { state: 'IN_PROGRESS' as const, retryAfterMs: 1000 };
    });
  }

  async completeExternalOperation(
    tx: PrismaTxLike,
    params: {
      scope: string;
      actorId: string;
      tenantId?: string | null;
      key: string;
      claimGeneration: bigint;
      statusCode: number;
      body: unknown;
      operationId?: string;
      providerRequestRef?: string;
    },
  ): Promise<boolean> {
    const actorId = params.actorId || '__ANONYMOUS__';
    const tenantScope = normalizeTenantScope(params.tenantId);
    const snapshotJson = params.body !== undefined ? JSON.stringify(params.body) : null;

    const updated = await tx.$executeRaw`
      UPDATE idempotency_record
      SET status = 'COMPLETED',
          operation_id = COALESCE(${params.operationId ?? null}, operation_id),
          provider_request_ref = COALESCE(${params.providerRequestRef ?? null}, provider_request_ref),
          response_status = ${params.statusCode},
          response_reference = ${params.operationId ?? null},
          response_snapshot = ${snapshotJson}::jsonb,
          updated_at = NOW()
      WHERE scope = ${params.scope}
        AND actor_id = ${actorId}
        AND tenant_scope = ${tenantScope}
        AND key = ${params.key}
        AND claim_generation = ${params.claimGeneration};
    `;
    return Number(updated || 0) > 0;
  }

  async failFinalExternalOperation(
    tx: PrismaTxLike,
    params: {
      scope: string;
      actorId: string;
      tenantId?: string | null;
      key: string;
      claimGeneration: bigint;
      statusCode: number;
      errorCode: string;
      body?: unknown;
    },
  ): Promise<boolean> {
    const actorId = params.actorId || '__ANONYMOUS__';
    const tenantScope = normalizeTenantScope(params.tenantId);
    const snapshotJson = params.body !== undefined ? JSON.stringify(params.body) : null;

    const updated = await tx.$executeRaw`
      UPDATE idempotency_record
      SET status = 'FAILED_FINAL',
          response_status = ${params.statusCode},
          last_error_code = ${params.errorCode},
          response_snapshot = ${snapshotJson}::jsonb,
          updated_at = NOW()
      WHERE scope = ${params.scope}
        AND actor_id = ${actorId}
        AND tenant_scope = ${tenantScope}
        AND key = ${params.key}
        AND claim_generation = ${params.claimGeneration};
    `;
    return Number(updated || 0) > 0;
  }

  async markUnknownExternalOperation(
    prisma: PrismaClientLike,
    params: {
      scope: string;
      actorId: string;
      tenantId?: string | null;
      key: string;
      claimGeneration: bigint;
      providerRequestRef?: string;
    },
  ): Promise<boolean> {
    const actorId = params.actorId || '__ANONYMOUS__';
    const tenantScope = normalizeTenantScope(params.tenantId);

    const updated = await prisma.$executeRaw`
      UPDATE idempotency_record
      SET status = 'UNKNOWN',
          provider_request_ref = COALESCE(${params.providerRequestRef ?? null}, provider_request_ref),
          last_error_code = ${ServiceHubErrorCode.OPERATION_OUTCOME_UNKNOWN},
          updated_at = NOW()
      WHERE scope = ${params.scope}
        AND actor_id = ${actorId}
        AND tenant_scope = ${tenantScope}
        AND key = ${params.key}
        AND claim_generation = ${params.claimGeneration};
    `;
    return Number(updated || 0) > 0;
  }
}
