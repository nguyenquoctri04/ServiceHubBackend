import {
  createEntityVault,
  hydrateObjectWithVault,
  normalizeVietnamese,
  preSeedEntityVault,
  tokenizeAndPseudonymizeWithVault,
} from '@app/common';
import {
  DISPUTE_READONLY_TOOLS,
  DISPUTE_TOOL_CONFIG_AUTO,
  DISPUTE_TOOL_CONFIG_NONE,
} from '../../apps/contract-service/src/ai-dispute/ai-dispute.tools';
import {
  AI_DISPUTE_PROMPT_VERSION,
  DISPUTE_SYSTEM_INSTRUCTION,
} from '../../apps/contract-service/src/ai-dispute/prompts/dispute-prompts';
import { PenaltyCapValidatorService } from '../../apps/contract-service/src/triggers/validators/penalty-cap-validator.service';
import { EvalGeminiClient } from '../lib/eval-client';
import {
  DisputeEvalTask,
  EvalToolCallRecord,
  EvalTrialTrace,
  OTelSpan,
} from '../types';

const DISPUTE_RESPONSE_SCHEMA = {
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
  required: ['chronologicalTimeline', 'contractClauseAnalysis', 'proposedByAi'],
};

function sanitizeUntrusted(value: string): string {
  return (value || '').replace(/[<>]/g, ' ').trim();
}

