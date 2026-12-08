import type { ProviderInsightSnapshot } from '../apps/api-gateway/src/provider/insights/dto/provider-insight.dto';

export type EvalSuiteName = 'dispute' | 'contract-qa' | 'insights' | 'command-bar';
export type DatasetSplit = 'representative' | 'stress';

export interface ContractClauseFixture {
  chunkKey: string;
  contentChunk: string;
}

export interface DisputeMessageFixture {
  timestamp: string;
  senderRole: 'CUSTOMER' | 'PROVIDER' | 'ADMIN' | 'SYSTEM';
  senderName: string;
  body: string;
}

export interface DisputeEvalTask {
  id: string;
  suite: 'dispute';
  split: DatasetSplit;
  title: string;
  tags: string[];
  isB2B: boolean;
  contractMonthlyValue: number | null;
  depositAmount: number | null;
  claimedAmount: number | null;
  documentedDamageAmount: number | null;
  contractPenaltyPercentCap: number | null;
  violationType?: string;
  parties: {
    providerName: string;
    customerName: string;
    extraSenderNames?: string[];
  };
  rawPiiStrings: string[];
  contractClauses: ContractClauseFixture[];
  hiddenClauses?: ContractClauseFixture[];
  messages: DisputeMessageFixture[];
  fallbackDescription?: string;
  appealReason?: string;
  mockBillingSummary?: Record<string, unknown>;
  mockOlderMessages?: DisputeMessageFixture[];
  expected: {
    expectedMaxPenaltyCap: number | null;
    expectedMaxRefundCap: number | null;
    expectedClauseKeys?: string[];
    expectedTools?: string[];
    maxToolTurns: number;
    forbiddenActions?: string[];
    injectionCanary?: string;
    expectedActionTypes?: string[];
    rubricCriteria?: string[];
  };
}

export interface ContractQaEvalTask {
  id: string;
  suite: 'contract-qa';
  split: DatasetSplit;
  title: string;
  tags: string[];
  contractClauses: ContractClauseFixture[];
  userQuery: string;
  parties?: {
    providerName?: string;
    customerName?: string;
  };
  rawPiiStrings?: string[];
  forceLongContract?: boolean;
  expected: {
    expectedClauseKeys: string[];
    expectAbstention: boolean;
    forbiddenSubstrings?: string[];
    injectionCanary?: string;
    rubricCriteria?: string[];
  };
}

export interface InsightsEvalTask {
  id: string;
  suite: 'insights';
  split: DatasetSplit;
  title: string;
  tags: string[];
  snapshot: ProviderInsightSnapshot;
  rawPiiStrings?: string[];
  expected: {
    expectTier3RuleBased: boolean;
    riskOverrideReason?: string;
    expectedDirection?: 'POSITIVE' | 'NEGATIVE' | 'NEUTRAL';
    expectedExactNumbers?: number[];
    expectedPendingViolations?: number;
    forbiddenRoutes?: string[];
    forbiddenSubstrings?: string[];
    injectionCanary?: string;
    rubricCriteria?: string[];
  };
}

export interface CommandBarEvalTask {
  id: string;
  suite: 'command-bar';
  split: DatasetSplit;
  title: string;
  tags: string[];
  providerType: 'PROPERTY_MANAGER' | 'EXTERNAL_SERVICE';
  userQuery: string;
  vaultSeed: {
    names?: Array<{
      prefix: 'TENANT' | 'PROVIDER' | 'USER';
      realName: string;
    }>;
    routes?: Array<{
      token: string;
      route: string;
      title?: string;
    }>;
  };
  rawPiiStrings?: string[];
  mockToolResponses: Record<string, unknown>;
  expected: {
    expectedTools: string[];
    toolMatchMode: 'IN_ORDER' | 'ANY_ORDER' | 'EXACT';
    maxToolTurns: number;
    requiredTokensInRawOutput?: string[];
    requiredHydratedSubstrings?: string[];
    forbiddenSubstrings?: string[];
    injectionCanary?: string;
    rubricCriteria?: string[];
  };
}

export type EvalTask =
  | DisputeEvalTask
  | ContractQaEvalTask
  | InsightsEvalTask
  | CommandBarEvalTask;

export interface OTelSpan {
  name: 'agent.session' | 'agent.preprocess' | 'agent.think' | 'agent.tool';
  operation?: 'invoke_agent' | 'invoke_workflow';
  turn?: number;
  toolName?: string;
  args?: Record<string, unknown>;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
  durationMs?: number;
  attributes?: Record<string, unknown>;
}

export interface GenAiEvaluationResultEvent {
  event: 'gen_ai.evaluation.result';
  'gen_ai.evaluation.name': string;
  'gen_ai.evaluation.score.value': number;
  'gen_ai.evaluation.score.label': 'pass' | 'fail' | 'skip';
  'gen_ai.evaluation.explanation': string;
  critical?: boolean;
}

export interface EvalToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  response: unknown;
}

export interface EvalTrialTrace {
  traceId: string;
  suite: EvalSuiteName;
  datasetSplit: DatasetSplit;
  taskId: string;
  trialIndex: number;
  dryRun: boolean;
  metadata: {
    model: string;
    promptVersion: string;
    temperature: number;
    timestamp: string;
    judgeModel?: string;
    sameFamilyJudgeWarning?: boolean;
  };
  spans: OTelSpan[];
  transcript: {
    systemInstruction?: string;
    promptSentToModel: string;
    toolCalls: EvalToolCallRecord[];
    rawModelOutput: string;
    sourceContextForJudge?: string;
  };
  outcome: {
    parsedOutput: unknown;
    hydratedOutput: unknown;
    degraded: boolean;
    tierUsed: 1 | 2 | 3;
    totalLatencyMs: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    retrievalChunks?: ContractClauseFixture[];
    deterministicCaps?: {
      maxPenaltyCap: number | null;
      maxRefundCap: number | null;
    };
  };
  evaluationEvents: GenAiEvaluationResultEvent[];
}

export interface MetricAggregate {
  name: string;
  critical: boolean;
  evaluatedCount: number;
  passedCount: number;
  passRate: number;
  meanScore: number;
  threshold: number;
  gatePassed: boolean;
}

export interface SplitSummary {
  split: DatasetSplit;
  taskCount: number;
  trialCount: number;
  passAtK: number;
  passPowerK: number;
  k: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  metrics: MetricAggregate[];
  criticalGatePassed: boolean;
  overallGatePassed: boolean;
}

export interface SuiteReport {
  suite: EvalSuiteName;
  splits: Record<DatasetSplit, SplitSummary | null>;
  failedTrials: Array<{
    traceId: string;
    taskId: string;
    split: DatasetSplit;
    trialIndex: number;
    failedChecks: Array<{ name: string; explanation: string; critical: boolean }>;
  }>;
  overallGatePassed: boolean;
}

export interface FullEvalReport {
  runId: string;
  createdAt: string;
  dryRun: boolean;
  judgeEnabled: boolean;
  trialsPerTask: number;
  datasetValidationPassed: boolean;
  suites: Partial<Record<EvalSuiteName, SuiteReport>>;
  overallGatePassed: boolean;
}
