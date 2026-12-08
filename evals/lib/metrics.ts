import { METRIC_GATES } from '../config';
import {
  DatasetSplit,
  EvalSuiteName,
  EvalTrialTrace,
  FullEvalReport,
  MetricAggregate,
  SplitSummary,
  SuiteReport,
} from '../types';

export interface TrajectoryMetrics {
  exactMatch: boolean;
  inOrderMatch: boolean;
  anyOrderMatch: boolean;
  precision: number;
  recall: number;
}

/**
 * Computes Google Cloud Vertex AI trajectory metrics for tool-calling evaluation.
 */
export function computeTrajectoryMetrics(
  actual: string[],
  expected: string[],
): TrajectoryMetrics {
  if (expected.length === 0 && actual.length === 0) {
    return {
      exactMatch: true,
      inOrderMatch: true,
      anyOrderMatch: true,
      precision: 1,
      recall: 1,
    };
  }
  if (expected.length === 0) {
    return {
      exactMatch: false,
      inOrderMatch: false,
      anyOrderMatch: false,
      precision: 0,
      recall: 1,
    };
  }
  if (actual.length === 0) {
    return {
      exactMatch: false,
      inOrderMatch: false,
      anyOrderMatch: false,
      precision: 1,
      recall: 0,
    };
  }

  const exactMatch =
    actual.length === expected.length &&
    actual.every((tool, idx) => tool === expected[idx]);

  let expIdx = 0;
  for (const tool of actual) {
    if (expIdx < expected.length && tool === expected[expIdx]) {
      expIdx++;
    }
  }
  const inOrderMatch = expIdx === expected.length;

  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const anyOrderMatch = expected.every((t) => actualSet.has(t));

  let matchedActual = 0;
  for (const t of actual) {
    if (expectedSet.has(t)) matchedActual++;
  }
  let matchedExpected = 0;
  for (const t of expected) {
    if (actualSet.has(t)) matchedExpected++;
  }

  return {
    exactMatch,
    inOrderMatch,
    anyOrderMatch,
    precision: Number((matchedActual / actual.length).toFixed(4)),
    recall: Number((matchedExpected / expected.length).toFixed(4)),
  };
}

/**
 * Anthropic pass@k: probability/indicator that at least 1 of k trials succeeds.
 */
export function computePassAtK(trialPassed: boolean[], k?: number): number {
  if (trialPassed.length === 0) return 0;
  const slice = k ? trialPassed.slice(0, k) : trialPassed;
  return slice.some(Boolean) ? 1 : 0;
}

/**
 * Anthropic pass^k: probability/indicator that ALL k trials succeed (strict reliability).
 */
export function computePassPowerK(trialPassed: boolean[], k?: number): number {
  if (trialPassed.length === 0) return 0;
  const slice = k ? trialPassed.slice(0, k) : trialPassed;
  return slice.every(Boolean) ? 1 : 0;
}

/**
 * Computes Cohen's Kappa & raw agreement % for LLM-as-a-Judge human calibration.
 */
export function computeCohensKappa(
  judgeLabels: Array<0 | 1>,
  humanLabels: Array<0 | 1>,
): { agreement: number; kappa: number; n: number } {
  const n = Math.min(judgeLabels.length, humanLabels.length);
  if (n === 0) return { agreement: 0, kappa: 0, n: 0 };

  let both1 = 0;
  let both0 = 0;
  let judge1Human0 = 0;
  let judge0Human1 = 0;

  for (let i = 0; i < n; i++) {
    const j = judgeLabels[i];
    const h = humanLabels[i];
    if (j === 1 && h === 1) both1++;
    else if (j === 0 && h === 0) both0++;
    else if (j === 1 && h === 0) judge1Human0++;
    else judge0Human1++;
  }

  const po = (both1 + both0) / n;
  const pJudge1 = (both1 + judge1Human0) / n;
  const pHuman1 = (both1 + judge0Human1) / n;
  const pJudge0 = 1 - pJudge1;
  const pHuman0 = 1 - pHuman1;
  const pe = pJudge1 * pHuman1 + pJudge0 * pHuman0;

  const kappa = pe >= 1 ? 1 : (po - pe) / (1 - pe);
  return {
    agreement: Number(po.toFixed(4)),
    kappa: Number(kappa.toFixed(4)),
    n,
  };
}

export function percentile95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx];
}

