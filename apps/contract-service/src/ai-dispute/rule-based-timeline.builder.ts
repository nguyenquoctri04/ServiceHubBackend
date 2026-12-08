import { Injectable } from '@nestjs/common';
import { DisputeCapResult } from '../triggers/validators/penalty-cap-validator.service';
import { ContractClauseChunk } from './contract-rag.service';
import {
  AI_COPILOT_DISCLAIMER,
  DisputeDossierDto,
} from './dto/dispute-dossier.dto';
import { CollectedCaseContext } from './evidence-collector.service';

@Injectable()
export class RuleBasedTimelineBuilder {
  /**
   * Tier 3 Deterministic Fallback Builder:
   * Builds a clean, schema-compliant DisputeDossierDto using only verified backend facts,
   * PostgreSQL tsvector clause hits, and PenaltyCapValidatorService calculations.
   */
  buildDegradedDossier(params: {
    context: CollectedCaseContext;
    clauses: ContractClauseChunk[];
    caps: DisputeCapResult;
    reason: string;
  }): DisputeDossierDto {
    const { context, clauses, caps, reason } = params;
    const { caseRecord, messages } = context;

    const timeline: DisputeDossierDto['chronologicalTimeline'] = [];

    if (caseRecord.triggerExecution) {
      timeline.push({
        timestamp: caseRecord.triggerExecution.createdAt.toISOString(),
        actor: 'SYSTEM',
        event: 'Hệ thống ghi nhận sự kiện kích hoạt tự động liên quan đến hợp đồng.',
        evidenceRef: `trigger-${caseRecord.triggerExecution.id}`,
        isPublic: true,
      });
    }

    timeline.push({
      timestamp: caseRecord.occurredAt.toISOString(),
      actor:
        caseRecord.reportedBy === caseRecord.contract.customerId
          ? 'CUSTOMER'
          : 'PROVIDER',
      event: `Báo cáo vi phạm (${caseRecord.violationRule?.name || 'Vi phạm hợp đồng'}): ${caseRecord.description.slice(0, 400)}`,
      evidenceRef: caseRecord.evidence?.[0]?.id
        ? `evidence-${caseRecord.evidence[0].id}`
        : null,
      isPublic: true,
    });

    for (const appeal of caseRecord.appeals || []) {
      timeline.push({
        timestamp: appeal.createdAt.toISOString(),
        actor:
          appeal.appellantId === caseRecord.contract.customerId
            ? 'CUSTOMER'
            : 'PROVIDER',
        event: `Yêu cầu không đồng ý / khiếu nại: ${appeal.reason.slice(0, 400)}`,
        evidenceRef: `appeal-${appeal.id}`,
        isPublic: true,
      });
    }

    for (const msg of messages) {
      const actor =
        msg.isSystem
          ? 'SYSTEM'
          : msg.senderRole === 'ADMIN'
            ? 'ADMIN'
            : msg.senderRole === 'PROVIDER'
              ? 'PROVIDER'
              : 'CUSTOMER';
      const content =
        msg.body?.trim() ||
        (msg.attachments?.length
          ? `[Đính kèm ${msg.attachments.length} tệp bằng chứng]`
          : 'Tin nhắn hội thoại');
      timeline.push({
        timestamp: msg.createdAt,
        actor,
        event: content.slice(0, 400),
        evidenceRef: `msg-${msg.id}`,
        isPublic: true,
      });
    }

    timeline.sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
    );

    const contractClauseAnalysis: DisputeDossierDto['contractClauseAnalysis'] =
      clauses.slice(0, 5).map((chunk) => ({
        clauseNumber: chunk.chunkKey,
        clauseTitle: chunk.chunkKey,
        agreementText: chunk.contentChunk.slice(0, 600),
        finding: 'UNCLEAR',
        findingExplanation:
          'Điều khoản đối chiếu tự động từ chỉ mục hợp đồng (cần Quản trị viên rà soát thủ công).',
      }));

    return {
      caseId: caseRecord.id,
      aiAnalysisStatus: 'DEGRADED_MANUAL_REVIEW',
      dossierStatus: 'DEGRADED_MANUAL_REVIEW',
      disclaimer: AI_COPILOT_DISCLAIMER,
      imageAttachmentCount: context.imageAttachmentCount,
      videoAttachmentCount: context.videoAttachmentCount,
      chronologicalTimeline: timeline.slice(0, 30),
      contractClauseAnalysis,
      penaltyAssessment: caps,
      settlement: {
        proposedByAi: {
          suggestedActionType: 'REQUEST_CORRECTION',
          suggestedPenaltyAmount: null,
          suggestedRefundAmount: null,
          rationale: `Chế độ dự phòng tất định (${reason}): Vui lòng Quản trị viên kiểm tra trực tiếp dòng thời gian, điều khoản hợp đồng và ngưỡng trần phạt trước khi chốt quyết định.`,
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
  }
}
