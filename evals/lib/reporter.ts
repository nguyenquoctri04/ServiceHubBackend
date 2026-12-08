import {
  EvalSuiteName,
  EvalTrialTrace,
  FullEvalReport,
  SplitSummary,
  SuiteReport,
} from '../types';
import { ComparisonDiffRow } from './metrics';

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function renderSplitMarkdown(summary: SplitSummary): string[] {
  const lines: string[] = [];
  lines.push(
    `#### Split: \`${summary.split}\` (${summary.taskCount} tasks, ${summary.trialCount} trials, k=${summary.k})`,
  );
  lines.push('');
  lines.push(
    `- **pass@k**: ${fmtPct(summary.passAtK)} | **pass^k**: ${fmtPct(summary.passPowerK)} | **Latency avg/p95**: ${summary.avgLatencyMs}ms / ${summary.p95LatencyMs}ms | **Tokens (in/out)**: ${summary.totalInputTokens} / ${summary.totalOutputTokens}`,
  );
  lines.push(
    `- **Critical Gate**: ${summary.criticalGatePassed ? 'PASS' : 'FAIL'} | **Overall Gate**: ${summary.overallGatePassed ? 'PASS' : 'FAIL'}`,
  );
  lines.push('');
  lines.push(
    '| Metric | Critical | Evaluated | Mean Score | Threshold | Status |',
  );
  lines.push('| :--- | :---: | :---: | :---: | :---: | :---: |');
  for (const m of summary.metrics) {
    lines.push(
      `| \`${m.name}\` | ${m.critical ? 'YES' : 'no'} | ${m.evaluatedCount} | ${fmtPct(m.meanScore)} | ${fmtPct(m.threshold)} | ${m.gatePassed ? 'PASS' : 'FAIL'} |`,
    );
  }
  lines.push('');
  return lines;
}

export function renderMarkdownReport(report: FullEvalReport): string {
  const lines: string[] = [];
  lines.push(`# Service Hub AI Evaluation Report — \`${report.runId}\``);
  lines.push('');
  lines.push(`- **Created**: ${report.createdAt}`);
  lines.push(`- **Mode**: ${report.dryRun ? 'DRY-RUN (0 LLM tokens)' : 'LIVE GEMINI'}`);
  lines.push(`- **LLM-as-a-Judge**: ${report.judgeEnabled ? 'Enabled' : 'Disabled (Code-based only)'}`);
  lines.push(`- **Dataset Integrity**: ${report.datasetValidationPassed ? 'PASS' : 'FAIL'}`);
  lines.push(`- **Overall Gate**: ${report.overallGatePassed ? 'PASS' : 'FAIL'}`);
  lines.push('');

  for (const suiteName of Object.keys(report.suites) as EvalSuiteName[]) {
    const sr: SuiteReport | undefined = report.suites[suiteName];
    if (!sr) continue;
    lines.push(`## Suite: \`${sr.suite}\` — ${sr.overallGatePassed ? 'PASS' : 'FAIL'}`);
    lines.push('');
    if (sr.splits.representative) {
      lines.push(...renderSplitMarkdown(sr.splits.representative));
    }
    if (sr.splits.stress) {
      lines.push(...renderSplitMarkdown(sr.splits.stress));
    }
    if (sr.failedTrials.length > 0) {
      lines.push('#### Failed Trials (Inspect Transcripts)');
      lines.push('');
      for (const ft of sr.failedTrials) {
        lines.push(
          `- **${ft.taskId}** (\`${ft.split}\`, trial #${ft.trialIndex}, trace \`${ft.traceId}\`):`,
        );
        for (const fc of ft.failedChecks) {
          lines.push(
            `  - [${fc.critical ? 'CRITICAL' : 'QUALITY'}] \`${fc.name}\`: ${fc.explanation}`,
          );
        }
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

export function printConsoleSummary(report: FullEvalReport): void {
  console.log('\n============================================================');
  console.log(
    `Service Hub AI Eval (${report.runId}) | Mode=${report.dryRun ? 'DRY-RUN' : 'LIVE'} | Overall=${report.overallGatePassed ? 'PASS' : 'FAIL'}`,
  );
  console.log('============================================================');

  for (const suiteName of Object.keys(report.suites) as EvalSuiteName[]) {
    const sr = report.suites[suiteName];
    if (!sr) continue;
    console.log(`\n[${sr.suite.toUpperCase()}] Gate=${sr.overallGatePassed ? 'PASS' : 'FAIL'}`);
    for (const split of ['representative', 'stress'] as const) {
      const s = sr.splits[split];
      if (!s) continue;
      console.log(
        `  - ${split}: tasks=${s.taskCount} trials=${s.trialCount} pass@k=${fmtPct(s.passAtK)} pass^k=${fmtPct(s.passPowerK)} avgLat=${s.avgLatencyMs}ms`,
      );
      for (const m of s.metrics) {
        console.log(
          `      * ${m.name}: ${fmtPct(m.meanScore)} (threshold ${fmtPct(m.threshold)}) -> ${m.gatePassed ? 'PASS' : 'FAIL'}`,
        );
      }
    }
  }
}

export function buildCalibrationCsv(traces: EvalTrialTrace[]): string {
  const header = 'traceId,suite,taskId,judgeMetric,judgeScore,humanLabel(0_or_1),notes';
  const rows: string[] = [header];
  for (const tr of traces) {
    for (const ev of tr.evaluationEvents) {
      const name = ev['gen_ai.evaluation.name'];
      if (name === 'faithfulness' || name === 'answer_relevance') {
        rows.push(
          `${tr.traceId},${tr.suite},${tr.taskId},${name},${ev['gen_ai.evaluation.score.value']},,`,
        );
      }
    }
  }
  return rows.join('\n') + '\n';
}

export function printComparisonDiff(rows: ComparisonDiffRow[], hasRegression: boolean): void {
  console.log('\n=== Baseline vs Candidate Comparison ===');
  for (const r of rows) {
    const sign = r.delta >= 0 ? '+' : '';
    console.log(
      `[${r.suite}/${r.split}] ${r.metric}: ${fmtPct(r.baselineScore)} -> ${fmtPct(r.candidateScore)} (${sign}${fmtPct(r.delta)})${r.regression ? ' [REGRESSION]' : ''}`,
    );
  }
  console.log(`\nComparison Verdict: ${hasRegression ? 'REGRESSION DETECTED' : 'NO REGRESSION'}`);
}
