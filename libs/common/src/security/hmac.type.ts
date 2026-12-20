export type { SyncRpcMetaV2, IHmacDurableKeyResolver, RpcReplayPolicyMode } from '../contracts/envelope.types';

export interface SecureRpcMeta {
  sigVersion?: 1 | 2;
  service: string;
  keyId?: string;
  timestamp: number;
  requestId: string;
  pattern: string;
  deadlineEpochMs?: number;
  idempotencyKey?: string;
  traceparent?: string;
  tracestate?: string;
  signature: string;
}

export interface SecureRpcRequest<T = any> {
  meta: SecureRpcMeta;
  data: T;
}

export interface ServiceIdentity {
  name: string;
  secret: string;
}
