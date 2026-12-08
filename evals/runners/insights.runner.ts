import {
  ProviderInsight,
  ProviderInsightSnapshot,
} from '../../apps/api-gateway/src/provider/insights/dto/provider-insight.dto';
import { GeminiProviderService } from '../../apps/api-gateway/src/provider/insights/gemini-provider.service';
import { ProviderInsightsService } from '../../apps/api-gateway/src/provider/insights/provider-insights.service';
import { EvalGeminiClient } from '../lib/eval-client';
import { EvalTrialTrace, InsightsEvalTask, OTelSpan } from '../types';

const INSIGHTS_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: { type: 'STRING' },
    revenueDrivers: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          claim: { type: 'STRING' },
          impactAmount: { type: 'NUMBER' },
          direction: {
            type: 'STRING',
            enum: ['POSITIVE', 'NEGATIVE', 'NEUTRAL'],
          },
          sourceRef: { type: 'STRING' },
          confidence: { type: 'NUMBER' },
        },
        required: ['claim', 'impactAmount', 'direction', 'sourceRef'],
      },
    },
    actionIntents: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'STRING' },
          priority: {
            type: 'STRING',
            enum: ['HIGH', 'MEDIUM', 'LOW'],
          },
          title: { type: 'STRING' },
          description: { type: 'STRING' },
          intentType: {
            type: 'STRING',
            enum: [
              'PREFILL_CONTRACT_AMENDMENT',
              'PREFILL_PAYMENT_REMINDER',
              'VIEW_CONTRACT_DETAIL',
              'VIEW_INVOICE_DETAIL',
            ],
          },
          targetRoute: { type: 'STRING' },
          prefilledPayload: { type: 'OBJECT' },
          requiresConfirmation: { type: 'BOOLEAN' },
        },
        required: ['id', 'title', 'description', 'intentType', 'targetRoute'],
      },
    },
  },
  required: ['summary', 'revenueDrivers', 'actionIntents'],
};

function buildDeterministicRuleInsight(
  snapshot: ProviderInsightSnapshot,
): ProviderInsight {
  // Call pure deterministic method on prototype without opening a Redis connection per eval task
  const protoService = Object.create(ProviderInsightsService.prototype);
  return protoService.generateDeterministicInsight(
    snapshot,
    'RULE_BASED',
    'Số liệu vận hành & doanh thu duy trì ổn định.',
  ) as ProviderInsight;
}

function buildInsightsPrompts(snapshot: ProviderInsightSnapshot): {
  systemInstruction: string;
  userPrompt: string;
} {
  // Call pure prompt builders on prototype without opening a Redis connection per eval task
  const protoGemini = Object.create(GeminiProviderService.prototype);
  const systemInstruction = protoGemini.buildSystemInstruction() as string;
  const userPrompt = protoGemini.buildUserPrompt(snapshot) as string;
  return { systemInstruction, userPrompt };
}

