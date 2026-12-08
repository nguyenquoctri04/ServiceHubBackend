import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client-contract';
import {
  AiDisputeEventPatterns,
  createEntityVault,
  extractGeminiCandidateText,
  GeminiSharedClientService,
  hydrateTextWithVault,
  OutboxService,
  preSeedEntityVault,
  RedisService,
  StructuredLogger,
  tokenizeAndPseudonymizeWithVault,
} from '@app/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  AI_COPILOT_DISCLAIMER,
  DisputeDossierDto,
  DraftResolutionResponseDto,
} from './dto/dispute-dossier.dto';
import { EvidenceCollectorService } from './evidence-collector.service';
import { DRAFT_RESOLUTION_SYSTEM_INSTRUCTION } from './prompts/dispute-prompts';

@Injectable()
export class AiDisputeService {
  private readonly logger = new Logger(AiDisputeService.name);
  private readonly structuredLogger = new StructuredLogger();
  private readonly inMemoryCaseRateLimits = new Map<string, number[]>();
  private readonly maxTriggersPerCasePerHour = 2;

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxService: OutboxService,
    private readonly evidenceCollector: EvidenceCollectorService,
    @Optional() private readonly geminiClient?: GeminiSharedClientService,
    @Optional() private readonly redisService?: RedisService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  /**
   * Triggers async AI Dispute Dossier generation (Admin-only).
   * Enforces max 2 triggers / caseId / hour, idempotency, and durable Outbox publishing.
   */
  async triggerDossierAnalysis(params: {
    caseId: string;
    adminId: string;
    claimedAmount?: number;
    includeEvidenceImages?: boolean;
  }): Promise<{
    caseId: string;
    aiAnalysisStatus: string;
    idempotencyKey: string;
  }> {
    const featureFlag =
      this.configService?.get<string>('FEATURE_AI_DISPUTE_PRE_ADJUDICATION') ??
      process.env.FEATURE_AI_DISPUTE_PRE_ADJUDICATION ??
      'true';
    if (featureFlag === 'false') {
      throw new RpcException({
        statusCode: 503,
        message: 'Tính năng AI Dispute Pre-Adjudication hiện đang tạm tắt.',
      });
    }

    const context = await this.evidenceCollector.collectCaseContext({
      caseId: params.caseId,
      includeEvidenceImages: false,
    });
    if (!context) {
      throw new RpcException({
        statusCode: 404,
        message: 'Không tìm thấy hồ sơ vi phạm.',
      });
    }

    const caseRow = await this.prisma.violationCase.findUnique({
      where: { id: params.caseId },
      select: {
        id: true,
        contractId: true,
        aiAnalysisStatus: true,
        aiDossier: true,
        aiDossierUpdatedAt: true,
      },
    });
    if (!caseRow) {
      throw new RpcException({
        statusCode: 404,
        message: 'Không tìm thấy hồ sơ vi phạm.',
      });
    }

    const includeEvidenceImages = Boolean(params.includeEvidenceImages);
    const claimedAmount =
      typeof params.claimedAmount === 'number' &&
      Number.isFinite(params.claimedAmount) &&
      params.claimedAmount > 0
        ? Math.round(params.claimedAmount)
        : null;

    const idempotencyKey = `ai-dispute:${params.caseId}:${context.evidenceCount}:${context.latestMsgTimestamp}`;

    if (
      caseRow.aiAnalysisStatus === 'ENQUEUED' ||
      caseRow.aiAnalysisStatus === 'PROCESSING'
    ) {
      return {
        caseId: params.caseId,
        aiAnalysisStatus: caseRow.aiAnalysisStatus,
        idempotencyKey,
      };
    }

    const existingDossierMeta =
      caseRow.aiDossier && typeof caseRow.aiDossier === 'object'
        ? (caseRow.aiDossier as Record<string, any>).__meta
        : null;

    if (
      caseRow.aiAnalysisStatus === 'READY_FOR_REVIEW' &&
      existingDossierMeta?.idempotencyKey === idempotencyKey &&
      existingDossierMeta?.claimedAmount === claimedAmount &&
      existingDossierMeta?.includeEvidenceImages === includeEvidenceImages
    ) {
      return {
        caseId: params.caseId,
        aiAnalysisStatus: 'READY_FOR_REVIEW',
        idempotencyKey,
      };
    }

    // Rate limit: max 2 triggers / caseId / hour
    const allowed = await this.checkCaseTriggerRateLimit(params.caseId);
    if (!allowed) {
      this.structuredLogger.warn(
        JSON.stringify({
          metric: 'ai_rate_limit_rejected_count',
          value: 1,
          flow: 'dispute_trigger',
          caseId: params.caseId,
        }),
        AiDisputeService.name,
      );
      throw new RpcException({
        statusCode: 429,
        message:
          'Mỗi vụ việc chỉ được kích hoạt phân tích AI tối đa 2 lần mỗi giờ.',
      });
    }

    const jobTimestamp = new Date();
    const subject = `${params.caseId}:${jobTimestamp.getTime()}:${randomUUID().slice(0, 8)}`;

    await this.prisma.$transaction(async (tx) => {
      await tx.violationCase.update({
        where: { id: params.caseId },
        data: {
          aiAnalysisStatus: 'ENQUEUED',
          aiDossierUpdatedAt: jobTimestamp,
          updatedAt: jobTimestamp,
        },
      });

      await this.outboxService.publishLocal(tx, {
        aggregateType: 'ViolationCase',
        aggregateId: params.caseId,
        aggregateRevision: Math.max(1, Math.floor(jobTimestamp.getTime() / 1000)),
        subject,
        orderingKey: caseRow.contractId,
        source: 'servicehub.contract',
        eventType: AiDisputeEventPatterns.REQUESTED,
        payload: {
          caseId: params.caseId,
          adminId: params.adminId,
          claimedAmount,
          includeEvidenceImages,
          idempotencyKey,
          expectedJobTimestamp: jobTimestamp.toISOString(),
        },
      });
    });

    return {
      caseId: params.caseId,
      aiAnalysisStatus: 'ENQUEUED',
      idempotencyKey,
    };
  }

