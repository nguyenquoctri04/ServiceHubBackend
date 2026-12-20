import { GatewayTimeoutException } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { RpcCallProfile, RPC_PROFILE_TIMEOUT_MS } from '../contracts/rpc-contracts.types';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';

const MAX_REQUEST_DEADLINE_CAP_MS = 30_000;
const CLOCK_SKEW_GUARD_MS = 2_000;

export function mintDeadlineEpochMs(
  profile: RpcCallProfile = 'DEFAULT',
  overrideBudgetMs?: number,
): number {
  const rawBudget = overrideBudgetMs ?? RPC_PROFILE_TIMEOUT_MS[profile];
  const capped = Math.max(200, Math.min(rawBudget, MAX_REQUEST_DEADLINE_CAP_MS));
  return Date.now() + capped;
}

export function getRemainingDeadlineMs(
  deadlineEpochMs?: number,
  fallbackMs = RPC_PROFILE_TIMEOUT_MS.DEFAULT,
): number {
  if (typeof deadlineEpochMs !== 'number' || !Number.isFinite(deadlineEpochMs)) {
    return fallbackMs;
  }
  return deadlineEpochMs - Date.now();
}

export function clampTimeoutToDeadline(
  desiredMs: number,
  deadlineEpochMs?: number,
): number {
  if (typeof deadlineEpochMs !== 'number' || !Number.isFinite(deadlineEpochMs)) {
    return desiredMs;
  }
  const remaining = deadlineEpochMs - Date.now();
  return Math.min(desiredMs, remaining);
}

/**
 * 3-Point Deadline Check:
 * - Point 1: Gateway before RPC publish (NOT_EXECUTED)
 * - Point 2: Microservice on message entry before business logic (NOT_EXECUTED)
 * - Point 3: Immediately before irreversible side-effect (NOT_EXECUTED if not yet executed)
 */
export function assertDeadlineNotExpired(
  deadlineEpochMs: number | undefined,
  point: 'GATEWAY_PRE_PUBLISH' | 'SERVICE_ENTRY' | 'PRE_SIDE_EFFECT',
  transport: 'http' | 'rpc' = 'rpc',
): number {
  if (typeof deadlineEpochMs !== 'number' || !Number.isFinite(deadlineEpochMs)) {
    return RPC_PROFILE_TIMEOUT_MS.DEFAULT;
  }

  // Clamp upper bound against client/clock skew
  const maxAllowed = Date.now() + MAX_REQUEST_DEADLINE_CAP_MS + CLOCK_SKEW_GUARD_MS;
  const effectiveDeadline = Math.min(deadlineEpochMs, maxAllowed);
  const remaining = effectiveDeadline - Date.now();

  if (remaining <= 0) {
    const payload = {
      statusCode: 504,
      errorCode: ServiceHubErrorCode.DEADLINE_EXCEEDED,
      message: `End-to-end deadline expired at ${point}`,
      outcome: 'NOT_EXECUTED',
      retryable: false,
      failureClass: 'PERMANENT',
    };
    if (transport === 'http') {
      throw new GatewayTimeoutException(payload);
    }
    throw new RpcException(payload);
  }

  return remaining;
}
