import {
  AiDisputeToolsService,
} from './ai-dispute.tools';
import { AiDisputeWorker } from './ai-dispute.worker';
import { AiDisputeLeasedWorker } from './ai-dispute-leased.worker';
import { AiDisputeService } from './ai-dispute.service';
import { ContractRagService } from './contract-rag.service';
import { EvidenceCollectorService } from './evidence-collector.service';
import { RuleBasedTimelineBuilder } from './rule-based-timeline.builder';
import { PenaltyCapValidatorService } from '../triggers/validators/penalty-cap-validator.service';
import { DISPUTE_SYSTEM_INSTRUCTION } from './prompts/dispute-prompts';
import { createEntityVault, GeminiSharedClientService } from '@app/common';

describe('AiDisputeToolsService, AiDisputeWorker & Shadow Mode 10-Trap Suite', () => {
  let toolsService: AiDisputeToolsService;
  let mockRagService: any;
  let mockSecureRpc: any;
  let mockPrisma: any;
  let mockInbox: any;
  let mockGeminiClient: any;
  let worker: AiDisputeWorker;
  let aiDisputeService: AiDisputeService;
  let mockOutbox: any;

  beforeEach(() => {
    mockRagService = {
      getClausesByKeys: jest.fn(),
      retrieveClauses: jest.fn(),
    };
    mockSecureRpc = {
      send: jest.fn(),
    };
    toolsService = new AiDisputeToolsService(
      mockRagService,
      {} as any,
      {} as any,
      mockSecureRpc,
    );

    mockPrisma = {
      violationCase: {
        findUnique: jest.fn(),
        updateMany: jest.fn(),
        update: jest.fn(),
      },
      documentVector: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
    };

    mockInbox = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };

    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue(undefined),
    };

    mockGeminiClient = {
      isConfigured: jest.fn().mockReturnValue(true),
      acquireRateLimitSlot: jest.fn().mockResolvedValue(true),
      releaseRateLimitSlot: jest.fn().mockResolvedValue(undefined),
      getRemainingAdminCapacity: jest.fn().mockResolvedValue(5),
      recordAdditionalRpmCall: jest.fn().mockResolvedValue(undefined),
      generateWithFailover: jest.fn(),
    };

    const evidenceCollector = new EvidenceCollectorService(
      mockPrisma,
      {} as any,
      mockSecureRpc,
      { get: () => 'servicehub-cloud' } as any,
    );
    const penaltyValidator = new PenaltyCapValidatorService();
    const ruleBasedBuilder = new RuleBasedTimelineBuilder();

    worker = new AiDisputeWorker(
      mockPrisma,
      mockInbox,
      evidenceCollector,
      mockRagService,
      penaltyValidator,
      ruleBasedBuilder,
      toolsService,
      {} as any,
      {} as any,
      {} as any,
      mockSecureRpc,
      mockGeminiClient,
    );

    aiDisputeService = new AiDisputeService(
      mockPrisma,
      mockOutbox,
      evidenceCollector,
      mockGeminiClient,
    );
  });

  it('locks caseId/contractId/providerId server-side across all 3 read-only tools and wraps output in EntityVault', async () => {
    const vault = createEntityVault();
    const scope = {
      caseId: 'case-locked',
      contractId: 'contract-locked',
      providerId: 'prov-locked',
    };

    mockRagService.getClausesByKeys.mockResolvedValue([
      {
        chunkKey: 'Điều 10',
        contentChunk: 'Liên hệ chủ nhà 0912345678 khi chấm dứt hợp đồng.',
      },
    ]);
    const clauseRes = await toolsService.executeReadOnlyTool(
      'get_contract_clause',
      { clauseKeys: ['Điều 10'], contractId: 'evil-override-id' },
      scope,
      vault,
    );
    expect(mockRagService.getClausesByKeys).toHaveBeenCalledWith(
      'contract-locked',
      ['Điều 10'],
    );
    expect(JSON.stringify(clauseRes.result)).not.toContain('0912345678');
    expect(JSON.stringify(clauseRes.result)).toContain('[[PHONE_1]]');

    mockSecureRpc.send.mockResolvedValueOnce({
      conversationId: 'conv-1',
      messages: [
        {
          id: 'm-old',
          senderRole: 'CUSTOMER',
          createdAt: '2026-11-01T00:00:00Z',
          body: 'Số CCCD của tôi là 079200001122',
        },
      ],
    });
    const msgRes = await toolsService.executeReadOnlyTool(
      'get_older_dispute_messages',
      { beforeTimestamp: '2026-11-10T00:00:00Z', caseId: 'evil-case' },
      scope,
      vault,
    );
    expect(mockSecureRpc.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cmd: expect.stringContaining('get-dispute-messages-internal') }),
      expect.objectContaining({ violationCaseId: 'case-locked' }),
      4000,
    );
    expect(JSON.stringify(msgRes.result)).not.toContain('079200001122');
    expect(JSON.stringify(msgRes.result)).toContain('[[CCCD_1]]');

    mockSecureRpc.send.mockResolvedValueOnce({
      contractId: 'contract-locked',
      overdueCount: 2,
      totalOverdueAmount: 3000000,
    });
    const billingRes = await toolsService.executeReadOnlyTool(
      'get_contract_billing_summary',
      { contractId: 'evil-contract' },
      scope,
      vault,
    );
    expect(mockSecureRpc.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cmd: 'billing.contract.summary' }),
      { contractId: 'contract-locked', providerId: 'prov-locked' },
      4000,
    );
    expect(billingRes.result.overdueCount).toBe(2);

    // Also supports single string clauseKeys emitted by some Gemini function calls
    mockRagService.getClausesByKeys.mockResolvedValueOnce([
      {
        chunkKey: 'Điều 9 (Bất khả kháng)',
        contentChunk: 'Miễn trừ trách nhiệm do thiên tai.',
      },
    ]);
    const singleStrRes = await toolsService.executeReadOnlyTool(
      'get_contract_clause',
      { clauseKeys: 'Điều 9' },
      scope,
      vault,
    );
    expect(mockRagService.getClausesByKeys).toHaveBeenCalledWith(
      'contract-locked',
      ['Điều 9'],
    );
    expect(singleStrRes.result.foundCount).toBe(1);
  });

  it('executes MAX_TOOL_TURNS = 1 when bucket >= 3 RPM and forces NONE when < 3 RPM', async () => {
    const baseCase = {
      id: 'case-tool-1',
      contractId: 'contract-1',
      providerId: 'prov-1',
      reportedBy: 'cust-1',
      status: 'REPORTED',
      description: 'Tranh chấp tiền điện và Điều 10',
      occurredAt: new Date('2026-11-18T08:00:00Z'),
      updatedAt: new Date('2026-11-18T08:00:00Z'),
      isAutoGenerated: false,
      violationRule: { id: 'rule-1', name: 'LATE_PAYMENT', targetType: 'CUSTOMER' },
      contract: {
        id: 'contract-1',
        contractNumber: 'HD-1',
        customerId: 'cust-1',
        providerId: 'prov-1',
        depositAmount: 5000000,
        termsParameters: { isB2B: true, monthlyPrice: 10000000 },
        services: [],
        revisions: [],
      },
      appeals: [],
      evidence: [],
      triggerExecution: null,
    };

    mockPrisma.violationCase.findUnique.mockResolvedValue(baseCase);
    mockRagService.retrieveClauses.mockResolvedValue({
      chunks: [
        {
          chunkKey: 'Điều 3',
          normalizedKey: 'dieu 3',
          contentChunk: 'Thanh toán tiền thuê hàng tháng từ ngày 01 đến ngày 05.',
          normalizedChunk: 'thanh toan tien thue hang thang tu ngay 01 den ngay 05.',
        },
      ],
      toc: ['Điều 3', 'Điều 10'],
      totalEstimatedTokens: 200,
      isFullContract: true,
      revision: 1,
    });
    mockRagService.getClausesByKeys.mockResolvedValue([
      {
        chunkKey: 'Điều 10',
        contentChunk: 'Mức phạt vi phạm tối đa 8% giá trị nghĩa vụ vi phạm.',
      },
    ]);

    // Turn 1 returns functionCall, Turn 2 returns final JSON
    mockGeminiClient.generateWithFailover
      .mockResolvedValueOnce({
        data: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: 'get_contract_clause',
                      args: { clauseKeys: ['Điều 10'] },
                    },
                  },
                ],
              },
            },
          ],
        },
        model: 'gemini-flash-lite-latest',
        latencyMs: 100,
        tier: 1,
      })
      .mockResolvedValueOnce({
        data: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      chronologicalTimeline: [
                        {
                          timestamp: '2026-11-18T08:00:00Z',
                          actor: 'CUSTOMER',
                          event: 'Báo cáo tranh chấp',
                          isPublic: true,
                        },
                      ],
                      contractClauseAnalysis: [
                        {
                          clauseNumber: 'Điều 10',
                          clauseTitle: 'Trần phạt vi phạm',
                          agreementText: 'Mức phạt vi phạm tối đa 8% giá trị nghĩa vụ vi phạm.',
                          finding: 'VIOLATED',
                          findingExplanation: 'Áp dụng mức phạt trong ngưỡng 8%.',
                        },
                      ],
                      proposedByAi: {
                        suggestedActionType: 'FINE',
                        suggestedPenaltyAmount: 500000,
                        suggestedRefundAmount: null,
                        rationale: 'Phạt 500.000 VNĐ (trong trần 800.000 VNĐ).',
                      },
                    }),
                  },
                ],
              },
            },
          ],
        },
        model: 'gemini-flash-lite-latest',
        latencyMs: 150,
        tier: 1,
      });

    const out = await worker.processCasePipeline({
      caseId: 'case-tool-1',
      adminId: 'admin-1',
    });

    expect(out?.dossier.aiAnalysisStatus).toBe('READY_FOR_REVIEW');
    expect(mockGeminiClient.recordAdditionalRpmCall).toHaveBeenCalledTimes(1);
    // Final turn must pass mode = NONE
    expect(mockGeminiClient.generateWithFailover.mock.calls[1][0].toolConfig).toEqual({
      functionCallingConfig: { mode: 'NONE' },
    });

    // When remaining capacity < 3 RPM, Turn 1 forces mode = NONE directly
    mockGeminiClient.generateWithFailover.mockClear();
    mockGeminiClient.getRemainingAdminCapacity.mockResolvedValueOnce(2);
    mockGeminiClient.generateWithFailover.mockResolvedValueOnce({
      data: {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    chronologicalTimeline: [],
                    contractClauseAnalysis: [
                      {
                        clauseNumber: 'Điều 3',
                        clauseTitle: 'Thanh toán',
                        agreementText: 'Thanh toán tiền thuê hàng tháng từ ngày 01 đến ngày 05.',
                        finding: 'UNCLEAR',
                        findingExplanation: 'Chưa đủ thông tin thanh toán.',
                      },
                    ],
                    proposedByAi: {
                      suggestedActionType: 'REQUEST_CORRECTION',
                      suggestedPenaltyAmount: null,
                      suggestedRefundAmount: null,
                      rationale: 'Đề nghị đối soát.',
                    },
                  }),
                },
              ],
            },
          },
        ],
      },
      model: 'gemini-flash-lite-latest',
      latencyMs: 100,
      tier: 1,
    });

    await worker.processCasePipeline({ caseId: 'case-tool-1', adminId: 'admin-1' });
    expect(mockGeminiClient.generateWithFailover).toHaveBeenCalledTimes(1);
    expect(mockGeminiClient.generateWithFailover.mock.calls[0][0].toolConfig).toEqual({
      functionCallingConfig: { mode: 'NONE' },
    });
  });

  it('Optimistic CAS prevents slow AI worker from overwriting an already resolved ViolationCase', async () => {
    const jobTs = '2026-12-03T10:00:00.000Z';
    mockPrisma.violationCase.updateMany
      .mockResolvedValueOnce({ count: 1 }) // ENQUEUED -> PROCESSING
      .mockResolvedValueOnce({ count: 0 }); // PROCESSING -> READY_FOR_REVIEW fails CAS (resolved!)

    mockPrisma.violationCase.findUnique.mockResolvedValue({
      id: 'case-cas',
      contractId: 'contract-1',
      providerId: 'prov-1',
      reportedBy: 'cust-1',
      status: 'RESOLVED',
      description: 'Đã giải quyết',
      occurredAt: new Date(),
      updatedAt: new Date(),
      isAutoGenerated: false,
      violationRule: { id: 'r1', name: 'OTHER', targetType: 'CUSTOMER' },
      contract: {
        id: 'contract-1',
        contractNumber: 'HD-1',
        customerId: 'cust-1',
        providerId: 'prov-1',
        depositAmount: null,
        termsParameters: {},
        services: [],
        revisions: [],
      },
      appeals: [],
      evidence: [],
      triggerExecution: null,
    });
    mockRagService.retrieveClauses.mockResolvedValue({
      chunks: [],
      toc: [],
      totalEstimatedTokens: 10,
      isFullContract: true,
      revision: 1,
    });
    mockGeminiClient.isConfigured.mockReturnValue(false); // fast Tier 3 path

    await worker.handleRequestedEvent({
      id: 'evt-1',
      specVersion: '1.0',
      eventType: 'ai.dispute.requested.v1',
      source: 'servicehub.contract',
      subject: 'case-cas',
      orderingKey: 'contract-1',
      aggregateType: 'ViolationCase',
      aggregateId: 'case-cas',
      aggregateRevision: 1,
      payload: {
        caseId: 'case-cas',
        adminId: 'admin-1',
        expectedJobTimestamp: jobTs,
      },
      occurredAt: jobTs,
    });

    // Socket emit must NOT be called if CAS count === 0
    expect(mockSecureRpc.send).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cmd: 'notifications.emitDisputeDossierReady' }),
      expect.anything(),
      expect.anything(),
    );
    expect(mockInbox.markProcessed).toHaveBeenCalledTimes(1);
  });

  it('Shadow Mode Trap (f): GET /ai-dossier in IDLE state returns 200-ready IDLE payload without error', async () => {
    mockPrisma.violationCase.findUnique.mockResolvedValue({
      id: 'case-idle',
      providerId: 'prov-1',
      reportedBy: 'cust-1',
      aiAnalysisStatus: null,
      aiDossier: null,
      aiDossierUpdatedAt: null,
      contract: { customerId: 'cust-1' },
    });

    const res = await aiDisputeService.getDossier({
      caseId: 'case-idle',
      actorUserId: 'admin-1',
      actorRole: 'ADMIN',
    });

    expect(res).toEqual({
      caseId: 'case-idle',
      aiAnalysisStatus: 'IDLE',
      dossier: null,
      evidenceMedia: {
        images: [],
        videos: [],
        maxAiImages: 5,
      },
      updatedAt: null,
    });
  });

  it('Shadow Mode Role Filter: strips penaltyAssessment & settlement for PROVIDER / CUSTOMER', async () => {
    mockPrisma.violationCase.findUnique.mockResolvedValue({
      id: 'case-scoped',
      providerId: 'prov-1',
      reportedBy: 'cust-1',
      aiAnalysisStatus: 'READY_FOR_REVIEW',
      aiDossierUpdatedAt: new Date('2026-12-03T10:00:00Z'),
      contract: { customerId: 'cust-1' },
      aiDossier: {
        caseId: 'case-scoped',
        aiAnalysisStatus: 'READY_FOR_REVIEW',
        dossierStatus: 'READY_FOR_REVIEW',
        disclaimer: 'AI chỉ hỗ trợ tổng hợp, không có giá trị pháp lý.',
        videoAttachmentCount: 1,
        chronologicalTimeline: [
          { timestamp: '2026-12-01T00:00:00Z', actor: 'CUSTOMER', event: 'Public event', isPublic: true },
          { timestamp: '2026-12-01T01:00:00Z', actor: 'ADMIN', event: 'Internal note', isPublic: false },
        ],
        contractClauseAnalysis: [{ clauseNumber: 'Điều 5', clauseTitle: 'SLA', agreementText: '...', finding: 'VIOLATED', findingExplanation: '...' }],
        penaltyAssessment: { maxPenaltyCap: 800000 },
        settlement: { proposedByAi: { suggestedActionType: 'FINE', suggestedPenaltyAmount: 500000 } },
      },
    });

    const providerView: any = await aiDisputeService.getDossier({
      caseId: 'case-scoped',
      actorUserId: 'user-prov-1',
      actorRole: 'PROVIDER',
      resolvedProviderId: 'prov-1',
    });

    expect(providerView.dossier.penaltyAssessment).toBeUndefined();
    expect(providerView.dossier.settlement).toBeUndefined();
    expect(providerView.dossier.chronologicalTimeline).toHaveLength(1);
    expect(providerView.dossier.contractClauseAnalysis).toHaveLength(1);
  });

  it('Shadow Mode Trap (i): GeminiSharedClientService always releases semaphore slot in finally on 8s timeout', async () => {
    const shared = new GeminiSharedClientService({ get: () => 'test-key' } as any);
    jest.spyOn(shared, 'callRawModel').mockRejectedValue(new Error('timeout of 8000ms exceeded'));

    const res = await shared.generateWithFailover({
      priority: 'ADMIN',
      primaryTimeoutMs: 8000,
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    });

    expect(res).toBeNull();
    expect((shared as any).inMemoryActiveCalls).toBe(0);
    await shared.onModuleDestroy();
  });

  it('Turn 2 pins to Turn 1 model via callRawModel, forwards functionCall.id, and ignores thought parts', async () => {
    mockPrisma.violationCase.findUnique.mockResolvedValue({
      id: 'case-turn2',
      contractId: 'contract-1',
      providerId: 'prov-1',
      reportedBy: 'cust-1',
      status: 'REPORTED',
      description: 'Cần tra thêm điều khoản 8',
      occurredAt: new Date(),
      updatedAt: new Date(),
      isAutoGenerated: false,
      violationRule: { id: 'r1', name: 'OTHER', targetType: 'CUSTOMER' },
      contract: {
        id: 'contract-1',
        contractNumber: 'HD-1',
        customerId: 'cust-1',
        providerId: 'prov-1',
        depositAmount: null,
        termsParameters: {},
        services: [],
        revisions: [],
      },
      appeals: [],
      evidence: [],
      triggerExecution: null,
    });
    mockRagService.retrieveClauses.mockResolvedValue({
      chunks: [],
      toc: ['Điều 8: Bồi thường'],
      totalEstimatedTokens: 50,
      isFullContract: false,
      revision: 1,
    });
    mockRagService.getClausesByKeys.mockResolvedValue([
      { chunkKey: 'Điều 8', contentChunk: 'Phí trễ hạn tối đa 8%.' },
    ]);

    mockGeminiClient.getRemainingAdminCapacity.mockResolvedValue(5);
    mockGeminiClient.generateWithFailover.mockResolvedValueOnce({
      data: {
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'call-99',
                    name: 'get_contract_clause',
                    args: { clauseKeys: ['Điều 8'] },
                  },
                },
              ],
            },
          },
        ],
      },
      model: 'gemini-2.5-flash',
      latencyMs: 120,
      tier: 1,
    });

    mockGeminiClient.callRawModel = jest.fn().mockResolvedValueOnce({
      candidates: [
        {
          content: {
            parts: [
              { thought: true, text: 'Drafting response {"draft":true}' },
              {
                text: JSON.stringify({
                  executiveSummary: 'Đã kiểm tra Điều 8.',
                  chronologicalTimeline: [],
                  contractClauseAnalysis: [
                    {
                      clauseNumber: 'Điều 8',
                      clauseTitle: 'Bồi thường',
                      agreementText: 'Phí trễ hạn tối đa 8%.',
                      finding: 'UNCLEAR',
                      findingExplanation: 'Cần đối soát thêm.',
                    },
                  ],
                  proposedByAi: {
                    suggestedActionType: 'REQUEST_CORRECTION',
                    suggestedPenaltyAmount: null,
                    suggestedRefundAmount: null,
                    rationale: 'Đề xuất đối soát.',
                  },
                }),
              },
            ],
          },
        },
      ],
    });

    const out = await worker.processCasePipeline({
      caseId: 'case-turn2',
      adminId: 'admin-1',
    });

    expect(mockGeminiClient.callRawModel).toHaveBeenCalledTimes(1);
    const turn2Call = mockGeminiClient.callRawModel.mock.calls[0][0];
    expect(turn2Call.model).toBe('gemini-2.5-flash');
    expect(turn2Call.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
    const toolResponseUserTurn = turn2Call.contents[turn2Call.contents.length - 1];
    expect(toolResponseUserTurn.parts[0].functionResponse.id).toBe('call-99');
    expect(out.dossier.dossierStatus).toBe('READY_FOR_REVIEW');
    expect(out.dossier.contractClauseAnalysis[0].clauseNumber).toBe('Điều 8');
  });

  it('completes in 1 turn when allowToolCalling=true and context is sufficient, and includes JSON schema in DISPUTE_SYSTEM_INSTRUCTION', async () => {
    expect(DISPUTE_SYSTEM_INSTRUCTION).toContain('chronologicalTimeline');
    expect(DISPUTE_SYSTEM_INSTRUCTION).toContain('contractClauseAnalysis');
    expect(DISPUTE_SYSTEM_INSTRUCTION).toContain('proposedByAi');

    mockPrisma.violationCase.findUnique.mockResolvedValue({
      id: 'case-1turn',
      contractId: 'contract-1',
      providerId: 'prov-1',
      reportedBy: 'cust-1',
      status: 'REPORTED',
      description: 'Vi phạm SLA 2 giờ',
      occurredAt: new Date(),
      updatedAt: new Date(),
      isAutoGenerated: false,
      violationRule: { id: 'r1', name: 'SLA_BREACH', targetType: 'PROVIDER' },
      contract: {
        id: 'contract-1',
        contractNumber: 'HD-1',
        customerId: 'cust-1',
        providerId: 'prov-1',
        depositAmount: 2000000,
        termsParameters: { isB2B: true, monthlyPrice: 10000000 },
        services: [],
        revisions: [],
      },
      appeals: [],
      evidence: [],
      triggerExecution: null,
    });
    mockRagService.retrieveClauses.mockResolvedValue({
      chunks: [
        {
          chunkKey: 'Điều 5, Khoản 2',
          normalizedKey: 'dieu 5 khoan 2',
          contentChunk: 'Bên A phải xử lý sự cố trong vòng 02 giờ.',
          normalizedChunk: 'ben a phai xu ly su co trong vong 02 gio.',
        },
      ],
      toc: ['Điều 5, Khoản 2'],
      totalEstimatedTokens: 50,
      isFullContract: true,
      revision: 1,
    });
    mockGeminiClient.getRemainingAdminCapacity.mockResolvedValue(6);
    mockGeminiClient.generateWithFailover.mockResolvedValueOnce({
      data: {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    chronologicalTimeline: [
                      {
                        timestamp: '2026-12-01T08:00:00Z',
                        actor: 'CUSTOMER',
                        event: 'Báo cáo trễ SLA.',
                        isPublic: true,
                      },
                    ],
                    contractClauseAnalysis: [
                      {
                        clauseNumber: 'Điều 5, Khoản 2',
                        clauseTitle: 'SLA',
                        agreementText: 'Bên A phải xử lý sự cố trong vòng 02 giờ.',
                        finding: 'VIOLATED',
                        findingExplanation: 'Phản hồi chậm hơn 2 giờ.',
                      },
                    ],
                    proposedByAi: {
                      suggestedActionType: 'WARNING',
                      suggestedPenaltyAmount: null,
                      suggestedRefundAmount: null,
                      rationale: 'Cảnh cáo vi phạm SLA.',
                    },
                  }),
                },
              ],
            },
          },
        ],
      },
      model: 'gemini-flash-lite-latest',
      latencyMs: 90,
      tier: 1,
    });

    const out = await worker.processCasePipeline({
      caseId: 'case-1turn',
      adminId: 'admin-1',
    });

    expect(mockGeminiClient.generateWithFailover).toHaveBeenCalledTimes(1);
    expect(mockGeminiClient.recordAdditionalRpmCall).not.toHaveBeenCalled();
    expect(out?.dossier.dossierStatus).toBe('READY_FOR_REVIEW');
  });

  it('AiDisputeService.dismissDossier marks dossier HUMAN_DISMISSED without altering ViolationCase.status', async () => {
    mockPrisma.violationCase.findUnique.mockResolvedValue({
      id: 'case-dismiss',
      aiAnalysisStatus: 'READY_FOR_REVIEW',
      aiDossier: {
        caseId: 'case-dismiss',
        dossierStatus: 'READY_FOR_REVIEW',
        settlement: {
          proposedByAi: {
            suggestedActionType: 'FINE',
            suggestedPenaltyAmount: 300000,
            suggestedRefundAmount: null,
            rationale: 'Đề xuất phạt',
          },
          humanOverride: {
            finalActionType: null,
            finalPenaltyAmount: null,
            overrideReason: null,
            reviewedBy: null,
            reviewedAt: null,
          },
        },
      },
    });
    mockPrisma.violationCase.update.mockResolvedValue({ id: 'case-dismiss' });

    const res = await aiDisputeService.dismissDossier({
      caseId: 'case-dismiss',
      adminId: 'admin-1',
      reason: 'Không đủ căn cứ từ AI',
    });

    expect(res.aiAnalysisStatus).toBe('HUMAN_DISMISSED');
    expect(res.dossierStatus).toBe('HUMAN_DISMISSED');
    expect(mockPrisma.violationCase.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'case-dismiss' },
        data: expect.objectContaining({
          aiAnalysisStatus: 'HUMAN_DISMISSED',
          aiDossier: expect.objectContaining({
            dossierStatus: 'HUMAN_DISMISSED',
          }),
        }),
      }),
    );
  });

  it('Model B LeasedWorkItem + Projection: AiDisputeWorker hands off AI pipeline via acceptLeased, AiDisputeLeasedWorker completes it, and AiDisputeToolsService reads ContractInvoiceSummaryProjection', async () => {
    const captured: any[] = [];
    const leasedPrisma: any = {
      ...mockPrisma,
      $queryRaw: jest.fn(),
      $transaction: jest.fn(async (cb: any) => cb(leasedPrisma)),
    };
    const leasedInbox: any = {
      acceptLeased: jest.fn(async (_tx: any, params: any) => {
        captured.push(params);
        return { duplicate: false };
      }),
      claimLeasedBatch: jest.fn(async () =>
        captured.length
          ? [
              {
                consumerName: 'ai-dispute-dossier-worker',
                source: 'servicehub.contract',
                messageId: '11111111-1111-4111-8111-111111111111',
                claimGeneration: 1n,
                payload: captured[0].payload,
              },
            ]
          : [],
      ),
      markExternalStatus: jest.fn().mockResolvedValue(true),
      completeLeased: jest.fn().mockResolvedValue(true),
    };
    const projSvc: any = {
      isProjectionReady: jest.fn().mockResolvedValue(true),
      getInvoiceSummariesByContract: jest.fn().mockResolvedValue({
        data: [
          { id: 'inv-1', status: 'OVERDUE', total: 400_000 },
          { id: 'inv-2', status: 'UNPAID', total: 200_000 },
        ],
      }),
    };

    const toolsWithProj = new AiDisputeToolsService(
      mockRagService,
      {} as any,
      {} as any,
      mockSecureRpc,
      projSvc,
    );
    const toolRes = await toolsWithProj.executeReadOnlyTool(
      'get_contract_billing_summary',
      {},
      { caseId: 'c1', contractId: 'ctr-1', providerId: 'prv-1' },
      createEntityVault(),
    );
    expect(toolRes.result.overdueCount).toBe(1);
    expect(toolRes.result.totalOverdueAmount).toBe(400_000);
    expect(toolRes.result.source).toBe('cqrs_projection');
    expect(mockSecureRpc.send).not.toHaveBeenCalled();

    const evidenceCollector = new EvidenceCollectorService(
      leasedPrisma,
      {} as any,
      mockSecureRpc,
      { get: () => 'servicehub-cloud' } as any,
    );
    const leasedWorkerHost = new AiDisputeWorker(
      leasedPrisma,
      leasedInbox,
      evidenceCollector,
      mockRagService,
      new PenaltyCapValidatorService(),
      new RuleBasedTimelineBuilder(),
      toolsWithProj,
      {} as any,
      {} as any,
      {} as any,
      mockSecureRpc,
      mockGeminiClient,
      projSvc,
    );
    const executeSpy = jest
      .spyOn(leasedWorkerHost, 'executeRequestedDossierPipeline')
      .mockResolvedValueOnce(undefined);

    await leasedWorkerHost.handleRequestedEvent({
      id: '11111111-1111-4111-8111-111111111111',
      specVersion: '1.0',
      eventType: 'ai.dispute.requested.v1',
      source: 'servicehub.contract',
      subject: 'case-modelb',
      orderingKey: 'contract-1',
      aggregateType: 'ViolationCase',
      aggregateId: '22222222-2222-4222-8222-222222222222',
      aggregateRevision: 1,
      payload: {
        caseId: '22222222-2222-4222-8222-222222222222',
        adminId: 'admin-1',
        expectedJobTimestamp: new Date().toISOString(),
      },
      occurredAt: new Date().toISOString(),
    });
    expect(leasedInbox.acceptLeased).toHaveBeenCalledTimes(1);
    expect(executeSpy).not.toHaveBeenCalled();

    const leasedWorker = new AiDisputeLeasedWorker(leasedPrisma, leasedInbox, leasedWorkerHost);
    const done = await leasedWorker.tick(3);
    expect(done).toBe(1);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(leasedInbox.markExternalStatus).toHaveBeenCalledWith(
      leasedPrisma,
      expect.objectContaining({ claimGeneration: 1n }),
      'SENT',
    );
    expect(leasedInbox.completeLeased).toHaveBeenCalledTimes(1);
    leasedWorker.onModuleDestroy();
  });
});
