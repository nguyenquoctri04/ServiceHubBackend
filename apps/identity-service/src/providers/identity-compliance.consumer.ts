import { Controller, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy, EventPattern, MessagePattern, Payload } from '@nestjs/microservices';
import { Prisma, ProviderStatus } from '@prisma/client-identity';
import { CommandPatterns, ComplianceEventPatterns, EventAggregateTypes, EventEnvelope, InboxConsumerNames, InboxService, normalizeEventEnvelope, OutboxService, SecureRpcService, ServiceEventSources, TriggerRpcPatterns } from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import { IdentityProjectionProducerService } from '../projections/identity-projection-producer.service';

export interface PiiSafetyCheckResult {
  safeToPurge: boolean;
  contractId: string;
  customerId?: string | null;
  activeLegalHolds?: number;
  openViolationCases?: number;
  activeOtherContracts?: number;
  reason?: string;
}

@Injectable()
export class IdentityComplianceService {
  private readonly logger = new Logger(IdentityComplianceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    @Optional() @Inject('CONTRACT_SERVICE') private readonly contractClient?: ClientProxy,
    @Optional() private readonly secureRpc?: SecureRpcService,
    @Optional() private readonly outboxService?: OutboxService,
    @Optional() private readonly syncProducer?: IdentityProjectionProducerService,
  ) { }

  async handleProviderLockApproved(rawEnvelope: EventEnvelope<{
    decisionId: string;
    approvedBy: string;
    approvedAt?: string;
    contractId: string;
    providerId: string;
    violationCaseId?: string;
    restrictionId?: string;
    reason?: string;
  }>) {
    const envelope = normalizeEventEnvelope<{
      decisionId: string;
      approvedBy: string;
      approvedAt?: string;
      contractId: string;
      providerId: string;
      violationCaseId?: string;
      restrictionId?: string;
      reason?: string;
    }>(rawEnvelope);
    const consumerName = InboxConsumerNames.IDENTITY_PROVIDER_LOCK_APPROVED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ComplianceEventPatterns.PROVIDER_LOCK_APPROVED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return { deduplicated: true };

    const payload = envelope.payload;
    if (!payload?.providerId || !payload?.decisionId || !payload?.approvedBy) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return { suspended: false, reason: 'INVALID_APPROVAL_PAYLOAD' };
    }

