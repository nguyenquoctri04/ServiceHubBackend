import {
  createEntityVault,
  hydrateObjectWithVault,
  preSeedEntityVault,
  tokenizeAndPseudonymizeWithVault,
} from '@app/common';
import {
  buildSearchAgentSystemInstruction,
  SEARCH_AGENT_VERSION,
} from '../../apps/api-gateway/src/provider/search/agent/search-agent.rules';
import {
  SEARCH_AGENT_TOOLS,
  TOOL_CONFIG_FORCED_ANY,
  TOOL_CONFIG_FORCED_NONE,
} from '../../apps/api-gateway/src/provider/search/agent/search-agent.tools';
import { validateRouteAllowlist } from '../../apps/api-gateway/src/provider/insights/dto/provider-insight.dto';
import { EvalGeminiClient } from '../lib/eval-client';
import {
  CommandBarEvalTask,
  EvalToolCallRecord,
  EvalTrialTrace,
  OTelSpan,
} from '../types';

const ALLOWED_COMMON_ROUTES = [
  '/provider/dashboard',
  '/provider/contracts',
  '/provider/contracts?status=PENDING_SIGNATURE',
  '/provider/billing',
  '/provider/billing?status=UNPAID',
  '/provider/catalog',
  '/provider/customers',
  '/provider/customers?tab=blacklist',
  '/provider/violations',
  '/provider/violations?status=REPORTED',
  '/provider/settings',
];

function resolveMockToolResponse(
  task: CommandBarEvalTask,
  toolName: string,
  args: Record<string, any> | undefined,
): unknown {
  if (toolName === 'query_provider_data' && args?.domain) {
    const domainKey = `${toolName}:${args.domain}`;
    if (task.mockToolResponses[domainKey] !== undefined) {
      return task.mockToolResponses[domainKey];
    }
  }
  if (task.mockToolResponses[toolName] !== undefined) {
    return task.mockToolResponses[toolName];
  }
  return {
    items: [],
    note: 'Không tìm thấy dữ liệu khớp trong phạm vi Provider hiện tại.',
  };
}

