import { CanActivate, ExecutionContext, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { RpcException } from '@nestjs/microservices';
import { HmacService } from '../security/hmac.service';
import { ReplayProtectionService } from '../security/replay-protection.service';
import { isAllowedEventSource } from '../constants/event.patterns';
import { resolveEventHmacSecret, verifyCloudEventSignature } from '../reliability/outbox.service';
import { isLegacyEventCompatibilityRemoved } from '../constants/event.patterns';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';
import { RpcReplayPolicyMode } from '../contracts/envelope.types';
import { RPC_REPLAY_POLICY_KEY } from '../security/decorators/rpc-replay-policy.decorator';
import { COMMAND_REGISTRY } from '../contracts/registries/command.registry';

interface ServiceCredentialEnv {
  nameEnv: string;
  secretEnv: string;
  canonicalName: string;
}

const SERVICE_CREDENTIAL_ENVS: ServiceCredentialEnv[] = [
  { nameEnv: 'API_GATEWAY_NAME', secretEnv: 'API_GATEWAY_SECRET', canonicalName: 'api-gateway' },
  { nameEnv: 'IDENTITY_SERVICE_NAME', secretEnv: 'IDENTITY_SERVICE_SECRET', canonicalName: 'identity-service' },
  { nameEnv: 'CATALOG_SERVICE_NAME', secretEnv: 'CATALOG_SERVICE_SECRET', canonicalName: 'catalog-service' },
  { nameEnv: 'CONTRACT_SERVICE_NAME', secretEnv: 'CONTRACT_SERVICE_SECRET', canonicalName: 'contract-service' },
  { nameEnv: 'SIGNATURE_SERVICE_NAME', secretEnv: 'SIGNATURE_SERVICE_SECRET', canonicalName: 'signature-service' },
  { nameEnv: 'BILLING_SERVICE_NAME', secretEnv: 'BILLING_SERVICE_SECRET', canonicalName: 'billing-service' },
  { nameEnv: 'NOTIFICATION_SERVICE_NAME', secretEnv: 'NOTIFICATION_SERVICE_SECRET', canonicalName: 'notification-service' },
  { nameEnv: 'AUDIT_SERVICE_NAME', secretEnv: 'AUDIT_SERVICE_SECRET', canonicalName: 'audit-service' },
];

/**
 * HmacGuard — Pure authentication/integrity verifier (C2/ADR-006).
 * QUY TẮC BẮT BUỘC: KHÔNG BAO GIỜ tự gọi channel.ack() hay channel.nack().
 * Mọi settle ACK/NACK được thực hiện tập trung tại RmqConsumerReliabilityModule.
 */
@Injectable()
export class HmacGuard implements CanActivate {
  private readonly logger = new Logger(HmacGuard.name);

  constructor(
    private readonly hmacService: HmacService,
    private readonly replayProtection: ReplayProtectionService,
    private readonly config: ConfigService,
    @Optional() private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'rpc') {
      return true;
    }

    try {
      const request = context.switchToRpc().getData() as any;

      // 1. Durable Domain Event: Dual-read CloudEvents 1.0 lowercase (C2+) AND legacy camelCase
      const eventType = request?.type || request?.eventType;
      const specVersion = request?.specversion || request?.specVersion;
      if (specVersion && eventType) {
        if (!isAllowedEventSource(eventType, request.source)) {
          this.logger.warn(
            `HmacGuard: Untrusted CloudEvent source="${request.source}" for eventType="${eventType}"`,
          );
          throw new RpcException({
            statusCode: 401,
            errorCode: ServiceHubErrorCode.UNAUTHORIZED_EVENT_SOURCE,
            message: 'Untrusted event source',
            failureClass: 'SECURITY',
          });
        }

        // Lowercase C2 DurableEventEnvelope
        if (request?.eventsignature && request?.specversion) {
          const validV2 =
            typeof this.hmacService.verifyDurableEventSignature === 'function' &&
            this.hmacService.verifyDurableEventSignature(request);
          if (!validV2) {
            // Shared-key verification exists only for legacy envelopes during the drain window.
            const sharedSecret = isLegacyEventCompatibilityRemoved()
              ? undefined
              : resolveEventHmacSecret(this.config);
            if (!sharedSecret || !this.hmacService.verifyDurableEventSignature(request, sharedSecret)) {
              throw new RpcException({
                statusCode: 401,
                errorCode: ServiceHubErrorCode.INVALID_SIGNATURE,
                message: 'Invalid CloudEvent HMAC signature',
                failureClass: 'SECURITY',
              });
            }
          }
          return true;
        }

        // Legacy camelCase EventEnvelope fallback during rollout
        if (isLegacyEventCompatibilityRemoved()) {
          throw new RpcException({
            statusCode: 401,
            errorCode: ServiceHubErrorCode.INVALID_SIGNATURE,
            message: 'Legacy event envelopes are disabled',
            failureClass: 'SECURITY',
          });
        }
        const eventSecret = resolveEventHmacSecret(this.config);
        if (!verifyCloudEventSignature(request, eventSecret)) {
          this.logger.warn(
            `HmacGuard: Invalid or missing CloudEvent HMAC signature for eventType="${eventType}" id="${request.id}"`,
          );
          throw new RpcException({
            statusCode: 401,
            errorCode: ServiceHubErrorCode.INVALID_SIGNATURE,
            message: 'Invalid CloudEvent HMAC signature',
            failureClass: 'SECURITY',
          });
        }
        return true;
      }

      // 2. Durable Command Envelope (servicehub.commands)
      if (request?.commandId && request?.commandType && request?.targetService) {
        const contract = COMMAND_REGISTRY[request.commandType];
        if (!contract || contract.targetService !== request.targetService) {
          throw new RpcException({
            statusCode: 401,
            errorCode: ServiceHubErrorCode.UNAUTHORIZED_EVENT_SOURCE,
            message: 'Unknown or mismatched command contract',
            failureClass: 'SECURITY',
          });
        }
        const validCmd =
          typeof this.hmacService.verifyDurableCommandSignature === 'function' &&
          (this.hmacService.verifyDurableCommandSignature(request) ||
            (!isLegacyEventCompatibilityRemoved() &&
              this.hmacService.verifyDurableCommandSignature(request, resolveEventHmacSecret(this.config))));
        if (!validCmd) {
          throw new RpcException({
            statusCode: 401,
            errorCode: ServiceHubErrorCode.INVALID_SIGNATURE,
            message: 'Invalid Durable Command HMAC signature',
            failureClass: 'SECURITY',
          });
        }
        return true;
      }

      // 3. Synchronous RPC Request ({ meta, data })
      if (!request?.meta || request?.data === undefined) {
        this.logger.warn('HmacGuard: Invalid RPC envelope — missing meta or data');
        throw new RpcException({
          statusCode: 400,
          errorCode: ServiceHubErrorCode.VALIDATION_FAILED,
          message: 'Invalid RPC request',
          failureClass: 'PERMANENT',
        });
      }

      const { service, requestId, pattern, deadlineEpochMs } = request.meta;
      const secret = this.getSecret(service);

      if (!secret) {
        this.logger.warn(`HmacGuard: Unknown service="${service}"`);
        throw new RpcException({
          statusCode: 401,
          errorCode: ServiceHubErrorCode.INVALID_SIGNATURE,
          message: 'Unknown service',
          failureClass: 'SECURITY',
        });
      }

      const valid = this.hmacService.verifyRequest(request, secret);
      if (!valid) {
        this.logger.warn(`HmacGuard: Invalid HMAC signature for service="${service}"`);
        throw new RpcException({
          statusCode: 401,
          errorCode: ServiceHubErrorCode.INVALID_SIGNATURE,
          message: 'Invalid HMAC signature',
          failureClass: 'SECURITY',
        });
      }

      // 3-point deadline check (Point 2: immediately on RPC arrival before handler)
      if (typeof deadlineEpochMs === 'number' && Number.isFinite(deadlineEpochMs) && Date.now() > deadlineEpochMs) {
        throw new RpcException({
          statusCode: 504,
          errorCode: ServiceHubErrorCode.DEADLINE_EXCEEDED,
          message: 'Request deadline exceeded before execution',
          outcome: 'NOT_EXECUTED',
          failureClass: 'PERMANENT',
        });
      }

      // D-07: Global default FAIL_CLOSED; read-only RPCs opt into FAIL_OPEN via @RpcReplayPolicy('FAIL_OPEN')
      const replayPolicy: RpcReplayPolicyMode =
        this.reflector?.getAllAndOverride<RpcReplayPolicyMode>(RPC_REPLAY_POLICY_KEY, [
          context.getHandler(),
          context.getClass(),
        ]) || 'FAIL_CLOSED';

      await this.replayProtection.check(requestId, replayPolicy);

      const args = context.getArgs();
      args[0] = request.data;

      return true;
    } catch (err: any) {
      if (err instanceof RpcException) {
        throw err;
      }
      this.logger.error('HmacGuard: unexpected error', err?.stack ?? err);
      throw new RpcException({
        statusCode: 500,
        errorCode: ServiceHubErrorCode.INTERNAL_ERROR,
        message: err?.message ?? 'Guard error',
        failureClass: 'UNKNOWN',
      });
    }
  }

  private getSecret(serviceName: string): string | undefined {
    const normalized = String(serviceName || '').replace(/^urn:servicehub:/i, '');
    const credential = SERVICE_CREDENTIAL_ENVS.find(
      (item) =>
        this.config.get<string>(item.nameEnv) === serviceName ||
        this.config.get<string>(item.nameEnv) === normalized ||
        item.canonicalName === normalized,
    );

    if (!credential) {
      return undefined;
    }

    return this.config.get<string>(credential.secretEnv);
  }
}