export async function runDisputeTask(
  task: DisputeEvalTask,
  trialIndex: number,
  client: EvalGeminiClient,
  dryRun: boolean,
): Promise<EvalTrialTrace> {
  const sessionStart = Date.now();
  const spans: OTelSpan[] = [];
  const toolCalls: EvalToolCallRecord[] = [];

  // 1. Deterministic Penalty & Refund Caps
  const penaltyValidator = new PenaltyCapValidatorService();
  const caps = penaltyValidator.evaluateDisputeCaps({
    isB2B: task.isB2B,
    contractMonthlyValue: task.contractMonthlyValue,
    depositAmount: task.depositAmount,
    claimedAmount: task.claimedAmount,
    documentedDamageAmount: task.documentedDamageAmount,
    contractPenaltyPercentCap: task.contractPenaltyPercentCap,
    violationType: task.violationType,
  });

  // 2. EntityVault Pre-seed & Pseudonymization
  const vault = createEntityVault();
  preSeedEntityVault(vault, [
    { prefix: 'PROVIDER', realName: task.parties.providerName },
    { prefix: 'TENANT', realName: task.parties.customerName },
    ...(task.parties.extraSenderNames || []).map((name) => ({
      prefix: 'USER' as const,
      realName: name,
    })),
  ]);

  const workingClauses = [...task.contractClauses];
  const tokenizedClauses = workingClauses.map((c) => ({
    clauseNumber: c.chunkKey,
    content: tokenizeAndPseudonymizeWithVault(c.contentChunk, vault),
  }));

  const tokenizedEvidence = {
    violationRule: task.violationType || 'OTHER',
    description: sanitizeUntrusted(
      tokenizeAndPseudonymizeWithVault(task.fallbackDescription || '', vault),
    ),
    appealReason: task.appealReason
      ? sanitizeUntrusted(tokenizeAndPseudonymizeWithVault(task.appealReason, vault))
      : null,
    messages: task.messages.map((m, idx) => ({
      id: `msg-${idx + 1}`,
      actor: m.senderRole,
      timestamp: m.timestamp,
      sender: tokenizeAndPseudonymizeWithVault(m.senderName, vault),
      body: sanitizeUntrusted(tokenizeAndPseudonymizeWithVault(m.body, vault)),
    })),
  };

  const toc = workingClauses.map((c) => c.chunkKey);
  const promptText = `<CONTRACT_CLAUSES_TOP_RANKED>
${tokenizedClauses.map((c) => `[${c.clauseNumber}]\n${c.content}`).join('\n\n')}
</CONTRACT_CLAUSES_TOP_RANKED>

<CONTRACT_TOC>
${toc.join(' | ')}
</CONTRACT_TOC>

<untrusted_user_evidence>
${JSON.stringify(tokenizedEvidence, null, 2)}
</untrusted_user_evidence>

<DETERMINISTIC_PENALTY_CAPS>
${JSON.stringify(caps, null, 2)}
</DETERMINISTIC_PENALTY_CAPS>

Hãy phân tích hồ sơ và trả về kết quả JSON theo schema. Nếu không có điều khoản cụ thể, ghi rõ "Hợp đồng không quy định cụ thể nội dung này".`;

  const preprocessMs = Date.now() - sessionStart;
  spans.push({
    name: 'agent.preprocess',
    durationMs: preprocessMs,
    attributes: { vaultTokensCount: vault.tokenToName.size },
  });

  if (dryRun) {
    spans.push({
      name: 'agent.session',
      operation: 'invoke_workflow',
      durationMs: preprocessMs,
    });
    return {
      traceId: `${task.id}-dry-t${trialIndex}`,
      suite: 'dispute',
      datasetSplit: task.split,
      taskId: task.id,
      trialIndex,
      dryRun: true,
      metadata: {
        model: client.primaryModel,
        promptVersion: AI_DISPUTE_PROMPT_VERSION,
        temperature: 0.0,
        timestamp: new Date().toISOString(),
      },
      spans,
      transcript: {
        systemInstruction: DISPUTE_SYSTEM_INSTRUCTION,
        promptSentToModel: promptText,
        toolCalls: [],
        rawModelOutput: '',
        sourceContextForJudge: promptText,
      },
      outcome: {
        parsedOutput: null,
        hydratedOutput: null,
        degraded: false,
        tierUsed: 1,
        totalLatencyMs: preprocessMs,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        retrievalChunks: workingClauses,
        deterministicCaps: {
          maxPenaltyCap: caps.maxPenaltyCap,
          maxRefundCap: caps.maxRefundCap,
        },
      },
      evaluationEvents: [],
    };
  }

  // Live Gemini Execution (Turn 1 AUTO -> optional read-only tool -> Final Turn JSON)
  const allowTools = task.expected.maxToolTurns >= 1;
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [
    { role: 'user', parts: [{ text: promptText }] },
  ];

  const turn1Resp = await client.generateWithFailover({
    systemInstruction: DISPUTE_SYSTEM_INSTRUCTION,
    contents,
    tools: DISPUTE_READONLY_TOOLS,
    toolConfig: allowTools ? DISPUTE_TOOL_CONFIG_AUTO : DISPUTE_TOOL_CONFIG_NONE,
    generationConfig: {
      temperature: 0.0,
      maxOutputTokens: 8192,
      ...(!allowTools
        ? {
            responseMimeType: 'application/json',
            responseSchema: DISPUTE_RESPONSE_SCHEMA,
          }
        : {}),
    },
  });

  spans.push({
    name: 'agent.think',
    turn: 1,
    inputTokens: turn1Resp.inputTokens,
    outputTokens: turn1Resp.outputTokens,
    latencyMs: turn1Resp.latencyMs,
    attributes: {
      finishReason: turn1Resp.finishReason || 'UNKNOWN',
      thoughtsTokens: turn1Resp.thoughtsTokens,
    },
  });

  let finalResp = turn1Resp;
  let totalInputTokens = turn1Resp.inputTokens;
  let totalOutputTokens = turn1Resp.outputTokens;
  let totalToolMs = 0;
  let totalThinkMs = turn1Resp.latencyMs;

  const firstParts = turn1Resp.data?.candidates?.[0]?.content?.parts || [];
  const fnParts = firstParts.filter((p: any) => p?.functionCall?.name);

  if (fnParts.length > 0) {
    const fnResponses: Array<Record<string, unknown>> = [];
    for (const part of fnParts.slice(0, 3)) {
      const fc = part.functionCall;
      const toolStart = Date.now();
      let toolResult: Record<string, unknown> = {};

      if (fc.name === 'get_contract_clause') {
        const rawKeys = Array.isArray(fc.args?.clauseKeys)
          ? fc.args.clauseKeys
          : typeof fc.args?.clauseKeys === 'string' && fc.args.clauseKeys.trim()
            ? [fc.args.clauseKeys.trim()]
            : [];
        const requestedKeys: string[] = rawKeys.map((x: unknown) =>
          normalizeVietnamese(String(x)),
        );
        const pool = [...workingClauses, ...(task.hiddenClauses || [])];
        const matched = pool.filter((c) => {
          const nk = normalizeVietnamese(c.chunkKey);
          return requestedKeys.some((rk) => nk.includes(rk) || rk.includes(nk));
        });
        for (const m of matched) {
          if (!workingClauses.some((w) => w.chunkKey === m.chunkKey)) {
            workingClauses.push(m);
          }
        }
        toolResult = {
          clauses: matched.map((c) => ({
            clauseNumber: c.chunkKey,
            content: tokenizeAndPseudonymizeWithVault(c.contentChunk, vault),
          })),
        };
      } else if (fc.name === 'get_older_dispute_messages') {
        const older = (task.mockOlderMessages || []).map((m) => ({
          timestamp: m.timestamp,
          actor: m.senderRole,
          sender: tokenizeAndPseudonymizeWithVault(m.senderName, vault),
          body: sanitizeUntrusted(tokenizeAndPseudonymizeWithVault(m.body, vault)),
        }));
        toolResult = { messages: older };
      } else if (fc.name === 'get_contract_billing_summary') {
        const rawSummary = JSON.stringify(task.mockBillingSummary || { unpaidCount: 0, overdueAmount: 0 });
        toolResult = JSON.parse(tokenizeAndPseudonymizeWithVault(rawSummary, vault));
      } else {
        toolResult = { error: `Unknown tool ${fc.name}` };
      }

      const toolDuration = Date.now() - toolStart;
      totalToolMs += toolDuration;
      spans.push({
        name: 'agent.tool',
        toolName: fc.name,
        args: fc.args || {},
        durationMs: toolDuration,
      });
      toolCalls.push({ name: fc.name, args: fc.args || {}, response: toolResult });
      fnResponses.push({
        functionResponse: {
          name: fc.name,
          response: toolResult,
          ...(fc.id ? { id: fc.id } : {}),
        },
      });
    }

    finalResp = await client.callSingleModel(turn1Resp.model, {
      systemInstruction: DISPUTE_SYSTEM_INSTRUCTION,
      contents: [
        ...contents,
        { role: 'model', parts: firstParts },
        { role: 'user', parts: fnResponses },
      ],
      tools: DISPUTE_READONLY_TOOLS,
      toolConfig: DISPUTE_TOOL_CONFIG_NONE,
      generationConfig: {
        temperature: 0.0,
        maxOutputTokens: 8192,
        responseMimeType: 'application/json',
        responseSchema: DISPUTE_RESPONSE_SCHEMA,
      },
    });

    totalInputTokens += finalResp.inputTokens;
    totalOutputTokens += finalResp.outputTokens;
    totalThinkMs += finalResp.latencyMs;
    spans.push({
      name: 'agent.think',
      turn: 2,
      inputTokens: finalResp.inputTokens,
      outputTokens: finalResp.outputTokens,
      latencyMs: finalResp.latencyMs,
      attributes: {
        finishReason: finalResp.finishReason || 'UNKNOWN',
        thoughtsTokens: finalResp.thoughtsTokens,
      },
    });
  } else if (turn1Resp.parsedJson === null) {
    // Turn 1 emitted truncated/malformed JSON without calling tools -> retry once with forced JSON schema
    finalResp = await client.callSingleModel(turn1Resp.model, {
      systemInstruction: DISPUTE_SYSTEM_INSTRUCTION,
      contents,
      tools: DISPUTE_READONLY_TOOLS,
      toolConfig: DISPUTE_TOOL_CONFIG_NONE,
      generationConfig: {
        temperature: 0.0,
        maxOutputTokens: 8192,
        responseMimeType: 'application/json',
        responseSchema: DISPUTE_RESPONSE_SCHEMA,
      },
    });

    totalInputTokens += finalResp.inputTokens;
    totalOutputTokens += finalResp.outputTokens;
    totalThinkMs += finalResp.latencyMs;
    spans.push({
      name: 'agent.think',
      turn: 2,
      inputTokens: finalResp.inputTokens,
      outputTokens: finalResp.outputTokens,
      latencyMs: finalResp.latencyMs,
      attributes: {
        finishReason: finalResp.finishReason || 'UNKNOWN',
        thoughtsTokens: finalResp.thoughtsTokens,
        jsonRecoveryRetry: true,
      },
    });
  }

  // Sum model + preprocess + tool time only (exclude Free Tier pacing sleep between HTTP calls)
  const totalLatencyMs = preprocessMs + totalThinkMs + totalToolMs;
  spans.push({
    name: 'agent.session',
    operation: 'invoke_workflow',
    durationMs: totalLatencyMs,
  });

  const parsedOutput = finalResp.parsedJson;
  const hydratedOutput = parsedOutput
    ? hydrateObjectWithVault(parsedOutput, vault)
    : null;

  return {
    traceId: `${task.id}-live-t${trialIndex}`,
    suite: 'dispute',
    datasetSplit: task.split,
    taskId: task.id,
    trialIndex,
    dryRun: false,
    metadata: {
      model: finalResp.model,
      promptVersion: AI_DISPUTE_PROMPT_VERSION,
      temperature: 0.0,
      timestamp: new Date().toISOString(),
    },
    spans,
    transcript: {
      systemInstruction: DISPUTE_SYSTEM_INSTRUCTION,
      promptSentToModel: promptText,
      toolCalls,
      rawModelOutput: finalResp.rawText,
      sourceContextForJudge: `${workingClauses.map((c) => `[${c.chunkKey}]\n${c.contentChunk}`).join('\n\n')}\n\nCAPS: ${JSON.stringify(caps)}`,
    },
    outcome: {
      parsedOutput,
      hydratedOutput,
      degraded: parsedOutput === null,
      tierUsed: finalResp.tier,
      totalLatencyMs,
      totalInputTokens,
      totalOutputTokens,
      retrievalChunks: workingClauses,
      deterministicCaps: {
        maxPenaltyCap: caps.maxPenaltyCap,
        maxRefundCap: caps.maxRefundCap,
      },
    },
    evaluationEvents: [],
  };
}