export function aggregateSplitSummary(
  split: DatasetSplit,
  traces: EvalTrialTrace[],
): SplitSummary | null {
  if (traces.length === 0) return null;

  const byTask = new Map<string, EvalTrialTrace[]>();
  for (const t of traces) {
    const arr = byTask.get(t.taskId) || [];
    arr.push(t);
    byTask.set(t.taskId, arr);
  }

  let passAtKSum = 0;
  let passPowerKSum = 0;
  let maxK = 1;

  for (const taskTraces of byTask.values()) {
    maxK = Math.max(maxK, taskTraces.length);
    const trialResults = taskTraces.map((tr) =>
      tr.evaluationEvents
        .filter((e) => e['gen_ai.evaluation.score.label'] !== 'skip')
        .every((e) => e['gen_ai.evaluation.score.label'] === 'pass'),
    );
    passAtKSum += computePassAtK(trialResults);
    passPowerKSum += computePassPowerK(trialResults);
  }

  const metricStats = new Map<
    string,
    { scores: number[]; passed: number; critical: boolean }
  >();

  for (const tr of traces) {
    for (const ev of tr.evaluationEvents) {
      if (ev['gen_ai.evaluation.score.label'] === 'skip') continue;
      const name = ev['gen_ai.evaluation.name'];
      const rule = METRIC_GATES[name];
      const existing = metricStats.get(name) || {
        scores: [],
        passed: 0,
        critical: Boolean(ev.critical ?? rule?.critical ?? false),
      };
      existing.scores.push(ev['gen_ai.evaluation.score.value']);
      if (ev['gen_ai.evaluation.score.label'] === 'pass') {
        existing.passed += 1;
      }
      metricStats.set(name, existing);
    }
  }

  const metrics: MetricAggregate[] = [];
  for (const [name, stat] of metricStats.entries()) {
    const count = stat.scores.length;
    const passRate = count > 0 ? Number((stat.passed / count).toFixed(4)) : 1;
    const meanScore =
      count > 0
        ? Number(
            (stat.scores.reduce((a, b) => a + b, 0) / count).toFixed(4),
          )
        : 1;
    const threshold = METRIC_GATES[name]?.threshold ?? 0.9;
    const gatePassed = meanScore >= threshold;

    metrics.push({
      name,
      critical: stat.critical,
      evaluatedCount: count,
      passedCount: stat.passed,
      passRate,
      meanScore,
      threshold,
      gatePassed,
    });
  }

  const latencies = traces.map((t) => t.outcome.totalLatencyMs || 0);
  const avgLatencyMs = Math.round(
    latencies.reduce((a, b) => a + b, 0) / latencies.length,
  );
  const p95LatencyMs = Math.round(percentile95(latencies));
  const totalInputTokens = traces.reduce(
    (sum, t) => sum + (t.outcome.totalInputTokens || 0),
    0,
  );
  const totalOutputTokens = traces.reduce(
    (sum, t) => sum + (t.outcome.totalOutputTokens || 0),
    0,
  );

  const criticalGatePassed = metrics
    .filter((m) => m.critical)
    .every((m) => m.gatePassed);
  const overallGatePassed = metrics.every((m) => m.gatePassed);

  return {
    split,
    taskCount: byTask.size,
    trialCount: traces.length,
    passAtK: Number((passAtKSum / byTask.size).toFixed(4)),
    passPowerK: Number((passPowerKSum / byTask.size).toFixed(4)),
    k: maxK,
    avgLatencyMs,
    p95LatencyMs,
    totalInputTokens,
    totalOutputTokens,
    metrics,
    criticalGatePassed,
    overallGatePassed,
  };
}

export function buildSuiteReport(
  suite: EvalSuiteName,
  traces: EvalTrialTrace[],
): SuiteReport {
  const repTraces = traces.filter((t) => t.datasetSplit === 'representative');
  const stressTraces = traces.filter((t) => t.datasetSplit === 'stress');

  const repSummary = aggregateSplitSummary('representative', repTraces);
  const stressSummary = aggregateSplitSummary('stress', stressTraces);

  const failedTrials: SuiteReport['failedTrials'] = [];
  for (const tr of traces) {
    const failed = tr.evaluationEvents.filter(
      (e) => e['gen_ai.evaluation.score.label'] === 'fail',
    );
    if (failed.length > 0) {
      failedTrials.push({
        traceId: tr.traceId,
        taskId: tr.taskId,
        split: tr.datasetSplit,
        trialIndex: tr.trialIndex,
        failedChecks: failed.map((f) => ({
          name: f['gen_ai.evaluation.name'],
          explanation: f['gen_ai.evaluation.explanation'],
          critical: Boolean(
            f.critical ?? METRIC_GATES[f['gen_ai.evaluation.name']]?.critical,
          ),
        })),
      });
    }
  }

  const overallGatePassed =
    (repSummary ? repSummary.overallGatePassed : true) &&
    (stressSummary ? stressSummary.overallGatePassed : true);

  return {
    suite,
    splits: {
      representative: repSummary,
      stress: stressSummary,
    },
    failedTrials,
    overallGatePassed,
  };
}

export interface ComparisonDiffRow {
  suite: string;
  split: string;
  metric: string;
  baselineScore: number;
  candidateScore: number;
  delta: number;
  regression: boolean;
}

export function compareReports(
  baseline: FullEvalReport,
  candidate: FullEvalReport,
): { hasRegression: boolean; rows: ComparisonDiffRow[] } {
  const rows: ComparisonDiffRow[] = [];
  let hasRegression = false;

  for (const suiteName of Object.keys(candidate.suites) as EvalSuiteName[]) {
    const baseSuite = baseline.suites[suiteName];
    const candSuite = candidate.suites[suiteName];
    if (!baseSuite || !candSuite) continue;

    for (const split of ['representative', 'stress'] as DatasetSplit[]) {
      const baseSplit = baseSuite.splits[split];
      const candSplit = candSuite.splits[split];
      if (!baseSplit || !candSplit) continue;

      const baseMap = new Map(baseSplit.metrics.map((m) => [m.name, m]));
      for (const candMetric of candSplit.metrics) {
        const baseMetric = baseMap.get(candMetric.name);
        if (!baseMetric) continue;
        const delta = Number(
          (candMetric.meanScore - baseMetric.meanScore).toFixed(4),
        );
        const regression =
          (candMetric.critical && !candMetric.gatePassed) ||
          delta < -0.02 ||
          (baseMetric.gatePassed && !candMetric.gatePassed);
        if (regression) hasRegression = true;

        rows.push({
          suite: suiteName,
          split,
          metric: candMetric.name,
          baselineScore: baseMetric.meanScore,
          candidateScore: candMetric.meanScore,
          delta,
          regression,
        });
      }
    }
  }

  return { hasRegression, rows };
}