    try {
      const outboxService = this.outboxService;
      if (!outboxService) throw new Error('Identity OutboxService unavailable; provider lock remains unconfirmed.');
      const provider = await this.prisma.$transaction(async (tx) => {
        const current = await tx.provider.findUnique({ where: { id: payload.providerId } });
        if (!current) {
          await this.inboxService.markProcessed(tx, consumerName, envelope.id);
          return null;
        }
        const updated = current.status === ProviderStatus.SUSPENDED
          ? current
          : await tx.provider.update({
              where: { id: current.id },
              data: { status: ProviderStatus.SUSPENDED, revision: { increment: 1 }, updatedAt: new Date() },
            });

        if (current.status !== ProviderStatus.SUSPENDED && this.syncProducer) {
          await this.syncProducer.enqueueProviderSynced(tx, updated);
        }

        // Always enqueue by decision id. This repairs a pre-existing suspended state
        // if the provider update succeeded before an older publisher emitted its event.
        await outboxService.publishLocal(tx, {
          aggregateType: EventAggregateTypes.PROVIDER,
          aggregateId: updated.id,
          aggregateRevision: updated.revision,
          orderingKey: updated.id,
          subject: `provider-lock:${payload.decisionId}`,
          idempotencyKey: `identity:provider-locked:${payload.decisionId}`,
          eventType: ComplianceEventPatterns.PROVIDER_LOCKED,
          payload: {
            decisionId: payload.decisionId,
            approvedBy: payload.approvedBy,
            approvedAt: payload.approvedAt,
            providerId: updated.id,
            contractId: payload.contractId,
            violationCaseId: payload.violationCaseId,
            restrictionId: payload.restrictionId,
            reason: payload.reason,
            adminApproved: true,
            status: ProviderStatus.SUSPENDED,
          },
        });
        await this.inboxService.markProcessed(tx, consumerName, envelope.id);
        return updated;
      });

      return { suspended: Boolean(provider), providerId: provider?.id };
    } catch (err: any) {
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      this.logger.error(`[handleProviderLockApproved] Failed for event ${envelope.id}: ${err?.message || err}`);
      throw err;
    }
  }

  /**
   * Tiếp nhận compliance.provider_locked.v1.
   * Tuân thủ Human Gate invariant: chỉ chuyển ProviderStatus.SUSPENDED khi Admin đã duyệt (adminApproved / enforced).
   */
  async handleProviderLocked(
    rawEnvelope: EventEnvelope<{
      providerId: string;
      contractId?: string;
      reason?: string;
      adminApproved?: boolean;
      enforced?: boolean;
      humanGateApproved?: boolean;
      approvedBy?: string;
    }>,
  ) {
    const envelope = normalizeEventEnvelope<{
      providerId: string;
      contractId?: string;
      reason?: string;
      adminApproved?: boolean;
      enforced?: boolean;
      humanGateApproved?: boolean;
      approvedBy?: string;
    }>(rawEnvelope);
    const consumerName = InboxConsumerNames.IDENTITY_PROVIDER_LOCK;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ComplianceEventPatterns.PROVIDER_LOCKED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) {
      return { deduplicated: true };
    }

    const payload = envelope.payload || ({} as any);
    if (!payload.providerId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return { skipped: true, reason: 'MISSING_PROVIDER_ID' };
    }

    try {
      const hasHumanApproval = Boolean(
        payload.adminApproved === true ||
        payload.enforced === true ||
        payload.humanGateApproved === true,
      );

      if (!hasHumanApproval) {
        this.logger.warn(
          `[HumanGate] Received ${ComplianceEventPatterns.PROVIDER_LOCKED} for provider ${payload.providerId} without Admin approval — keeping Provider status unchanged.`,
        );
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return { suspended: false, reason: 'AWAITING_HUMAN_GATE' };
      }

      const provider = await this.prisma.provider.findUnique({
        where: { id: payload.providerId },
        select: { id: true, status: true },
      });

      if (!provider) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return { suspended: false, reason: 'PROVIDER_NOT_FOUND' };
      }

      const runTx = <T>(fn: (tx: any) => Promise<T>): Promise<T> =>
        this.syncProducer
          ? this.syncProducer.runInTx(fn)
          : typeof (this.prisma as any).$transaction === 'function'
            ? (this.prisma as any).$transaction(fn)
            : fn(this.prisma);

      await runTx(async (tx) => {
        if (provider.status !== ProviderStatus.SUSPENDED) {
          const updatedProvider = await tx.provider.update({
            where: { id: provider.id },
            data: {
              status: ProviderStatus.SUSPENDED,
              revision: { increment: 1 },
              updatedAt: new Date(),
            },
          });
          if (this.syncProducer && updatedProvider) {
            await this.syncProducer.enqueueProviderSynced(tx, updatedProvider);
          }
        }

        await this.inboxService.markProcessed(tx, consumerName, envelope.id);
      });
      return { suspended: true, providerId: provider.id };
    } catch (err: any) {
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      this.logger.error(`[handleProviderLocked] Failed for event ${envelope.id}: ${err?.message || err}`);
      throw err;
    }
  }

  /**
   * Tiếp nhận compliance.pii_purged.v1 (NĐ 13/2023/NĐ-CP).
   * Bắt buộc gọi RPC cross-service kiểm tra lại LegalHold ACTIVE / ViolationCase mở / hợp đồng khác của khách
   * trước khi làm mờ ảnh và số giấy tờ trên IdentityDocument & IdentityVerification.
   */
  async handlePiiPurged(
    rawEnvelope: EventEnvelope<{
      contractId: string;
      contractNumber?: string;
      customerId?: string;
      purgedAt?: string;
      legalBasis?: string;
      executionId?: string;
    }>,
  ) {
    const envelope = normalizeEventEnvelope<{
      contractId: string;
      contractNumber?: string;
      customerId?: string;
      purgedAt?: string;
      legalBasis?: string;
      executionId?: string;
    }>(rawEnvelope);
    const consumerName = InboxConsumerNames.IDENTITY_PII_PURGE;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || ComplianceEventPatterns.PII_PURGED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) {
      return { deduplicated: true };
    }

    const payload = envelope.payload || ({} as any);
    if (!payload.contractId) {
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return { purged: false, reason: 'MISSING_CONTRACT_ID' };
    }

    try {
      if (!this.contractClient || !this.secureRpc) {
        throw new Error('CONTRACT_SERVICE RPC client or SecureRpcService unavailable — fail-closed for PII purge');
      }

      const safetyCheck = await this.secureRpc.send<PiiSafetyCheckResult>(
        this.contractClient,
        { cmd: TriggerRpcPatterns.CHECK_PII_SAFETY },
        { contractId: payload.contractId, customerId: payload.customerId },
        5000,
      );

      if (!safetyCheck?.safeToPurge) {
        this.logger.warn(
          `[PII Purge Blocked] Contract ${payload.contractId} failed safety check: ${safetyCheck?.reason || 'UNKNOWN'}`,
        );
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return { purged: false, blocked: true, reason: safetyCheck?.reason || 'UNSAFE' };
      }

      const targetIdentityId = payload.customerId || safetyCheck.customerId;
      if (!targetIdentityId) {
        await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
        return { purged: false, reason: 'MISSING_IDENTITY_ID' };
      }

      const verifications = await this.prisma.identityVerification.findMany({
        where: { identityId: targetIdentityId },
        select: { id: true },
      });

      const verificationIds = verifications.map((v) => v.id);
      const purgedAt = payload.purgedAt || new Date().toISOString();

      if (verificationIds.length > 0) {
        const purgedDate = new Date(purgedAt);
        await this.prisma.$transaction(async (tx) => {
          await tx.identityDocument.updateMany({
            where: { verificationId: { in: verificationIds } },
            data: {
              documentNumber: '***REDACTED_ND13***',
              fullName: 'REDACTED',
              dateOfBirth: null,
              gender: null,
              nationality: null,
              placeOfOrigin: null,
              placeOfResidence: null,
              issuingAuthority: null,
              frontImageUrl: null,
              backImageUrl: null,
              selfieImageUrl: null,
              frontImageHash: null,
              backImageHash: null,
              ocrRawData: {
                redacted: true,
                purgedAt,
                contractId: payload.contractId,
                legalBasis: payload.legalBasis || 'ND13/2023/ND-CP',
              } as Prisma.InputJsonValue,
            },
          });
          await tx.identityVerification.updateMany({
            where: { id: { in: verificationIds } },
            data: {
              providerResponse: {
                redacted: true,
                purgedAt,
                contractId: payload.contractId,
              } as Prisma.InputJsonValue,
            },
          });
          if (tx.identity?.update) {
            const erasedIdentity = await tx.identity.update({
              where: { id: targetIdentityId },
              data: {
                piiErasedAt: purgedDate,
                revision: { increment: 1 },
                updatedAt: new Date(),
              },
            });
            if (this.syncProducer && erasedIdentity) {
              await this.syncProducer.enqueuePiiErased(
                tx,
                targetIdentityId,
                erasedIdentity.revision ?? 1,
                purgedDate,
              );
            }
          }
        });
      } else if (this.prisma.identity?.update) {
        const purgedDate = new Date(purgedAt);
        const runTx = <T>(fn: (tx: any) => Promise<T>): Promise<T> =>
          this.syncProducer ? this.syncProducer.runInTx(fn) : fn(this.prisma);
        await runTx(async (tx) => {
          const erasedIdentity = await tx.identity.update({
            where: { id: targetIdentityId },
            data: {
              piiErasedAt: purgedDate,
              revision: { increment: 1 },
              updatedAt: new Date(),
            },
          });
          if (this.syncProducer && erasedIdentity) {
            await this.syncProducer.enqueuePiiErased(
              tx,
              targetIdentityId,
              erasedIdentity.revision ?? 1,
              purgedDate,
            );
          }
        });
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
      return {
        purged: true,
        identityId: targetIdentityId,
        redactedVerifications: verificationIds.length,
      };
    } catch (err: any) {
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      this.logger.error(`[handlePiiPurged] Failed for event ${envelope.id}: ${err?.message || err}`);
      throw err;
    }
  }

  /**
   * Durable Command consumer for `ExecutePiiErasure` (D-05 / §4.4):
   * Checks D-15 expiration, deduplicates by commandId via InboxService, and verifies
   * fail-closed safety + authorizationVersion against contract-service before redacting PII.
   */
  async handleExecutePiiErasureCommand(raw: any) {
    if (raw?.expiresAt) {
      const exp = new Date(raw.expiresAt).getTime();
      if (Number.isFinite(exp) && exp <= Date.now()) {
        return { purged: false, skipped: true, reason: 'COMMAND_EXPIRED' };
      }
    }

    const commandId = raw?.commandId || raw?.id;
    const source = raw?.source || ServiceEventSources.CONTRACT;
    const payload = raw?.payload || raw?.data || raw || {};
    const contractId = payload.contractId;
    const identityId = payload.identityId || payload.customerId;
    const authorizationVersion = payload.authorizationVersion;

    if (!commandId || !contractId) {
      return { purged: false, reason: 'MISSING_COMMAND_OR_CONTRACT' };
    }

    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName: InboxConsumerNames.IDENTITY_EXECUTE_PII_ERASURE_CMD,
      eventId: commandId,
      eventType: CommandPatterns.EXECUTE_PII_ERASURE,
      producer: source,
      orderingKey: identityId || contractId,
    });
    if (!claimed) {
      return { deduplicated: true };
    }

    try {
      if (!this.contractClient || !this.secureRpc) {
        throw new Error('CONTRACT_SERVICE RPC unavailable — fail-closed for ExecutePiiErasure');
      }

      const safetyCheck = await this.secureRpc.send<PiiSafetyCheckResult>(
        this.contractClient,
        { cmd: TriggerRpcPatterns.CHECK_PII_SAFETY },
        {
          contractId,
          identityId,
          customerId: identityId,
          authorizationVersion,
        },
        5000,
      );

      if (!safetyCheck?.safeToPurge) {
        await this.inboxService.markProcessed(this.prisma, 'identity-execute-pii-erasure-cmd', commandId);
        return { purged: false, blocked: true, reason: safetyCheck?.reason || 'UNSAFE' };
      }

      const targetIdentityId = identityId || safetyCheck.customerId;
      if (!targetIdentityId) {
        await this.inboxService.markProcessed(this.prisma, 'identity-execute-pii-erasure-cmd', commandId);
        return { purged: false, reason: 'MISSING_IDENTITY_ID' };
      }

      const purgedDate = new Date();
      const verifications = await this.prisma.identityVerification.findMany({
        where: { identityId: targetIdentityId },
        select: { id: true },
      });
      const verificationIds = verifications.map((v) => v.id);

      await this.prisma.$transaction(async (tx) => {
        if (verificationIds.length > 0) {
          await tx.identityDocument.updateMany({
            where: { verificationId: { in: verificationIds } },
            data: {
              documentNumber: '***REDACTED_ND13***',
              fullName: 'REDACTED',
              dateOfBirth: null,
              gender: null,
              nationality: null,
              placeOfOrigin: null,
              placeOfResidence: null,
              issuingAuthority: null,
              frontImageUrl: null,
              backImageUrl: null,
              selfieImageUrl: null,
              frontImageHash: null,
              backImageHash: null,
              ocrRawData: {
                redacted: true,
                purgedAt: purgedDate.toISOString(),
                contractId,
                authorizationVersion,
                legalBasis: payload.legalBasis || 'ND13/2023/ND-CP',
              } as Prisma.InputJsonValue,
            },
          });
          await tx.identityVerification.updateMany({
            where: { id: { in: verificationIds } },
            data: {
              providerResponse: {
                redacted: true,
                purgedAt: purgedDate.toISOString(),
                contractId,
                authorizationVersion,
              } as Prisma.InputJsonValue,
            },
          });
        }
        if (tx.identity?.update) {
          const erasedIdentity = await tx.identity.update({
            where: { id: targetIdentityId },
            data: {
              piiErasedAt: purgedDate,
              revision: { increment: 1 },
              updatedAt: purgedDate,
            },
          });
          if (this.syncProducer && erasedIdentity) {
            await this.syncProducer.enqueuePiiErased(
              tx,
              targetIdentityId,
              erasedIdentity.revision ?? 1,
              purgedDate,
            );
          }
        }
      });

      await this.inboxService.markProcessed(this.prisma, 'identity-execute-pii-erasure-cmd', commandId);
      return { purged: true, identityId: targetIdentityId, authorizationVersion };
    } catch (err: any) {
      await this.inboxService.markFailed(this.prisma, 'identity-execute-pii-erasure-cmd', commandId);
      throw err;
    }
  }
}

@Controller()
export class IdentityComplianceController {
  constructor(private readonly service: IdentityComplianceService) { }

  @EventPattern(ComplianceEventPatterns.PROVIDER_LOCK_APPROVED)
  onProviderLockApproved(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handleProviderLockApproved(envelope);
  }

  @EventPattern(ComplianceEventPatterns.PII_PURGED)
  onPiiPurged(@Payload() envelope: EventEnvelope<any>) {
    return this.service.handlePiiPurged(envelope);
  }

  @MessagePattern(CommandPatterns.EXECUTE_PII_ERASURE)
  onExecutePiiErasureCommand(@Payload() raw: any) {
    return this.service.handleExecutePiiErasureCommand(raw);
  }
}
