import { SetMetadata } from '@nestjs/common';
import type { RpcReplayPolicyMode } from '../../contracts/envelope.types';

export const RPC_REPLAY_POLICY_KEY = 'servicehub:rpc_replay_policy';

/**
 * D-07: Configures replay-store failure behavior for @MessagePattern handlers.
 * Global default is 'FAIL_CLOSED' (returns 503 REPLAY_STORE_UNAVAILABLE when Redis fails).
 * Only safe read-only RPCs should explicitly opt into @RpcReplayPolicy('FAIL_OPEN').
 */
export const RpcReplayPolicy = (mode: RpcReplayPolicyMode) =>
  SetMetadata(RPC_REPLAY_POLICY_KEY, mode);
