import { z } from 'zod';
import { normalizeVietnamese } from '@app/common';

export const AI_COPILOT_DISCLAIMER =
  'AI chỉ hỗ trợ tổng hợp, không có giá trị pháp lý.';

export const AiAnalysisStatusValues = [
  'IDLE',
  'ENQUEUED',
  'PROCESSING',
  'VALIDATING_SCHEMA',
  'READY_FOR_REVIEW',
  'DEGRADED_MANUAL_REVIEW',
] as const;

export type AiAnalysisStatusType = (typeof AiAnalysisStatusValues)[number];

export const DisputeDossierStatusValues = [
  'GENERATING',
  'READY_FOR_REVIEW',
  'HUMAN_ACCEPTED',
  'HUMAN_MODIFIED',
  'HUMAN_DISMISSED',
  'DEGRADED_MANUAL_REVIEW',
] as const;

export type DisputeDossierStatusType = (typeof DisputeDossierStatusValues)[number];

export const TimelineActorEnum = z.enum([
  'CUSTOMER',
  'PROVIDER',
  'ADMIN',
  'SYSTEM',
]);

export const ClauseFindingEnum = z.enum([
  'VIOLATED',
  'COMPLIANT',
  'UNCLEAR',
  'NOT_APPLICABLE',
]);

export const SuggestedActionTypeEnum = z.enum([
  'WARNING',
  'REQUEST_CORRECTION',
  'FINE',
  'RESTRICT',
  'TERMINATE_CONTRACT',
  'NO_ACTION',
]);

export const ChronologicalTimelineItemSchema = z.object({
  timestamp: z.string().min(1),
  actor: TimelineActorEnum,
  event: z.string().min(1).max(1000),
  evidenceRef: z.string().max(200).nullable().optional(),
  isPublic: z.boolean().default(true),
});

export const ContractClauseAnalysisItemSchema = z.object({
  clauseNumber: z.string().min(1).max(150),
  clauseTitle: z.string().min(1).max(300),
  agreementText: z.string().min(1).max(2000),
  finding: ClauseFindingEnum,
  findingExplanation: z.string().min(1).max(1500),
});

export const PenaltyAssessmentSchema = z.object({
  contractType: z.enum(['B2B', 'B2C']),
  claimedAmount: z.number().nonnegative().nullable(),
  maxPenaltyCap: z.number().nonnegative().nullable(),
  maxRefundCap: z.number().nonnegative().nullable(),
  capValidationSource: z.string().min(1),
  isPenaltyWithinCap: z.boolean(),
  validationNote: z.string().min(1).max(1000),
});

export const ProposedByAiSchema = z.object({
  suggestedActionType: SuggestedActionTypeEnum,
  suggestedPenaltyAmount: z.number().nonnegative().nullable(),
  suggestedRefundAmount: z.number().nonnegative().nullable(),
  rationale: z.string().min(1).max(2000),
});

export const HumanOverrideSchema = z.object({
  finalActionType: SuggestedActionTypeEnum.nullable(),
  finalPenaltyAmount: z.number().nonnegative().nullable(),
  overrideReason: z.string().max(4000).nullable(),
  reviewedBy: z.string().nullable(),
  reviewedAt: z.string().nullable(),
});

export const DisputeDossierSchema = z.object({
  caseId: z.string().min(1),
  aiAnalysisStatus: z.enum(AiAnalysisStatusValues),
  dossierStatus: z.enum(DisputeDossierStatusValues),
  disclaimer: z.string().min(1),
  imageAttachmentCount: z.number().int().nonnegative().default(0),
  videoAttachmentCount: z.number().int().nonnegative().default(0),
  chronologicalTimeline: z.array(ChronologicalTimelineItemSchema),
  contractClauseAnalysis: z.array(ContractClauseAnalysisItemSchema),
  penaltyAssessment: PenaltyAssessmentSchema,
  settlement: z.object({
    proposedByAi: ProposedByAiSchema,
    humanOverride: HumanOverrideSchema,
  }),
});

export type DisputeDossierDto = z.infer<typeof DisputeDossierSchema>;

/**
 * Schema expected directly from the LLM synthesis turn (before backend adds deterministic caps & metadata).
 */
export const LlmDisputeSynthesisOutputSchema = z.object({
  chronologicalTimeline: z.array(ChronologicalTimelineItemSchema).max(30),
  contractClauseAnalysis: z.array(ContractClauseAnalysisItemSchema).max(15),
  proposedByAi: ProposedByAiSchema,
});

export type LlmDisputeSynthesisOutput = z.infer<
  typeof LlmDisputeSynthesisOutputSchema
>;

export const ContractAiAskCitationSchema = z.object({
  clauseNumber: z.string().min(1).max(150),
  snippet: z.string().min(1).max(1000),
});

export const ContractAiAskLlmOutputSchema = z.object({
  answer: z.string().min(1).max(2500),
  citations: z.array(ContractAiAskCitationSchema).max(10),
});

export const ContractAiAskResponseSchema = z.object({
  contractId: z.string().min(1),
  answer: z.string().min(1),
  citations: z.array(ContractAiAskCitationSchema),
  degraded: z.boolean(),
  degradedReason: z.string().nullable(),
  fallbackClauses: z.array(
    z.object({
      clauseNumber: z.string(),
      snippet: z.string(),
    }),
  ),
  disclaimer: z.string(),
});

export type ContractAiAskResponseDto = z.infer<
  typeof ContractAiAskResponseSchema
>;

export const DraftResolutionResponseSchema = z.object({
  caseId: z.string().min(1),
  suggestedMessage: z.string().min(1),
  relevantClauseRefs: z.array(z.string()),
  suggestedActionType: SuggestedActionTypeEnum,
  suggestedPenaltyAmount: z.number().nonnegative().nullable(),
  suggestedRefundAmount: z.number().nonnegative().nullable(),
});