  /**
   * Role-scoped GET dossier endpoint.
   * Returns 200 OK { caseId, aiAnalysisStatus: 'IDLE', dossier: null } when never triggered.
   * Strips penaltyAssessment & settlement and non-public timeline items for PROVIDER / CUSTOMER.
   */
  async getDossier(params: {
    caseId: string;
    actorUserId: string;
    actorRole: 'ADMIN' | 'PROVIDER' | 'CUSTOMER';
    resolvedProviderId?: string;
  }) {
    const caseRecord = await this.prisma.violationCase.findUnique({
      where: { id: params.caseId },
      select: {
        id: true,
        providerId: true,
        reportedBy: true,
        aiAnalysisStatus: true,
        aiDossier: true,
        aiDossierUpdatedAt: true,
        contract: {
          select: {
            customerId: true,
          },
        },
      },
    });

    if (!caseRecord) {
      throw new RpcException({
        statusCode: 404,
        message: 'Không tìm thấy hồ sơ vi phạm.',
      });
    }

    // Strict CaseAccessGuard enforcement in owning service
    if (params.actorRole === 'PROVIDER') {
      if (
        !params.resolvedProviderId ||
        caseRecord.providerId !== params.resolvedProviderId
      ) {
        throw new RpcException({
          statusCode: 403,
          message: 'Bạn không có quyền xem hồ sơ tranh chấp này.',
        });
      }
    } else if (params.actorRole === 'CUSTOMER') {
      if (caseRecord.contract.customerId !== params.actorUserId) {
        throw new RpcException({
          statusCode: 403,
          message: 'Bạn không có quyền xem hồ sơ tranh chấp này.',
        });
      }
    } else if (params.actorRole !== 'ADMIN') {
      throw new RpcException({
        statusCode: 403,
        message: 'Vai trò không được phép truy cập hồ sơ tranh chấp.',
      });
    }

    let evidenceMedia: { images: string[]; videos: string[]; maxAiImages: number } = {
      images: [],
      videos: [],
      maxAiImages: 5,
    };
    if (typeof this.evidenceCollector?.collectCaseContext === 'function') {
      try {
        const ctx = await this.evidenceCollector.collectCaseContext({
          caseId: params.caseId,
          includeEvidenceImages: false,
        });
        if (ctx) {
          evidenceMedia = {
            images: ctx.imageUrls ?? [],
            videos: ctx.videoUrls ?? [],
            maxAiImages: 5,
          };
        }
      } catch {
        // non-fatal media URL lookup
      }
    }

    const status = caseRecord.aiAnalysisStatus || 'IDLE';
    if (status === 'IDLE' || !caseRecord.aiDossier) {
      return {
        caseId: caseRecord.id,
        aiAnalysisStatus: status,
        dossier: null,
        evidenceMedia,
        updatedAt: caseRecord.aiDossierUpdatedAt?.toISOString() ?? null,
      };
    }

    const rawDossier = caseRecord.aiDossier as Record<string, any>;
    const { __meta: _ignoredMeta, ...cleanDossier } = rawDossier;

    if (params.actorRole === 'ADMIN') {
      return {
        caseId: caseRecord.id,
        aiAnalysisStatus: status,
        dossier: cleanDossier as DisputeDossierDto,
        evidenceMedia,
        updatedAt: caseRecord.aiDossierUpdatedAt?.toISOString() ?? null,
      };
    }

    // PROVIDER & CUSTOMER: strip penaltyAssessment, settlement, and internal timeline events
    const publicTimeline = Array.isArray(cleanDossier.chronologicalTimeline)
      ? cleanDossier.chronologicalTimeline.filter((e: any) => e?.isPublic !== false)
      : [];

    return {
      caseId: caseRecord.id,
      aiAnalysisStatus: status,
      dossier: {
        caseId: cleanDossier.caseId,
        aiAnalysisStatus: cleanDossier.aiAnalysisStatus,
        dossierStatus: cleanDossier.dossierStatus,
        disclaimer: cleanDossier.disclaimer || AI_COPILOT_DISCLAIMER,
        videoAttachmentCount: cleanDossier.videoAttachmentCount ?? 0,
        chronologicalTimeline: publicTimeline,
        contractClauseAnalysis: cleanDossier.contractClauseAnalysis ?? [],
      },
      evidenceMedia,
      updatedAt: caseRecord.aiDossierUpdatedAt?.toISOString() ?? null,
    };
  }

