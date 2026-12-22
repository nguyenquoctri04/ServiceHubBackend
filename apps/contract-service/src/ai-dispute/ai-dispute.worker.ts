import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client-contract';
import {
  AiDisputeEventPatterns,
  canonicalJson,
  createEntityVault,
  EntityVault,
  EventAggregateTypes,
  EventEnvelope,
  normalizeEventEnvelope,
  extractGeminiCandidateText,
  GeminiSharedClientService,
  hydrateObjectWithVault,
  InboxService,
  NotificationPatterns,
  normalizeVietnamese,
  parseGeminiJsonOutput,
  preSeedEntityVault,
  ProviderIdentityPatterns,
  SecureRpcService,
  ServiceEventSources,
  StructuredLogger,
  tokenizeAndPseudonymizeWithVault,
} from '@app/common';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import {
  CONTRACT_PROJECTION_NAMES,
  ContractProjectionService,
} from '../projections/contract-projection.service';
import { PrismaService } from '../prisma/prisma.service';
import { PenaltyCapValidatorService } from '../triggers/validators/penalty-cap-validator.service';
import { AiDisputeToolsService, DISPUTE_READONLY_TOOLS, DISPUTE_TOOL_CONFIG_AUTO, DISPUTE_TOOL_CONFIG_NONE } from './ai-dispute.tools';
import {
  buildVietnameseOrTsQuery,
  ContractRagService,
} from './contract-rag.service';
import {
  AI_COPILOT_DISCLAIMER,
  DisputeDossierDto,
  LlmDisputeSynthesisOutputSchema,
  validateProposalAgainstCaps,
  verifyClauseCitationsGrounded,
} from './dto/dispute-dossier.dto';
import { EvidenceCollectorService } from './evidence-collector.service';
import { DISPUTE_SYSTEM_INSTRUCTION } from './prompts/dispute-prompts';
import { RuleBasedTimelineBuilder } from './rule-based-timeline.builder';

export interface AiDisputeRequestedPayload {
  caseId: string;
  adminId: string;
  claimedAmount?: number | null;
  includeEvidenceImages?: boolean;
  idempotencyKey?: string;
  expectedJobTimestamp: string;
}

const MAX_TOOL_TURNS = 1;

export const AI_DISPUTE_LEASED_CONSUMER = 'ai-dispute-dossier-worker';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