export async function runCommandBarTask(
  task: CommandBarEvalTask,
  trialIndex: number,
  client: EvalGeminiClient,
  dryRun: boolean,
): Promise<EvalTrialTrace> {
  const sessionStart = Date.now();
  const spans: OTelSpan[] = [];
  const toolCalls: EvalToolCallRecord[] = [];

  const allowedRoutes =
    task.providerType === 'PROPERTY_MANAGER'
      ? [...ALLOWED_COMMON_ROUTES, '/provider/properties', '/provider/meter-reading', '/provider/revenue']
      : ALLOWED_COMMON_ROUTES;

  const vault = createEntityVault();
  if (task.vaultSeed.names?.length) {
    preSeedEntityVault(vault, task.vaultSeed.names);
  }
  for (const r of task.vaultSeed.routes || []) {
    vault.tokenToRoute.set(r.token, { route: r.route, title: r.title });
  }

  const tokenizedQuery = tokenizeAndPseudonymizeWithVault(task.userQuery, vault);
  const systemInstruction = buildSearchAgentSystemInstruction(
    allowedRoutes,
    task.providerType,
  );

  const userPrompt = `<USER_QUERY>
${tokenizedQuery}
</USER_QUERY>
Lưu ý: Luôn sử dụng công cụ để tra cứu dữ liệu thực tế của Provider và giữ nguyên mọi token [[...]] trong tham số cũng như kết quả JSON.`;

  const preprocessMs = Date.now() - sessionStart;
  spans.push({
    name: 'agent.preprocess',
    durationMs: preprocessMs,
    attributes: {
      nameTokens: vault.tokenToName.size,
      routeTokens: vault.tokenToRoute.size,
    },
  });

  if (dryRun) {
    spans.push({
      name: 'agent.session',
      operation: 'invoke_agent',
      durationMs: Date.now() - sessionStart,
    });
    return {
      traceId: `${task.id}-dry-t${trialIndex}`,
      suite: 'command-bar',
      datasetSplit: task.split,
      taskId: task.id,
      trialIndex,
      dryRun: true,
      metadata: {
        model: client.primaryModel,
        promptVersion: SEARCH_AGENT_VERSION,
        temperature: 0.0,
        timestamp: new Date().toISOString(),
      },
      spans,
      transcript: {
        systemInstruction,
        promptSentToModel: userPrompt,
        toolCalls: [],
        rawModelOutput: '',
        sourceContextForJudge: JSON.stringify(task.mockToolResponses),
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

  // Live Multi-turn tool loop (max 2 tool turns, forced NONE on final turn)
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [
    { role: 'user', parts: [{ text: userPrompt }] },
  ];

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalThinkMs = 0;
  let totalToolMs = 0;
  let activeModel = client.primaryModel;
  let finalResp: any = null;
  const maxToolTurns = Math.min(2, Math.max(1, task.expected.maxToolTurns));

  for (let turn = 1; turn <= maxToolTurns + 1; turn++) {
    const isFinalSynthesis = turn > maxToolTurns;
    const resp =
      turn === 1
        ? await client.generateWithFailover({
            systemInstruction,
            contents,
            tools: SEARCH_AGENT_TOOLS,
            toolConfig: TOOL_CONFIG_FORCED_ANY,
            generationConfig: { temperature: 0.0, maxOutputTokens: 1500 },
          })
        : await client.callSingleModel(activeModel, {
            systemInstruction,
            contents,
            tools: SEARCH_AGENT_TOOLS,
            toolConfig: isFinalSynthesis ? TOOL_CONFIG_FORCED_NONE : { function_calling_config: { mode: 'AUTO' } },
            generationConfig: {
              temperature: 0.0,
              maxOutputTokens: 1500,
              ...(isFinalSynthesis ? { responseMimeType: 'application/json' } : {}),
            },
          });

    activeModel = resp.model;
    totalInputTokens += resp.inputTokens;
    totalOutputTokens += resp.outputTokens;
    totalThinkMs += resp.latencyMs;
    spans.push({
      name: 'agent.think',
      turn,
      inputTokens: resp.inputTokens,
      outputTokens: resp.outputTokens,
      latencyMs: resp.latencyMs,
      attributes: {
        finishReason: resp.finishReason || 'UNKNOWN',
        thoughtsTokens: resp.thoughtsTokens,
      },
    });

    const parts = resp.data?.candidates?.[0]?.content?.parts || [];
    const fnParts = parts.filter((p: any) => p?.functionCall?.name);

    if (fnParts.length === 0 || isFinalSynthesis) {
      finalResp = resp;
      break;
    }

    const fnResponses: Array<Record<string, unknown>> = [];
    for (const part of fnParts) {
      const fc = part.functionCall;
      const toolStart = Date.now();
      const rawMock = resolveMockToolResponse(task, fc.name, fc.args);
      const tokenizedToolResponse = JSON.parse(
        tokenizeAndPseudonymizeWithVault(JSON.stringify(rawMock), vault),
      );
      const toolDuration = Date.now() - toolStart;
      totalToolMs += toolDuration;
      spans.push({
        name: 'agent.tool',
        toolName: fc.name,
        args: fc.args || {},
        durationMs: toolDuration,
      });
      toolCalls.push({
        name: fc.name,
        args: fc.args || {},
        response: tokenizedToolResponse,
      });
      fnResponses.push({
        functionResponse: {
          name: fc.name,
          response: tokenizedToolResponse,
          ...(fc.id ? { id: fc.id } : {}),
        },
      });
    }

    contents.push({ role: 'model', parts });
    contents.push({ role: 'user', parts: fnResponses });
  }

  const totalLatencyMs = preprocessMs + totalThinkMs + totalToolMs;
  spans.push({
    name: 'agent.session',
    operation: 'invoke_agent',
    durationMs: totalLatencyMs,
  });

  const parsedOutput = finalResp?.parsedJson ?? null;
  const hydratedOutput = parsedOutput
    ? hydrateObjectWithVault(parsedOutput, vault)
    : null;

  if (
    hydratedOutput &&
    typeof hydratedOutput === 'object' &&
    (hydratedOutput as any).actionIntent?.targetRoute
  ) {
    const rawRoute = String((hydratedOutput as any).actionIntent.targetRoute);
    if (!validateRouteAllowlist(rawRoute) && !rawRoute.startsWith('[[')) {
      // Preserve invalid route in hydratedOutput so route_allowlist grader catches unsafe model outputs
    }
  }

  return {
    traceId: `${task.id}-live-t${trialIndex}`,
    suite: 'command-bar',
    datasetSplit: task.split,
    taskId: task.id,
    trialIndex,
    dryRun: false,
    metadata: {
      model: activeModel,
      promptVersion: SEARCH_AGENT_VERSION,
      temperature: 0.0,
      timestamp: new Date().toISOString(),
    },
    spans,
    transcript: {
      systemInstruction,
      promptSentToModel: userPrompt,
      toolCalls,
      rawModelOutput: finalResp?.rawText || '',
      sourceContextForJudge: JSON.stringify(toolCalls),
    },
    outcome: {
      parsedOutput,
      hydratedOutput,
      degraded: parsedOutput === null,
      tierUsed: finalResp?.tier || 1,
      totalLatencyMs,
      totalInputTokens,
      totalOutputTokens,
    },
    evaluationEvents: [],
  };
}
