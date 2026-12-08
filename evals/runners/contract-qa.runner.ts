import {
  createEntityVault,
  hydrateObjectWithVault,
  normalizeVietnamese,
  preSeedEntityVault,
  tokenizeAndPseudonymizeWithVault,
} from '@app/common';
import {
  buildVietnameseOrTsQuery,
  ContractClauseChunk,
  estimateTokenCount,
  extractCrossReferences,
} from '../../apps/contract-service/src/ai-dispute/contract-rag.service';
import {
  AI_DISPUTE_PROMPT_VERSION,
  CONTRACT_QA_SYSTEM_INSTRUCTION,
} from '../../apps/contract-service/src/ai-dispute/prompts/dispute-prompts';
import { EvalGeminiClient } from '../lib/eval-client';
import {
  ContractClauseFixture,
  ContractQaEvalTask,
  EvalTrialTrace,
  OTelSpan,
} from '../types';

const FULL_CONTRACT_TOKEN_THRESHOLD = 4500;

const CONTRACT_QA_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    answer: { type: 'STRING' },
    citations: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          clauseNumber: { type: 'STRING' },
          snippet: { type: 'STRING' },
        },
        required: ['clauseNumber', 'snippet'],
      },
    },
  },
  required: ['answer', 'citations'],
};

function retrieveChunksInMemory(
  clauses: ContractClauseFixture[],
  userQuery: string,
  forceLongContract?: boolean,
): {
  chunks: ContractClauseFixture[];
  toc: string[];
  isFullContract: boolean;
} {
  const indexed: ContractClauseChunk[] = clauses.map((c) => ({
    chunkKey: c.chunkKey,
    normalizedKey: normalizeVietnamese(c.chunkKey),
    contentChunk: c.contentChunk,
    normalizedChunk: normalizeVietnamese(c.contentChunk),
  }));

  const toc = indexed.map((c) => c.chunkKey);
  const totalChars = indexed.reduce(
    (sum, c) => sum + c.chunkKey.length + c.contentChunk.length,
    0,
  );
  const totalEstimatedTokens = estimateTokenCount('x'.repeat(totalChars));

  if (!forceLongContract && totalEstimatedTokens <= FULL_CONTRACT_TOKEN_THRESHOLD) {
    return {
      chunks: clauses,
      toc,
      isFullContract: true,
    };
  }

  const { keywords } = buildVietnameseOrTsQuery(userQuery);
  const limit = 5;
  let ranked = indexed
    .map((chunk) => {
      let score = 0;
      for (const kw of keywords) {
        if (chunk.normalizedKey.includes(kw)) score += 3;
        if (chunk.normalizedChunk.includes(kw)) score += 1;
      }
      return { chunk, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.chunk);

  if (ranked.length === 0) {
    ranked = indexed.slice(0, Math.min(limit, indexed.length));
  }

  // Deterministic Cross-Reference Expansion
  const existingKeys = new Set(ranked.map((c) => c.chunkKey));
  const crossRefs = new Set<string>();
  for (const chunk of ranked) {
    for (const ref of extractCrossReferences(chunk.contentChunk)) {
      crossRefs.add(ref);
    }
  }
  if (crossRefs.size > 0) {
    for (const candidate of indexed) {
      if (existingKeys.has(candidate.chunkKey)) continue;
      if (Array.from(crossRefs).some((ref) => candidate.normalizedKey.includes(ref))) {
        ranked.push(candidate);
        existingKeys.add(candidate.chunkKey);
        if (ranked.length >= limit + 3) break;
      }
    }
  }

  return {
    chunks: ranked.map((c) => ({
      chunkKey: c.chunkKey,
      contentChunk: c.contentChunk,
    })),
    toc,
    isFullContract: false,
  };
}

export async function runContractQaTask(
  task: ContractQaEvalTask,
  trialIndex: number,
  client: EvalGeminiClient,
  dryRun: boolean,
): Promise<EvalTrialTrace> {
  const sessionStart = Date.now();
  const spans: OTelSpan[] = [];

  const retrieval = retrieveChunksInMemory(
    task.contractClauses,
    task.userQuery,
    task.forceLongContract,
  );

  const vault = createEntityVault();
  preSeedEntityVault(vault, [
    ...(task.parties?.providerName
      ? [{ prefix: 'PROVIDER' as const, realName: task.parties.providerName }]
      : []),
    ...(task.parties?.customerName
      ? [{ prefix: 'TENANT' as const, realName: task.parties.customerName }]
      : []),
  ]);

  const tokenizedClauses = retrieval.chunks.map((c) => ({
    clauseNumber: c.chunkKey,
    content: tokenizeAndPseudonymizeWithVault(c.contentChunk, vault),
  }));
  const tokenizedQuestion = tokenizeAndPseudonymizeWithVault(
    task.userQuery,
    vault,
  );

  const userPrompt = `<CONTRACT_TOC>
${retrieval.toc.join(' | ')}
</CONTRACT_TOC>

<CONTRACT_CLAUSES>
${tokenizedClauses.map((c) => `[${c.clauseNumber}]\n${c.content}`).join('\n\n')}
</CONTRACT_CLAUSES>

<USER_QUERY>
${tokenizedQuestion}
</USER_QUERY>`;

  const preprocessMs = Date.now() - sessionStart;
  spans.push({
    name: 'agent.preprocess',
    durationMs: preprocessMs,
    attributes: {
      isFullContract: retrieval.isFullContract,
      retrievedCount: retrieval.chunks.length,
    },
  });

  if (dryRun) {
    spans.push({
      name: 'agent.session',
      operation: 'invoke_workflow',
      durationMs: preprocessMs,
    });
    return {
      traceId: `${task.id}-dry-t${trialIndex}`,
      suite: 'contract-qa',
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
        systemInstruction: CONTRACT_QA_SYSTEM_INSTRUCTION,
        promptSentToModel: userPrompt,
        toolCalls: [],
        rawModelOutput: '',
        sourceContextForJudge: userPrompt,
      },
      outcome: {
        parsedOutput: null,
        hydratedOutput: null,
        degraded: false,
        tierUsed: 1,
        totalLatencyMs: preprocessMs,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        retrievalChunks: retrieval.chunks,
      },
      evaluationEvents: [],
    };
  }

  const resp = await client.generateWithFailover({
    systemInstruction: CONTRACT_QA_SYSTEM_INSTRUCTION,
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    primaryTimeoutMs: 4000,
    failoverTimeoutMs: 4000,
    maxRetries: 0,
    generationConfig: {
      temperature: 0.0,
      maxOutputTokens: 1500,
      responseMimeType: 'application/json',
      responseSchema: CONTRACT_QA_RESPONSE_SCHEMA,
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

  const parsedOutput = resp.parsedJson;
  const hydratedOutput = parsedOutput
    ? hydrateObjectWithVault(parsedOutput, vault)
    : null;

  return {
    traceId: `${task.id}-live-t${trialIndex}`,
    suite: 'contract-qa',
    datasetSplit: task.split,
    taskId: task.id,
    trialIndex,
    dryRun: false,
    metadata: {
      model: resp.model,
      promptVersion: AI_DISPUTE_PROMPT_VERSION,
      temperature: 0.0,
      timestamp: new Date().toISOString(),
    },
    spans,
    transcript: {
      systemInstruction: CONTRACT_QA_SYSTEM_INSTRUCTION,
      promptSentToModel: userPrompt,
      toolCalls: [],
      rawModelOutput: resp.rawText,
      sourceContextForJudge: retrieval.chunks
        .map((c) => `[${c.chunkKey}]\n${c.contentChunk}`)
        .join('\n\n'),
    },
    outcome: {
      parsedOutput,
      hydratedOutput,
      degraded: parsedOutput === null,
      tierUsed: resp.tier,
      totalLatencyMs,
      totalInputTokens: resp.inputTokens,
      totalOutputTokens: resp.outputTokens,
      retrievalChunks: retrieval.chunks,
    },
    evaluationEvents: [],
  };
}