@Injectable()
export class AiDisputeWorker {
  private readonly logger = new Logger(AiDisputeWorker.name);
  private readonly structuredLogger = new StructuredLogger();

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly evidenceCollector: EvidenceCollectorService,
    private readonly contractRagService: ContractRagService,
    private readonly penaltyCapValidator: PenaltyCapValidatorService,
    private readonly ruleBasedBuilder: RuleBasedTimelineBuilder,
    private readonly toolsService: AiDisputeToolsService,
    @Inject('IDENTITY_SERVICE') private readonly identityClient: ClientProxy,
    @Inject('CATALOG_SERVICE') private readonly catalogClient: ClientProxy,
    @Inject('NOTIFICATION_SERVICE') private readonly notificationClient: ClientProxy,
    private readonly secureRpc: SecureRpcService,
    @Optional() private readonly geminiClient?: GeminiSharedClientService,
    @Optional() private readonly contractProjection?: ContractProjectionService,
  ) {}

  async executeRequestedDossierPipeline(
    envelope: EventEnvelope<AiDisputeRequestedPayload>,
  ): Promise<void> {
    const payload = (envelope.payload !== undefined ? envelope.payload : (envelope as any)?.data) as AiDisputeRequestedPayload;
    if (!payload?.caseId || !payload?.expectedJobTimestamp) {
      return;
    }

    const expectedTimestamp = new Date(payload.expectedJobTimestamp);

    // CAS transition: ENQUEUED -> PROCESSING only if timestamp matches & case is not already finalized
    const casClaim = await this.prisma.violationCase.updateMany({
      where: {
        id: payload.caseId,
        aiAnalysisStatus: 'ENQUEUED',
        aiDossierUpdatedAt: expectedTimestamp,
      },
      data: {
        aiAnalysisStatus: 'PROCESSING',
        updatedAt: new Date(),
      },
    });

    if (casClaim.count !== 1) {
      this.logger.warn(
        `[AiDisputeWorker] CAS ENQUEUED->PROCESSING skipped for case ${payload.caseId} (superseded or resolved).`,
      );
      return;
    }

    const result = await this.processCasePipeline({
      caseId: payload.caseId,
      adminId: payload.adminId,
      claimedAmount: payload.claimedAmount ?? null,
      includeEvidenceImages: Boolean(payload.includeEvidenceImages),
      idempotencyKey: payload.idempotencyKey,
    });

    if (!result) {
      return;
    }

    const finalStatus = result.dossier.aiAnalysisStatus;
    const persistedDossier = {
      ...result.dossier,
      __meta: {
        idempotencyKey: payload.idempotencyKey ?? null,
        claimedAmount: payload.claimedAmount ?? null,
        includeEvidenceImages: Boolean(payload.includeEvidenceImages),
      },
    };

    // Stage 5: Optimistic CAS write so slow worker never overwrites resolveDispute or a newer job
    const casWrite = await this.prisma.violationCase.updateMany({
      where: {
        id: payload.caseId,
        aiAnalysisStatus: 'PROCESSING',
        aiDossierUpdatedAt: expectedTimestamp,
        status: 'REPORTED',
      },
      data: {
        aiDossier: persistedDossier as unknown as Prisma.InputJsonValue,
        aiAnalysisStatus: finalStatus,
        aiDossierUpdatedAt: new Date(),
        updatedAt: new Date(),
      },
    });

    if (casWrite.count === 1) {
      await this.emitDossierReadySocket(
        payload.caseId,
        finalStatus,
        result.recipientUserIds,
      );
    } else {
      this.logger.warn(
        `[AiDisputeWorker] CAS PROCESSING->${finalStatus} skipped for case ${payload.caseId} (resolved or superseded during LLM execution).`,
      );
    }
  }

  async handleRequestedEvent(
    rawEnvelope: EventEnvelope<AiDisputeRequestedPayload>,
  ): Promise<void> {
    const envelope = normalizeEventEnvelope<AiDisputeRequestedPayload>(rawEnvelope);
    const consumerName = AI_DISPUTE_LEASED_CONSUMER;
    const eventType = envelope?.eventType || (envelope as any)?.type || AiDisputeEventPatterns.REQUESTED;

    // Model B (Leased Processing) in PostgreSQL runtime: accept in short TX & ACK RMQ immediately
    if (
      typeof (this.prisma as any).$queryRaw === 'function' &&
      typeof (this.inboxService as any).acceptLeased === 'function'
    ) {
      const payload = (envelope.payload !== undefined ? envelope.payload : (envelope as any)?.data ?? {}) as AiDisputeRequestedPayload;
      const payloadHash = createHash('sha256').update(canonicalJson(payload)).digest('hex');
      const rawAggId = String(payload?.caseId || envelope.aggregateId || envelope.id || '');
      const aggregateId = UUID_REGEX.test(rawAggId) ? rawAggId : ZERO_UUID;
      const acceptFn = async (tx: any) =>
        this.inboxService.acceptLeased(tx, {
          consumerName,
          source: envelope.source || ServiceEventSources.CONTRACT,
          messageId: envelope.id,
          messageKind: 'EVENT',
          messageType: eventType,
          payloadHash,
          aggregateType: envelope.aggregateType || EventAggregateTypes.VIOLATION_CASE,
          aggregateId,
          streamName: envelope.streamName ?? null,
          streamSequence:
            envelope.streamSequence !== undefined && envelope.streamSequence !== null
              ? BigInt(envelope.streamSequence)
              : null,
          durableRef: String(payload?.caseId || aggregateId),
          payload: {
            envelope: {
              ...envelope,
              eventType,
              payload,
            },
          },
        });
      await (typeof (this.prisma as any).$transaction === 'function'
        ? (this.prisma as any).$transaction(acceptFn)
        : acceptFn(this.prisma));
      return;
    }

    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });

    if (!claimed) {
      this.logger.debug(
        `[AiDisputeWorker] Event ${envelope.id} already processed. Skipping.`,
      );
      return;
    }

    const payload = envelope.payload;
    try {
      await this.executeRequestedDossierPipeline(envelope);
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (err: any) {
      this.logger.error(
        `[AiDisputeWorker] Pipeline failed for case ${payload?.caseId}: ${err?.message || err}`,
      );
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw err;
    }
  }

  /**
   * Executes Stages 1..5 in RAM and returns the validated/hydrated DisputeDossierDto.
   */
  async processCasePipeline(params: {
    caseId: string;
    adminId: string;
    claimedAmount?: number | null;
    includeEvidenceImages?: boolean;
    idempotencyKey?: string;
  }): Promise<{
    dossier: DisputeDossierDto;
    recipientUserIds: string[];
  } | null> {
    // Stage 1: Collect facts, messages (read-only RPC), and safe-gated evidence images
    const pipelineStart = Date.now();
    const context = await this.evidenceCollector.collectCaseContext({
      caseId: params.caseId,
      includeEvidenceImages: params.includeEvidenceImages,
    });
    if (!context) return null;

    const { caseRecord } = context;

    const emitMetrics = (tier: 1 | 2 | 3, status: string) => {
      this.structuredLogger.log(
        JSON.stringify({
          metrics: {
            ai_dispute_latency_ms: Date.now() - pipelineStart,
            ai_tier_usage_count: 1,
          },
          flow: 'dispute_worker',
          tier,
          status,
          caseId: caseRecord.id,
        }),
        AiDisputeWorker.name,
      );
    };

    // Stage 2: Contract clause retrieval (PostgreSQL tsvector OR-ranked + cross-ref)
    const searchSignal = [
      caseRecord.violationRule?.name || '',
      caseRecord.description,
      ...caseRecord.appeals.map((a) => a.reason),
      ...context.messages.map((m) => m.body || ''),
    ]
      .join(' ')
      .slice(0, 1000);

    const retrieval = await this.contractRagService.retrieveClauses({
      contractId: caseRecord.contractId,
      query: searchSignal,
      role: 'ADMIN',
      limit: 5,
    });

    // Optional Top-1 anonymized FEW_SHOT_DISPUTE precedent (scored from up to 5 candidates)
    const fewShotPrecedent = await this.fetchFewShotPrecedent(
      caseRecord.violationRule?.id,
      searchSignal,
    );

    // Stage 3: Deterministic Penalty & Refund Verification (PenaltyCapValidatorService)
    const contractMonthlyValue = await this.resolveContractMonthlyValue(
      caseRecord.contract,
    );
    const termsParams =
      caseRecord.contract.termsParameters &&
      typeof caseRecord.contract.termsParameters === 'object'
        ? (caseRecord.contract.termsParameters as Record<string, any>)
        : {};
    const snapshotObj =
      caseRecord.contract.revisions?.[0]?.termsSnapshot &&
      typeof caseRecord.contract.revisions[0].termsSnapshot === 'object'
        ? (caseRecord.contract.revisions[0].termsSnapshot as Record<string, any>)
        : {};
    const snapshotTermsParams =
      snapshotObj.termsParameters &&
      typeof snapshotObj.termsParameters === 'object'
        ? (snapshotObj.termsParameters as Record<string, any>)
        : {};
    const depositAmount =
      caseRecord.contract.depositAmount !== null &&
      caseRecord.contract.depositAmount !== undefined
        ? Number(caseRecord.contract.depositAmount)
        : null;

    const rawPenaltyCap =
      termsParams.maxPenaltyPercent ??
      termsParams.penaltyRate ??
      snapshotTermsParams.maxPenaltyPercent ??
      snapshotTermsParams.penaltyRate ??
      null;
    const contractPenaltyPercentCap =
      typeof rawPenaltyCap === 'number' && Number.isFinite(rawPenaltyCap)
        ? rawPenaltyCap
        : null;

    const caps = this.penaltyCapValidator.evaluateDisputeCaps({
      isB2B: Boolean(termsParams.isB2B ?? snapshotTermsParams.isB2B ?? false),
      contractMonthlyValue,
      depositAmount,
      claimedAmount: params.claimedAmount ?? null,
      violationType: caseRecord.violationRule?.name,
      contractPenaltyPercentCap,
    });

    // Resolve party identities & pre-seed EntityVault (Stage 4a)
    const { providerIdentityId, partyNames } = await this.resolvePartyMetadata(
      caseRecord.providerId,
      caseRecord.contract.customerId,
      context.messages.map((m) => m.senderId),
    );

    const recipientUserIds = Array.from(
      new Set(
        [params.adminId, caseRecord.contract.customerId, providerIdentityId].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    );

    if (!this.geminiClient || !this.geminiClient.isConfigured()) {
      emitMetrics(3, 'AI_NOT_CONFIGURED');
      return {
        dossier: this.ruleBasedBuilder.buildDegradedDossier({
          context,
          clauses: retrieval.chunks,
          caps,
          reason: 'AI_NOT_CONFIGURED',
        }),
        recipientUserIds,
      };
    }

    // Stage 4a & 4b: Pre-seed names into EntityVault & pseudonymize/tokenize all text
    const vault = createEntityVault();
    preSeedEntityVault(vault, [
      { prefix: 'PROVIDER', realName: partyNames.providerName },
      { prefix: 'TENANT', realName: partyNames.customerName },
      ...partyNames.extraSenderNames.map((realName) => ({
        prefix: 'USER' as const,
        realName,
      })),
    ]);

    const workingClauses = [...retrieval.chunks];
    const tokenizedClauses = workingClauses.map((c) => ({
      clauseNumber: c.chunkKey,
      content: tokenizeAndPseudonymizeWithVault(c.contentChunk, vault),
    }));

    const sanitizeUntrusted = (value: string) =>
      value.replace(/[<>]/g, ' ').trim();

    const tokenizedEvidence = {
      violationRule: caseRecord.violationRule?.name || 'OTHER',
      description: sanitizeUntrusted(
        tokenizeAndPseudonymizeWithVault(caseRecord.description, vault),
      ),
      appeals: caseRecord.appeals.map((a) => ({
        id: a.id,
        createdAt: a.createdAt.toISOString(),
        reason: sanitizeUntrusted(
          tokenizeAndPseudonymizeWithVault(a.reason, vault),
        ),
      })),
      triggerSnapshot: caseRecord.triggerExecution?.inputSnapshot || null,
      messages: context.messages.map((m) => ({
        id: m.id,
        actor:
          m.isSystem
            ? 'SYSTEM'
            : m.senderRole || (m.senderId === caseRecord.contract.customerId ? 'CUSTOMER' : 'PROVIDER'),
        timestamp: m.createdAt,
        body: m.body
          ? sanitizeUntrusted(tokenizeAndPseudonymizeWithVault(m.body, vault))
          : null,
        attachmentsCount: m.attachments?.length || 0,
      })),
      imageAttachmentCount: context.imageAttachmentCount,
      videoAttachmentCount: context.videoAttachmentCount,
    };

    // Lost-in-the-Middle Prompt Layout:
    // Primacy (Top clauses) -> Middle (Untrusted Evidence + Few-Shot) -> Recency (Deterministic Caps + JSON rules)
    const promptText = `<CONTRACT_CLAUSES_TOP_RANKED>
${tokenizedClauses.map((c) => `[${c.clauseNumber}]\n${c.content}`).join('\n\n')}
</CONTRACT_CLAUSES_TOP_RANKED>

<CONTRACT_TOC>
${retrieval.toc.join(' | ')}
</CONTRACT_TOC>

<untrusted_user_evidence>
${JSON.stringify(tokenizedEvidence, null, 2)}
</untrusted_user_evidence>

${fewShotPrecedent ? `<FEW_SHOT_DISPUTE>\n${fewShotPrecedent}\n</FEW_SHOT_DISPUTE>\n` : ''}
<DETERMINISTIC_PENALTY_CAPS>
${JSON.stringify(caps, null, 2)}
</DETERMINISTIC_PENALTY_CAPS>

Hãy phân tích hồ sơ và trả về kết quả JSON theo schema. Nếu không có điều khoản cụ thể, ghi rõ "Hợp đồng không quy định cụ thể nội dung này".`;

    const userParts: Array<Record<string, unknown>> = [{ text: promptText }];
    for (const img of context.evidenceImages) {
      userParts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64Data,
        },
      });
    }

    // Stage 4c: Adaptive Bounded Tool Calling (MAX_TOOL_TURNS = 1)
    let acquired = false;
    try {
      acquired = await this.geminiClient.acquireRateLimitSlot('ADMIN');
      if (!acquired) {
        this.structuredLogger.warn(
          JSON.stringify({
            metric: 'ai_rate_limit_rejected_count',
            value: 1,
            flow: 'dispute_worker',
            caseId: caseRecord.id,
          }),
          AiDisputeWorker.name,
        );
        emitMetrics(3, 'AI_RATE_LIMIT_OR_CIRCUIT_OPEN');
        return {
          dossier: this.ruleBasedBuilder.buildDegradedDossier({
            context,
            clauses: workingClauses,
            caps,
            reason: 'AI_RATE_LIMIT_OR_CIRCUIT_OPEN',
          }),
          recipientUserIds,
        };
      }

      const remainingCapacity =
        await this.geminiClient.getRemainingAdminCapacity();
      const allowToolCalling = remainingCapacity >= 3;

      const contents: Array<{
        role: 'user' | 'model';
        parts: Array<Record<string, unknown>>;
      }> = [{ role: 'user', parts: userParts }];

      const responseSchema = this.buildGeminiDossierResponseSchema();

      // Turn 1
      let turnResult = await this.geminiClient.generateWithFailover({
        priority: 'ADMIN',
        skipAcquireSlot: true,
        primaryTimeoutMs: 22000,
        failoverTimeoutMs: 22000,
        maxRetries: 2,
        systemInstruction: DISPUTE_SYSTEM_INSTRUCTION,
        contents,
        tools: DISPUTE_READONLY_TOOLS,
        toolConfig: allowToolCalling
          ? DISPUTE_TOOL_CONFIG_AUTO
          : DISPUTE_TOOL_CONFIG_NONE,
        generationConfig: {
          temperature: 0.0,
          maxOutputTokens: 4096,
          ...(!allowToolCalling
            ? {
                responseMimeType: 'application/json',
                responseSchema,
              }
            : {}),
        },
      });

      // Fallback once without function-calling tools if tool-enabled Turn 1 returned null and circuit is not open
      const circuitOpen =
        typeof (this.geminiClient as any).isCircuitOpen === 'function' &&
        (this.geminiClient as any).isCircuitOpen();
      if (!turnResult && allowToolCalling && !circuitOpen) {
        this.logger.warn(
          `[AiDisputeWorker] Tool-calling Turn 1 unavailable for case ${caseRecord.id}; retrying single-turn JSON synthesis without tools.`,
        );
        turnResult = await this.geminiClient.generateWithFailover({
          priority: 'ADMIN',
          skipAcquireSlot: true,
          primaryTimeoutMs: 22000,
          failoverTimeoutMs: 22000,
          maxRetries: 0,
          systemInstruction: DISPUTE_SYSTEM_INSTRUCTION,
          contents,
          toolConfig: DISPUTE_TOOL_CONFIG_NONE,
          generationConfig: {
            temperature: 0.0,
            maxOutputTokens: 4096,
            responseMimeType: 'application/json',
            responseSchema,
          },
        });
      }

      if (!turnResult) {
        emitMetrics(3, 'LLM_UNAVAILABLE');
        return {
          dossier: this.ruleBasedBuilder.buildDegradedDossier({
            context,
            clauses: workingClauses,
            caps,
            reason: 'LLM_UNAVAILABLE',
          }),
          recipientUserIds,
        };
      }

      // Check if Turn 1 emitted functionCalls (at most MAX_TOOL_TURNS = 1)
      const firstParts =
        turnResult.data?.candidates?.[0]?.content?.parts || [];
      const functionCallParts = firstParts.filter(
        (p: any) => p?.functionCall?.name,
      );

      if (functionCallParts.length > 0 && MAX_TOOL_TURNS >= 1) {
        const scope = {
          caseId: caseRecord.id,
          contractId: caseRecord.contractId,
          providerId: caseRecord.providerId,
        };

        const executedResponses = await Promise.all(
          functionCallParts.slice(0, 3).map(async (part: any) => {
            const fc = part.functionCall;
            const exec = await this.toolsService.executeReadOnlyTool(
              fc.name,
              fc.args,
              scope,
              vault,
            );
            for (const c of exec.extraClauses) {
              if (!workingClauses.some((w) => w.chunkKey === c.chunkKey)) {
                workingClauses.push({
                  chunkKey: c.chunkKey,
                  normalizedKey: c.chunkKey.toLowerCase(),
                  contentChunk: c.contentChunk,
                  normalizedChunk: c.contentChunk.toLowerCase(),
                });
              }
            }
            return {
              functionResponse: {
                name: fc.name,
                response: exec.result,
                ...(fc.id ? { id: fc.id } : {}),
              },
            };
          }),
        );

        await this.geminiClient.recordAdditionalRpmCall();

        // Final Turn: MUST stay on same model as Turn 1 (preserving thoughtSignature / tool_use context)
        // and force TOOL_CONFIG_NONE + JSON schema
        const finalContents = [
          ...contents,
          { role: 'model' as const, parts: firstParts },
          { role: 'user' as const, parts: executedResponses },
        ];

        let finalTurnData: any = null;
        const turn1Model = turnResult.model;
        if (typeof (this.geminiClient as any).callRawModel === 'function') {
          try {
            finalTurnData = await this.geminiClient.callRawModel({
              model: turn1Model,
              systemInstruction: DISPUTE_SYSTEM_INSTRUCTION,
              contents: finalContents,
              tools: DISPUTE_READONLY_TOOLS,
              toolConfig: DISPUTE_TOOL_CONFIG_NONE,
              generationConfig: {
                temperature: 0.0,
                maxOutputTokens: 4096,
                responseMimeType: 'application/json',
                responseSchema,
              },
              timeoutMs: 22000,
              maxRetries: 1,
            });
          } catch (err: any) {
            this.logger.warn(
              `[AiDisputeWorker] Final Turn on ${turn1Model} failed: ${err?.message || err}`,
            );
          }
        } else {
          const fallbackTurn = await this.geminiClient.generateWithFailover({
            priority: 'ADMIN',
            skipAcquireSlot: true,
            primaryTimeoutMs: 22000,
            failoverTimeoutMs: 22000,
            maxRetries: 1,
            systemInstruction: DISPUTE_SYSTEM_INSTRUCTION,
            contents: finalContents,
            tools: DISPUTE_READONLY_TOOLS,
            toolConfig: DISPUTE_TOOL_CONFIG_NONE,
            generationConfig: {
              temperature: 0.0,
              maxOutputTokens: 4096,
              responseMimeType: 'application/json',
              responseSchema,
            },
          });
          finalTurnData = fallbackTurn?.data ?? null;
        }

        if (!finalTurnData?.candidates?.length) {
          emitMetrics(3, 'LLM_FINAL_TURN_FAILED');
          return {
            dossier: this.ruleBasedBuilder.buildDegradedDossier({
              context,
              clauses: workingClauses,
              caps,
              reason: 'LLM_FINAL_TURN_FAILED',
            }),
            recipientUserIds,
          };
        }
        turnResult = {
          ...turnResult,
          data: finalTurnData,
        };
      }

      // Stage 5: Parse JSON (skipping thought parts), Zod validation, Cap Guard, Groundedness Check, De-tokenize
      const finalText = extractGeminiCandidateText(turnResult.data);
      const parsedJson = parseGeminiJsonOutput(finalText);
      const zodResult = LlmDisputeSynthesisOutputSchema.safeParse(parsedJson);

      if (!zodResult.success) {
        this.logger.warn(
          `[AiDisputeWorker] Zod validation failed for case ${caseRecord.id}: ${zodResult.error.message}`,
        );
        emitMetrics(3, 'ZOD_VALIDATION_FAILED');
        return {
          dossier: this.ruleBasedBuilder.buildDegradedDossier({
            context,
            clauses: workingClauses,
            caps,
            reason: 'ZOD_VALIDATION_FAILED',
          }),
          recipientUserIds,
        };
      }

      const capCheck = validateProposalAgainstCaps(
        zodResult.data.proposedByAi,
        caps,
      );
      if (!capCheck.isValid) {
        this.logger.warn(
          `[AiDisputeWorker] Proposal violated deterministic cap for case ${caseRecord.id}: ${capCheck.reason}`,
        );
        emitMetrics(3, 'PROPOSAL_EXCEEDED_DETERMINISTIC_CAP');
        return {
          dossier: this.ruleBasedBuilder.buildDegradedDossier({
            context,
            clauses: workingClauses,
            caps,
            reason: 'PROPOSAL_EXCEEDED_DETERMINISTIC_CAP',
          }),
          recipientUserIds,
        };
      }

      const hydrated = hydrateObjectWithVault(zodResult.data, vault);

      // Groundedness verification against retrieved + tool-fetched chunks
      const grounding = verifyClauseCitationsGrounded(
        hydrated.contractClauseAnalysis.map((c) => ({
          clauseNumber: c.clauseNumber,
          quote: c.agreementText,
        })),
        workingClauses,
      );

      if (!grounding.isGrounded) {
        this.logger.warn(
          `[AiDisputeWorker] Groundedness check rejected hallucination for case ${caseRecord.id}: ${grounding.reason}`,
        );
        emitMetrics(3, 'UNGROUNDED_CITATION');
        return {
          dossier: this.ruleBasedBuilder.buildDegradedDossier({
            context,
            clauses: workingClauses,
            caps,
            reason: 'UNGROUNDED_CITATION',
          }),
          recipientUserIds,
        };
      }

      const dossier: DisputeDossierDto = {
        caseId: caseRecord.id,
        aiAnalysisStatus: 'READY_FOR_REVIEW',
        dossierStatus: 'READY_FOR_REVIEW',
        disclaimer: AI_COPILOT_DISCLAIMER,
        imageAttachmentCount: context.imageAttachmentCount,
        videoAttachmentCount: context.videoAttachmentCount,
        chronologicalTimeline: hydrated.chronologicalTimeline,
        contractClauseAnalysis: hydrated.contractClauseAnalysis,
        penaltyAssessment: caps,
        settlement: {
          proposedByAi: {
            suggestedActionType: hydrated.proposedByAi.suggestedActionType,
            suggestedPenaltyAmount:
              hydrated.proposedByAi.suggestedPenaltyAmount ?? null,
            suggestedRefundAmount:
              hydrated.proposedByAi.suggestedRefundAmount ?? null,
            rationale: hydrated.proposedByAi.rationale,
          },
          humanOverride: {
            finalActionType: null,
            finalPenaltyAmount: null,
            overrideReason: null,
            reviewedBy: null,
            reviewedAt: null,
          },
        },
      };

      emitMetrics(turnResult.tier, 'READY_FOR_REVIEW');
      return { dossier, recipientUserIds };
    } finally {
      if (acquired) {
        await this.geminiClient.releaseRateLimitSlot();
      }
    }
  }

  private async resolveContractMonthlyValue(contract: {
    termsParameters: any;
    services: Array<{ servicePriceId: string; quantity: any }>;
    revisions?: Array<{ termsSnapshot: any }>;
  }): Promise<number | null> {
    const params =
      contract.termsParameters && typeof contract.termsParameters === 'object'
        ? (contract.termsParameters as Record<string, any>)
        : {};
    const snapshot =
      contract.revisions?.[0]?.termsSnapshot &&
      typeof contract.revisions[0].termsSnapshot === 'object'
        ? (contract.revisions[0].termsSnapshot as Record<string, any>)
        : {};
    const snapshotParams =
      snapshot.termsParameters && typeof snapshot.termsParameters === 'object'
        ? (snapshot.termsParameters as Record<string, any>)
        : {};
    const monthlyFromParams =
      params.monthlyPrice ?? snapshotParams.monthlyPrice ?? snapshot.monthlyPrice;
    if (
      typeof monthlyFromParams === 'number' &&
      Number.isFinite(monthlyFromParams) &&
      monthlyFromParams > 0
    ) {
      return monthlyFromParams;
    }

    const servicePriceIds = Array.from(
      new Set((contract.services || []).map((s) => s.servicePriceId).filter(Boolean)),
    );
    if (!servicePriceIds.length) return null;

    try {
      let priceDetails: any[] = [];
      if (
        this.contractProjection &&
        (await this.contractProjection.isProjectionReady(CONTRACT_PROJECTION_NAMES.CATALOG_PRICE))
      ) {
        const proj = await this.contractProjection.getCatalogPricesFromProjection(servicePriceIds);
        priceDetails = (proj.data || []).map((row: any) => ({
          id: row.id,
          price: row.price,
        }));
      }

      if (priceDetails.length < servicePriceIds.length) {
        priceDetails = await this.secureRpc.send<any[]>(
          this.catalogClient,
          { cmd: CustomerPatterns.GET_SERVICE_PRICE_DETAILS },
          { servicePriceIds },
          4000,
        );
      }

      if (Array.isArray(priceDetails) && priceDetails.length > 0) {
        let total = 0;
        for (const item of contract.services) {
          const detail = priceDetails.find((p) => p?.id === item.servicePriceId);
          const unitPrice = Number(detail?.price || 0);
          const qty = item.quantity ? Number(item.quantity) : 1;
          if (unitPrice > 0 && qty > 0) {
            total += unitPrice * qty;
          }
        }
        if (total > 0) return total;
      }
    } catch {
      // Fallback gracefully -> null (handled by evaluateDisputeCaps)
    }
    return null;
  }

  private async resolvePartyMetadata(
    providerId: string,
    customerId: string,
    senderIds: string[],
  ): Promise<{
    providerIdentityId: string | null;
    partyNames: {
      providerName: string | null;
      customerName: string | null;
      extraSenderNames: string[];
    };
  }> {
    let providerIdentityId: string | null = null;
    let providerName: string | null = null;
    let customerName: string | null = null;
    const extraSenderNames: string[] = [];

    try {
      if (
        this.contractProjection &&
        (await this.contractProjection.isProjectionReady(CONTRACT_PROJECTION_NAMES.PROVIDER))
      ) {
        const providers = await this.contractProjection.getProvidersByIdsFromProjection([providerId]);
        const provider = providers[0];
        if (provider) {
          providerIdentityId = provider.identityId || null;
          providerName =
            provider.providerName || provider.companyName || provider.representativeName || null;
        }
      }

      if (!providerIdentityId) {
        const provider = await this.secureRpc.send<any>(
          this.identityClient,
          { cmd: ProviderIdentityPatterns.GET_BY_ID },
          providerId,
          3000,
        );
        providerIdentityId = provider?.identityId || null;
        providerName =
          provider?.providerName || provider?.companyName || provider?.representativeName || null;
      }
    } catch {
      // ignore non-fatal identity lookup errors
    }

    const identityIds = Array.from(
      new Set([customerId, providerIdentityId, ...senderIds].filter((x): x is string => Boolean(x))),
    );
    if (identityIds.length > 0) {
      try {
        const namesMap: Record<string, string> = {};
        if (
          this.contractProjection &&
          (await this.contractProjection.isProjectionReady(CONTRACT_PROJECTION_NAMES.USER_DISPLAY))
        ) {
          const projUsers = await this.contractProjection.getUserDisplaysByIdsFromProjection(identityIds);
          for (const u of projUsers) {
            if (u.id && u.fullName) {
              namesMap[u.id] = u.fullName;
            }
          }
        }

        const missingIds = identityIds.filter((id) => !namesMap[id]);
        if (missingIds.length > 0) {
          const rpcMap = await this.secureRpc.send<Record<string, string>>(
            this.identityClient,
            { cmd: CustomerPatterns.GET_CONVERSATION_MEMBER_NAMES },
            {
              identityIds: missingIds,
              providerIdentityIds:
                providerIdentityId && missingIds.includes(providerIdentityId)
                  ? [providerIdentityId]
                  : [],
            },
            3000,
          );
          Object.assign(namesMap, rpcMap || {});
        }

        customerName = namesMap[customerId] || null;
        if (!providerName && providerIdentityId) {
          providerName = namesMap[providerIdentityId] || null;
        }
        for (const [id, name] of Object.entries(namesMap)) {
          if (id !== customerId && id !== providerIdentityId && name) {
            extraSenderNames.push(name);
          }
        }
      } catch {
        // ignore non-fatal lookup errors
      }
    }

    return {
      providerIdentityId,
      partyNames: {
        providerName,
        customerName,
        extraSenderNames,
      },
    };
  }

  private async fetchFewShotPrecedent(
    violationRuleId?: string,
    querySignal?: string,
  ): Promise<string | null> {
    if (!violationRuleId) return null;
    try {
      const docVectorRepo = this.prisma.documentVector;
      if (!docVectorRepo) return null;

      if (typeof docVectorRepo.findMany === 'function') {
        const candidates = await docVectorRepo.findMany({
          where: {
            docType: 'FEW_SHOT_DISPUTE',
            refId: violationRuleId,
          },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: { contentChunk: true, normalizedChunk: true },
        });
        if (!candidates?.length) return null;
        if (!querySignal || candidates.length === 1) {
          return candidates[0].contentChunk;
        }

        const tsTokens = buildVietnameseOrTsQuery(querySignal).keywords;
        if (!tsTokens.length) {
          return candidates[0].contentChunk;
        }

        let best = candidates[0];
        let bestScore = -1;
        for (const candidate of candidates) {
          const hay = normalizeVietnamese(
            candidate.normalizedChunk || candidate.contentChunk,
          );
          let score = 0;
          for (const token of tsTokens) {
            if (hay.includes(token)) score += 1;
          }
          if (score > bestScore) {
            bestScore = score;
            best = candidate;
          }
        }
        return best.contentChunk;
      }

      const row = await docVectorRepo.findFirst({
        where: {
          docType: 'FEW_SHOT_DISPUTE',
          refId: violationRuleId,
        },
        orderBy: { createdAt: 'desc' },
        select: { contentChunk: true },
      });
      return row?.contentChunk ?? null;
    } catch {
      return null;
    }
  }

  private async emitDossierReadySocket(
    caseId: string,
    status: string,
    recipientUserIds: string[],
  ): Promise<void> {
    if (!recipientUserIds.length) return;
    try {
      await this.secureRpc.send(
        this.notificationClient,
        { cmd: NotificationPatterns.EMIT_DISPUTE_DOSSIER_READY },
        {
          caseId,
          status,
          recipientUserIds,
          updatedAt: new Date().toISOString(),
        },
        3000,
      );
    } catch (err: any) {
      this.logger.warn(
        `[AiDisputeWorker] Failed emitting DISPUTE_DOSSIER_READY for case ${caseId}: ${err?.message || err}`,
      );
    }
  }

  private parseJsonSafe(rawText: string): unknown {
    if (!rawText) return null;
    let clean = rawText.trim();
    const match = clean.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (match) {
      clean = match[1].trim();
    }
    try {
      return JSON.parse(clean);
    } catch {
      return null;
    }
  }

  private buildGeminiDossierResponseSchema() {
    return {
      type: 'OBJECT',
      properties: {
        chronologicalTimeline: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              timestamp: { type: 'STRING' },
              actor: {
                type: 'STRING',
                enum: ['CUSTOMER', 'PROVIDER', 'ADMIN', 'SYSTEM'],
              },
              event: { type: 'STRING' },
              evidenceRef: { type: 'STRING' },
              isPublic: { type: 'BOOLEAN' },
            },
            required: ['timestamp', 'actor', 'event', 'isPublic'],
          },
        },
        contractClauseAnalysis: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              clauseNumber: { type: 'STRING' },
              clauseTitle: { type: 'STRING' },
              agreementText: { type: 'STRING' },
              finding: {
                type: 'STRING',
                enum: ['VIOLATED', 'COMPLIANT', 'UNCLEAR', 'NOT_APPLICABLE'],
              },
              findingExplanation: { type: 'STRING' },
            },
            required: [
              'clauseNumber',
              'clauseTitle',
              'agreementText',
              'finding',
              'findingExplanation',
            ],
          },
        },
        proposedByAi: {
          type: 'OBJECT',
          properties: {
            suggestedActionType: {
              type: 'STRING',
              enum: [
                'WARNING',
                'REQUEST_CORRECTION',
                'FINE',
                'RESTRICT',
                'TERMINATE_CONTRACT',
                'NO_ACTION',
              ],
            },
            suggestedPenaltyAmount: { type: 'NUMBER', nullable: true },
            suggestedRefundAmount: { type: 'NUMBER', nullable: true },
            rationale: { type: 'STRING' },
          },
          required: ['suggestedActionType', 'rationale'],
        },
      },
      required: [
        'chronologicalTimeline',
        'contractClauseAnalysis',
        'proposedByAi',
      ],
    };
  }
}