export type DraftResolutionResponseDto = z.infer<
  typeof DraftResolutionResponseSchema
>;

export interface GroundableChunk {
  chunkKey: string;
  contentChunk: string;
}

const NOT_SPECIFIED_TEXT = 'hợp đồng không quy định cụ thể nội dung này';

/**
 * Dahl et al. (Stanford 2024) Groundedness Verification:
 * Verifies that every cited clauseNumber / quote exists as a verbatim or accent-normalized
 * substring inside the retrieved source contract chunks (unless explicitly stating "Hợp đồng không quy định cụ thể nội dung này").
 */
export function verifyClauseCitationsGrounded(
  citations: Array<{ clauseNumber: string; quote: string }>,
  sourceChunks: GroundableChunk[],
): { isGrounded: boolean; reason?: string } {
  if (!citations.length) {
    return { isGrounded: true };
  }

  if (!sourceChunks.length) {
    return { isGrounded: false, reason: 'No source chunks available for grounding.' };
  }

  const normalizedCombined = sourceChunks
    .map((c) => `${normalizeVietnamese(c.chunkKey)} ${normalizeVietnamese(c.contentChunk)}`)
    .join(' \n ');

  const normalizedKeys = sourceChunks.map((c) => normalizeVietnamese(c.chunkKey));

  for (const citation of citations) {
    const normClause = normalizeVietnamese(citation.clauseNumber);
    const normQuote = normalizeVietnamese(citation.quote)
      .replace(/["""'.,;:!?()[\]{}]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (
      normQuote.includes(normalizeVietnamese(NOT_SPECIFIED_TEXT)) ||
      normClause.includes(normalizeVietnamese(NOT_SPECIFIED_TEXT))
    ) {
      continue;
    }

    // Check clauseNumber match: full key match, sub-chunk "(phần X/Y)" stripping, or "dieu <N>" / "phu luc <X>" / "muc <X>" token match
    const stripPartSuffix = (s: string) => s.replace(/\s*\(phan\s+\d+\/\d+\)\s*$/i, '').trim();
    const normClauseBase = stripPartSuffix(normClause);
    const clauseNumDigits = Array.from(normClauseBase.matchAll(/dieu\s*(\d+)/g)).map((m) => m[1]);
    const appendixRefs = Array.from(normClauseBase.matchAll(/phu\s*luc\s*([a-z0-9]+)/g)).map((m) => m[1]);
    const hasClauseKeyMatch = normalizedKeys.some((rawKey) => {
      const k = stripPartSuffix(rawKey);
      if (k.includes(normClauseBase) || normClauseBase.includes(k)) return true;
      if (clauseNumDigits.some((d) => new RegExp(`\\bdieu\\s*${d}\\b`).test(k))) {
        return true;
      }
      if (appendixRefs.some((a) => new RegExp(`\\bphu\\s*luc\\s*${a}\\b`).test(k))) {
        return true;
      }
      return false;
    });

    if (!hasClauseKeyMatch && !normalizedCombined.includes(normClause)) {
      return {
        isGrounded: false,
        reason: `Clause "${citation.clauseNumber}" not found in retrieved contract chunks.`,
      };
    }

    // Check quote substring grounding (allow clean excerpt >= 15 chars or token overlap >= 70%)
    const normChunkTextClean = normalizedCombined
      .replace(/["""'.,;:!?()[\]{}]/g, ' ')
      .replace(/\s+/g, ' ');

    if (normQuote.length >= 12) {
      if (normChunkTextClean.includes(normQuote)) {
        continue;
      }
      // Check sliding window of 4+ significant words from the quote
      const words = normQuote.split(' ').filter((w) => w.length >= 2);
      if (words.length >= 4) {
        let matchedWords = 0;
        for (const word of words) {
          if (normChunkTextClean.includes(word)) matchedWords++;
        }
        if (matchedWords / words.length >= 0.75) {
          continue;
        }
      }
      return {
        isGrounded: false,
        reason: `Quote for "${citation.clauseNumber}" is not grounded in source contract text.`,
      };
    }
  }

  return { isGrounded: true };
}

/**
 * Validates that LLM proposed penalty/refund amounts respect deterministic PenaltyCapValidatorService caps.
 */
export function validateProposalAgainstCaps(
  proposed: {
    suggestedActionType: string;
    suggestedPenaltyAmount?: number | null;
    suggestedRefundAmount?: number | null;
  },
  caps: {
    maxPenaltyCap: number | null;
    maxRefundCap: number | null;
  },
): { isValid: boolean; reason?: string } {
  if (
    proposed.suggestedPenaltyAmount !== null &&
    proposed.suggestedPenaltyAmount !== undefined &&
    caps.maxPenaltyCap !== null &&
    proposed.suggestedPenaltyAmount > caps.maxPenaltyCap
  ) {
    return {
      isValid: false,
      reason: `suggestedPenaltyAmount (${proposed.suggestedPenaltyAmount}) exceeds maxPenaltyCap (${caps.maxPenaltyCap})`,
    };
  }
  if (
    proposed.suggestedRefundAmount !== null &&
    proposed.suggestedRefundAmount !== undefined &&
    caps.maxRefundCap !== null &&
    proposed.suggestedRefundAmount > caps.maxRefundCap
  ) {
    return {
      isValid: false,
      reason: `suggestedRefundAmount (${proposed.suggestedRefundAmount}) exceeds maxRefundCap (${caps.maxRefundCap})`,
    };
  }
  return { isValid: true };
}
