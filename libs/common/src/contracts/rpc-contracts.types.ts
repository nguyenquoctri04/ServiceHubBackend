import { OperationOwnerKey } from './amqp-headers.constants';

export type RpcCallProfile = 'FAST' | 'DEFAULT' | 'HEAVY';

export interface RpcCallOptions {
  profile?: RpcCallProfile;
  timeoutMs?: number;
  deadlineEpochMs?: number;
  idempotencyKey?: string;
  retryable?: boolean;
  dependency?: string;
  allowFailOpenReplay?: boolean;
}

export const RPC_PROFILE_TIMEOUT_MS: Record<RpcCallProfile, number> = {
  FAST: 3_000,
  DEFAULT: 8_000,
  HEAVY: 15_000,
};

export interface GetOperationStatusRpcRequest {
  owner: OperationOwnerKey;
  jobId: string;
  actorId: string;
  tenantId?: string | null;
}

export const OPERATIONS_RPC_PATTERNS = {
  GET_STATUS: 'operations.getStatus',
} as const;