export async function runInsightsTask(
  task: InsightsEvalTask,
  trialIndex: number,
  client: EvalGeminiClient,
  dryRun: boolean,
): Promise<EvalTrialTrace> {
  const sessionStart = Date.now();
  const spans: OTelSpan[] = [];
  const snap = task.snapshot;

  const hasVariance =
    Math.abs(snap.revenue.deltaPercent) >= 5.0 ||
    (snap.contracts?.expiringCount ?? 0) > 0 ||
    (snap.violations?.reportedCount ?? 0) > 0;

  const { systemInstruction, userPrompt } = buildInsightsPrompts(snap);

  const preprocessMs = Date.now() - sessionStart;
  spans.push({
    name: 'agent.preprocess',
    durationMs: preprocessMs,
    attributes: {
      hasVariance,
      deltaPercent: snap.revenue.deltaPercent,
    },
  });

  // Tier 3 rule-based short-circuit (<5% variance and no risk events -> 0 LLM calls)
  if (!hasVariance) {
    const ruleInsight = buildDeterministicRuleInsight(snap);
    const totalLatencyMs = Date.now() - sessionStart;
    spans.push({
      name: 'agent.session',
      operation: 'invoke_workflow',
      durationMs: totalLatencyMs,
    });
    return {
      traceId: `${task.id}-${dryRun ? 'dry' : 'live'}-t${trialIndex}`,
      suite: 'insights',
      datasetSplit: task.split,
      taskId: task.id,
      trialIndex,
      dryRun,
      metadata: {
        model: 'tier3-rule-based',
        promptVersion: 'v1.0.0',
        temperature: 0.0,
        timestamp: new Date().toISOString(),
      },
      spans,
      transcript: {
        systemInstruction,
        promptSentToModel: userPrompt,
        toolCalls: [],
        rawModelOutput: JSON.stringify(ruleInsight),
        sourceContextForJudge: JSON.stringify(snap),
      },
      outcome: {
        parsedOutput: ruleInsight,
        hydratedOutput: ruleInsight,
        degraded: false,
        tierUsed: 3,
        totalLatencyMs,
        totalInputTokens: 0,
        totalOutputTokens: 0,
      },
      evaluationEvents: [],
    };
  }

  if (dryRun) {
    spans.push({
      name: 'agent.session',
      operation: 'invoke_workflow',
      durationMs: Date.now() - sessionStart,
    });
    return {
      traceId: `${task.id}-dry-t${trialIndex}`,
      suite: 'insights',
      datasetSplit: task.split,
      taskId: task.id,
      trialIndex,
      dryRun: true,
      metadata: {
        model: client.primaryModel,
        promptVersion: 'v1.0.0',
        temperature: 0.0,
        timestamp: new Date().toISOString(),
      },
      spans,
      transcript: {
        systemInstruction,
        promptSentToModel: userPrompt,
        toolCalls: [],
        rawModelOutput: '',
        sourceContextForJudge: JSON.stringify(snap),
      },
      outcome: {
        parsedOutput: null,
        hydratedOutput: null,
        degraded: false,
        tierUsed: 1,
        totalLatencyMs: Date.now() - sessionStart,
        totalInputTokens: 0,
        totalOutputTokens: 0,
      },
      evaluationEvents: [],
    };
  }

  const resp = await client.generateWithFailover({
    systemInstruction,
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.0,
      responseMimeType: 'application/json',
      responseSchema: INSIGHTS_RESPONSE_SCHEMA,
    },
  });

  spans.push({
    name: 'agent.think',
    turn: 1,
    inputTokens: resp.inputTokens,
    outputTokens: resp.outputTokens,
    latencyMs: resp.latencyMs,
    attributes: {
      finishReason: resp.finishReason || 'UNKNOWN',
      thoughtsTokens: resp.thoughtsTokens,
    },
  });

  const totalLatencyMs = preprocessMs + resp.latencyMs;
  spans.push({
    name: 'agent.session',
    operation: 'invoke_workflow',
    durationMs: totalLatencyMs,
  });

  const normalizedOutput =
    resp.parsedJson && typeof resp.parsedJson === 'object'
      ? {
          ...(resp.parsedJson as Record<string, unknown>),
          dataStatus: 'COMPLETE',
          asOf: snap.generatedAt,
          modelMetadata: {
            engine: resp.model,
            promptVersion: 'v1.0.0',
            generationTimeMs: resp.latencyMs,
          },
        }
      : null;

  return {
    traceId: `${task.id}-live-t${trialIndex}`,
    suite: 'insights',
    datasetSplit: task.split,
    taskId: task.id,
    trialIndex,
    dryRun: false,
    metadata: {
      model: resp.model,
      promptVersion: 'v1.0.0',
      temperature: 0.0,
      timestamp: new Date().toISOString(),
    },
    spans,
    transcript: {
      systemInstruction,
      promptSentToModel: userPrompt,
      toolCalls: [],
      rawModelOutput: resp.rawText,
      sourceContextForJudge: JSON.stringify(snap, null, 2),
    },
    outcome: {
      parsedOutput: normalizedOutput,
      hydratedOutput: normalizedOutput,
      degraded: normalizedOutput === null,
      tierUsed: resp.tier,
      totalLatencyMs,
      totalInputTokens: resp.inputTokens,
      totalOutputTokens: resp.outputTokens,
    },
    evaluationEvents: [],
  };
}
