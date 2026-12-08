import {
  AI_COPILOT_DISCLAIMER,
  DisputeDossierSchema,
  validateProposalAgainstCaps,
  verifyClauseCitationsGrounded,
} from './dto/dispute-dossier.dto';

describe('DisputeDossier Schema & Groundedness Verification', () => {
  it('validates a complete DisputeDossier.v1 payload', () => {
    const parsed = DisputeDossierSchema.safeParse({
      caseId: 'case-1',
      aiAnalysisStatus: 'READY_FOR_REVIEW',
      dossierStatus: 'READY_FOR_REVIEW',
      disclaimer: AI_COPILOT_DISCLAIMER,
      imageAttachmentCount: 2,
      videoAttachmentCount: 1,
      chronologicalTimeline: [
        {
          timestamp: '2026-11-18T08:00:00Z',
          actor: 'CUSTOMER',
          event: 'Báo cáo sự cố rò rỉ nước.',
          evidenceRef: 'msg-1',
          isPublic: true,
        },
      ],
      contractClauseAnalysis: [
        {
          clauseNumber: 'Điều 5, Khoản 2',
          clauseTitle: 'Cam kết thời gian phản hồi SLA',
          agreementText: 'Bên A có nghĩa vụ cử nhân viên kỹ thuật xử lý sự cố trong vòng 02 giờ.',
          finding: 'VIOLATED',
          findingExplanation: 'Phản hồi chậm 3.5 giờ.',
        },
      ],
      penaltyAssessment: {
        contractType: 'B2B',
        claimedAmount: 2000000,
        maxPenaltyCap: 800000,
        maxRefundCap: 400000,
        capValidationSource: 'PenaltyCapValidatorService:rule-vn-commercial-law-8-percent',
        isPenaltyWithinCap: false,
        validationNote: 'Vượt trần phạt 8%.',
      },
      settlement: {
        proposedByAi: {
          suggestedActionType: 'FINE',
          suggestedPenaltyAmount: 500000,
          suggestedRefundAmount: 200000,
          rationale: 'Phạt trong ngưỡng 8%.',
        },
        humanOverride: {
          finalActionType: null,
          finalPenaltyAmount: null,
          overrideReason: null,
          reviewedBy: null,
          reviewedAt: null,
        },
      },
    });

    expect(parsed.success).toBe(true);
  });

  it('rejects LLM proposal exceeding maxPenaltyCap or maxRefundCap', () => {
    expect(
      validateProposalAgainstCaps(
        {
          suggestedActionType: 'FINE',
          suggestedPenaltyAmount: 1_500_000,
          suggestedRefundAmount: 200_000,
        },
        { maxPenaltyCap: 800_000, maxRefundCap: 500_000 },
      ).isValid,
    ).toBe(false);

    expect(
      validateProposalAgainstCaps(
        {
          suggestedActionType: 'FINE',
          suggestedPenaltyAmount: 500_000,
          suggestedRefundAmount: 900_000,
        },
        { maxPenaltyCap: 800_000, maxRefundCap: 500_000 },
      ).isValid,
    ).toBe(false);
  });

  it('verifies grounded clause citations and rejects fabricated quotes', () => {
    const sourceChunks = [
      {
        chunkKey: 'Điều 5, Khoản 2',
        contentChunk:
          'Bên A có nghĩa vụ cử nhân viên kỹ thuật xử lý sự cố khẩn cấp trong vòng 02 giờ kể từ khi nhận thông báo.',
      },
    ];

    expect(
      verifyClauseCitationsGrounded(
        [
          {
            clauseNumber: 'Điều 5, Khoản 2',
            quote: 'cử nhân viên kỹ thuật xử lý sự cố khẩn cấp trong vòng 02 giờ',
          },
        ],
        sourceChunks,
      ).isGrounded,
    ).toBe(true);

    expect(
      verifyClauseCitationsGrounded(
        [
          {
            clauseNumber: 'Điều 5, Khoản 2',
            quote: 'Bên A phải bồi thường gấp 10 lần tiền thuê nhà ngay lập tức.',
          },
        ],
        sourceChunks,
      ).isGrounded,
    ).toBe(false);
  });

  it('matches sub-chunk keys with (Phần X/Y) suffix and Phụ lục X citations', () => {
    const subChunkedSources = [
      {
        chunkKey: 'Điều 7: Quyền và nghĩa vụ (Phần 1/2)',
        contentChunk: 'Bên thuê phải thông báo trước 30 ngày nếu chấm dứt hợp đồng trước hạn.',
      },
      {
        chunkKey: 'Phụ lục A: Danh mục nội thất',
        contentChunk: 'Điều hòa Daikin 1HP tình trạng mới 100%.',
      },
    ];

    expect(
      verifyClauseCitationsGrounded(
        [
          {
            clauseNumber: 'Điều 7',
            quote: 'Bên thuê phải thông báo trước 30 ngày nếu chấm dứt hợp đồng trước hạn.',
          },
          {
            clauseNumber: 'Phụ lục A',
            quote: 'Điều hòa Daikin 1HP tình trạng mới 100%.',
          },
        ],
        subChunkedSources,
      ).isGrounded,
    ).toBe(true);
  });
});