  /**
   * Generates a polite Vietnamese mediation draft message for Admin to insert into Conversation.tsx composer.
   * Never sends the message automatically; Admin edits and clicks Send.
   */
  async draftResolution(params: {
    caseId: string;
    adminId: string;
  }): Promise<DraftResolutionResponseDto> {
    const caseRecord = await this.prisma.violationCase.findUnique({
      where: { id: params.caseId },
      select: {
        id: true,
        aiAnalysisStatus: true,
        aiDossier: true,
        contract: {
          select: { contractNumber: true },
        },
      },
    });

    if (!caseRecord) {
      throw new RpcException({
        statusCode: 404,
        message: 'Không tìm thấy hồ sơ vi phạm.',
      });
    }

    const dossier = caseRecord.aiDossier as (DisputeDossierDto & { __meta?: any }) | null;
    if (!dossier) {
      throw new RpcException({
        statusCode: 409,
        message: 'Hồ sơ AI chưa sẵn sàng. Vui lòng chạy phân tích AI trước.',
      });
    }

    const relevantClauseRefs = (dossier.contractClauseAnalysis || [])
      .map((c) => c.clauseNumber)
      .filter(Boolean)
      .slice(0, 5);

    const proposed = dossier.settlement?.proposedByAi || {
      suggestedActionType: 'REQUEST_CORRECTION' as const,
      suggestedPenaltyAmount: null,
      suggestedRefundAmount: null,
      rationale: 'Đề nghị hai bên trao đổi thống nhất phương án khắc phục.',
    };

    const fallbackMessage = this.buildFallbackDraftMessage(
      caseRecord.contract.contractNumber,
      relevantClauseRefs,
      proposed,
    );

    if (!this.geminiClient || !this.geminiClient.isConfigured()) {
      return {
        caseId: params.caseId,
        suggestedMessage: fallbackMessage,
        relevantClauseRefs,
        suggestedActionType: proposed.suggestedActionType,
        suggestedPenaltyAmount: proposed.suggestedPenaltyAmount,
        suggestedRefundAmount: proposed.suggestedRefundAmount,
      };
    }

    const vault = createEntityVault();
    preSeedEntityVault(vault, [{ prefix: 'ADMIN', realName: params.adminId }]);
    const sanitizedDossierSummary = tokenizeAndPseudonymizeWithVault(
      JSON.stringify({
        contractNumber: caseRecord.contract.contractNumber,
        clauses: dossier.contractClauseAnalysis,
        timeline: (dossier.chronologicalTimeline || []).slice(-6),
        proposed,
      }),
      vault,
    );

    const aiCall = await this.geminiClient.generateWithFailover({
      priority: 'ADMIN',
      primaryTimeoutMs: 15000,
      failoverTimeoutMs: 15000,
      maxRetries: 1,
      systemInstruction: DRAFT_RESOLUTION_SYSTEM_INSTRUCTION,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Hãy soạn 1 đoạn biên bản hòa giải gửi hai bên trong phòng tranh chấp dựa trên dữ liệu sau:\n${sanitizedDossierSummary}`,
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 700,
      },
    });

    const rawDraft = extractGeminiCandidateText(aiCall?.data).trim();
    const suggestedMessage = rawDraft
      ? hydrateTextWithVault(rawDraft, vault)
      : fallbackMessage;

    return {
      caseId: params.caseId,
      suggestedMessage,
      relevantClauseRefs,
      suggestedActionType: proposed.suggestedActionType,
      suggestedPenaltyAmount: proposed.suggestedPenaltyAmount,
      suggestedRefundAmount: proposed.suggestedRefundAmount,
    };
  }

  /**
   * Marks an existing AI Dispute Dossier as HUMAN_DISMISSED when Admin rejects AI suggestions.
   * Does not modify ViolationCase.status or close the dispute conversation.
   */
  async dismissDossier(params: {
    caseId: string;
    adminId: string;
    reason?: string;
  }) {
    const caseRecord = await this.prisma.violationCase.findUnique({
      where: { id: params.caseId },
      select: {
        id: true,
        aiAnalysisStatus: true,
        aiDossier: true,
      },
    });

    if (!caseRecord) {
      throw new RpcException({
        statusCode: 404,
        message: 'Không tìm thấy hồ sơ vi phạm.',
      });
    }

    if (!caseRecord.aiDossier || typeof caseRecord.aiDossier !== 'object') {
      throw new RpcException({
        statusCode: 409,
        message: 'Chưa có hồ sơ AI để bác bỏ.',
      });
    }

    const now = new Date();
    const dossierObj = { ...(caseRecord.aiDossier as Record<string, any>) };
    dossierObj.dossierStatus = 'HUMAN_DISMISSED';
    dossierObj.aiAnalysisStatus = 'HUMAN_DISMISSED';
    dossierObj.settlement = {
      ...(dossierObj.settlement || {}),
      humanOverride: {
        ...(dossierObj.settlement?.humanOverride || {}),
        finalActionType: null,
        finalPenaltyAmount: null,
        overrideReason:
          params.reason?.trim() || 'Quản trị viên đã bác bỏ gợi ý AI.',
        reviewedBy: params.adminId,
        reviewedAt: now.toISOString(),
      },
    };

    await this.prisma.violationCase.update({
      where: { id: params.caseId },
      data: {
        aiDossier: dossierObj as Prisma.InputJsonValue,
        aiAnalysisStatus: 'HUMAN_DISMISSED',
        aiDossierUpdatedAt: now,
        updatedAt: now,
      },
    });

    this.structuredLogger.log(
      JSON.stringify({
        metric: 'ai_human_acceptance_rate',
        decision: 'HUMAN_DISMISSED',
        accepted: 0,
        caseId: params.caseId,
      }),
      AiDisputeService.name,
    );

    return {
      caseId: params.caseId,
      aiAnalysisStatus: 'HUMAN_DISMISSED',
      dossierStatus: 'HUMAN_DISMISSED',
    };
  }

  private buildFallbackDraftMessage(
    contractNumber: string,
    clauseRefs: string[],
    proposed: DisputeDossierDto['settlement']['proposedByAi'],
  ): string {
    const clausePart =
      clauseRefs.length > 0
        ? `các điều khoản liên quan (${clauseRefs.join(', ')})`
        : 'nội dung hợp đồng';
    const amountNotes: string[] = [];
    if (proposed.suggestedPenaltyAmount) {
      amountNotes.push(
        `mức phạt tham khảo ${proposed.suggestedPenaltyAmount.toLocaleString('vi-VN')} VNĐ`,
      );
    }
    if (proposed.suggestedRefundAmount) {
      amountNotes.push(
        `mức hoàn trả/bồi thường tham khảo ${proposed.suggestedRefundAmount.toLocaleString('vi-VN')} VNĐ`,
      );
    }

    return [
      `Kính gửi hai bên liên quan hợp đồng ${contractNumber},`,
      '',
      `Sau khi rà soát bằng chứng, dòng sự kiện và ${clausePart}, Ban Quản trị đề xuất phương án hòa giải: ${proposed.rationale}`,
      ...(amountNotes.length ? [`Chi tiết đề xuất: ${amountNotes.join('; ')}.`] : []),
      '',
      'Mời hai bên phản hồi ý kiến trong nhóm hội thoại này trước khi Quản trị viên ban hành quyết định chính thức.',
    ].join('\n');
  }

  async checkCaseTriggerRateLimit(caseId: string): Promise<boolean> {
    const now = Date.now();
    const windowMs = 60 * 60 * 1000; // 1 hour
    const key = `sh:ai:dispute:case:${caseId}:ratelimit`;
    const client = this.redisService?.getClient();

    if (client && client.status === 'ready') {
      try {
        await client.zremrangebyscore(key, 0, now - windowMs);
        const count = await client.zcard(key);
        if (count >= this.maxTriggersPerCasePerHour) return false;
        await client.zadd(key, now, `${now}-${Math.random()}`);
        await client.expire(key, 3700);
        return true;
      } catch {
        // fallback to in-memory
      }
    }

    const list = (this.inMemoryCaseRateLimits.get(caseId) || []).filter(
      (ts) => ts > now - windowMs,
    );
    if (list.length >= this.maxTriggersPerCasePerHour) {
      this.inMemoryCaseRateLimits.set(caseId, list);
      return false;
    }
    list.push(now);
    this.inMemoryCaseRateLimits.set(caseId, list);
    return true;
  }
}
