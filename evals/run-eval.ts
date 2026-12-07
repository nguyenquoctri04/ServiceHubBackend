import * as fs from 'fs';
import * as path from 'path';
import { ALL_SUITES, DEFAULT_DELAY_MS } from './config';
import { gradeTraceDeterministic } from './lib/code-graders';
import { validateDatasetTasks } from './lib/dataset-validator';
import { EvalGeminiClient } from './lib/eval-client';
import { runLlmJudgeOnTrace } from './lib/llm-judge';
import { buildSuiteReport, compareReports, computeCohensKappa } from './lib/metrics';
import {
  buildCalibrationCsv,
  printComparisonDiff,
  printConsoleSummary,
  renderMarkdownReport,
} from './lib/reporter';
import {
  loadSuiteTasks,
  loadTracesJsonl,
  saveCalibrationCsv,
  saveReportJson,
  saveReportMarkdown,
  saveTracesJsonl,
} from './lib/trace-store';
import { runCommandBarTask } from './runners/command-bar.runner';
import { runContractQaTask } from './runners/contract-qa.runner';
import { runDisputeTask } from './runners/dispute.runner';
import { runInsightsTask } from './runners/insights.runner';
import {
  DatasetSplit,
  EvalSuiteName,
  EvalTask,
  EvalTrialTrace,
  FullEvalReport,
  SuiteReport,
} from './types';

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) {
      out[arg.slice(2)] = true;
    } else {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    }
  }
  return out;
}

function makeRunId(dryRun: boolean): string {
  const d = new Date();
  const stamp = d.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${dryRun ? 'dry' : 'live'}-${stamp}`;
}

async function executeTask(
  task: EvalTask,
  trialIndex: number,
  client: EvalGeminiClient,
  dryRun: boolean,
): Promise<EvalTrialTrace> {
  if (task.suite === 'dispute') {
    return runDisputeTask(task, trialIndex, client, dryRun);
  }
  if (task.suite === 'contract-qa') {
    return runContractQaTask(task, trialIndex, client, dryRun);
  }
  if (task.suite === 'insights') {
    return runInsightsTask(task, trialIndex, client, dryRun);
  }
  return runCommandBarTask(task, trialIndex, client, dryRun);
}

async function main(): Promise<void> {
  const subcommand = (process.argv[2] && !process.argv[2].startsWith('--')
    ? process.argv[2]
    : 'run') as string;
  const args = parseArgs(process.argv.slice(2));

  if (subcommand === 'compare') {
    const basePath = String(args.baseline || '');
    const candPath = String(args.candidate || '');
    if (!basePath || !candPath) {
      throw new Error('Usage: eval:ai:compare -- --baseline=<json> --candidate=<json>');
    }
    const base = JSON.parse(fs.readFileSync(path.resolve(basePath), 'utf-8')) as FullEvalReport;
    const cand = JSON.parse(fs.readFileSync(path.resolve(candPath), 'utf-8')) as FullEvalReport;
    const diff = compareReports(base, cand);
    printComparisonDiff(diff.rows, diff.hasRegression);
    if (diff.hasRegression) process.exitCode = 1;
    return;
  }

  if (subcommand === 'calibrate') {
    const csvPath = String(args['human-csv'] || '');
    if (!csvPath) {
      throw new Error('Usage: eval:ai:calibrate -- --human-csv=<path-to-filled-csv>');
    }
    const raw = fs.readFileSync(path.resolve(csvPath), 'utf-8').trim().split(/\r?\n/).slice(1);
    const judgeLabels: Array<0 | 1> = [];
    const humanLabels: Array<0 | 1> = [];
    for (const line of raw) {
      if (!line.trim()) continue;
      const cols = line.split(',');
      const judgeScore = Number(cols[4]);
      const humanRaw = (cols[5] || '').trim();
      if (humanRaw !== '0' && humanRaw !== '1') continue;
      judgeLabels.push(judgeScore >= 0.9 ? 1 : 0);
      humanLabels.push(Number(humanRaw) as 0 | 1);
    }
    const stats = computeCohensKappa(judgeLabels, humanLabels);
    console.log(
      `Calibration n=${stats.n} | Raw Agreement=${(stats.agreement * 100).toFixed(1)}% | Cohen's Kappa=${stats.kappa}`,
    );
    if (stats.n > 0 && stats.agreement < 0.8) {
      console.warn('WARNING: Judge agreement < 80% threshold. Recalibrate judge prompt/rubric.');
      process.exitCode = 1;
    }
    return;
  }

  if (subcommand === 'grade') {
    const tracesPath = String(args.traces || '');
    if (!tracesPath) {
      throw new Error('Usage: eval:ai:grade -- --traces=<path-to-jsonl>');
    }
    const traces = loadTracesJsonl(tracesPath);
    if (traces.length === 0) {
      throw new Error(`No traces found in ${tracesPath}`);
    }
    const suite = traces[0].suite;
    const tasks = loadSuiteTasks(suite, 'all');
    const taskMap = new Map(tasks.map((t) => [t.id, t]));
    const useJudge = Boolean(args.judge);
    const delayMs = args['delay-ms'] ? Number(args['delay-ms']) : DEFAULT_DELAY_MS;
    const client = new EvalGeminiClient({ delayMs });

    for (const tr of traces) {
      const task = taskMap.get(tr.taskId);
      if (!task) continue;
      tr.evaluationEvents = gradeTraceDeterministic(task, tr);
      if (useJudge && !tr.dryRun) {
        const jRes = await runLlmJudgeOnTrace(client, task, tr);
        tr.evaluationEvents.push(...jRes.events);
        tr.metadata.judgeModel = jRes.judgeModel;
        tr.metadata.sameFamilyJudgeWarning = jRes.sameFamilyWarning;
      }
    }

    const suiteReport = buildSuiteReport(suite, traces);
    const runId = `regrade-${Date.now()}`;
    const report: FullEvalReport = {
      runId,
      createdAt: new Date().toISOString(),
      dryRun: traces.every((t) => t.dryRun),
      judgeEnabled: useJudge,
      trialsPerTask: 1,
      datasetValidationPassed: true,
      suites: { [suite]: suiteReport },
      overallGatePassed: suiteReport.overallGatePassed,
    };
    const jsonPath = saveReportJson(runId, report);
    const mdPath = saveReportMarkdown(runId, renderMarkdownReport(report));
    printConsoleSummary(report);
    console.log(`Saved report: ${jsonPath}\nSaved markdown: ${mdPath}`);
    if (!report.dryRun && !report.overallGatePassed) process.exitCode = 1;
    return;
  }

  // 'run' or 'generate'
  const dryRun = Boolean(args['dry-run']);
  const useJudge = Boolean(args.judge) && !dryRun;
  const suiteArg = String(args.suite || 'all');
  const splitArg = (String(args.split || 'all') as DatasetSplit | 'all');
  const trials = Math.max(1, Number(args.trials || 1));
  const limit = args.limit ? Math.max(1, Number(args.limit)) : undefined;
  const delayMs = args['delay-ms'] ? Number(args['delay-ms']) : DEFAULT_DELAY_MS;

  const selectedSuites: EvalSuiteName[] =
    suiteArg === 'all'
      ? ALL_SUITES
      : [suiteArg as EvalSuiteName];

  // Step 1: Load and validate dataset integrity (0 tokens)
  const tasksBySuite = new Map<EvalSuiteName, EvalTask[]>();
  const allLoadedTasks: EvalTask[] = [];
  for (const s of selectedSuites) {
    const tasks = loadSuiteTasks(s, splitArg);
    const sliced = limit ? tasks.slice(0, limit) : tasks;
    tasksBySuite.set(s, sliced);
    allLoadedTasks.push(...sliced);
  }

  const validation = validateDatasetTasks(allLoadedTasks);
  if (!validation.valid) {
    console.error(`\n[DATASET VALIDATION FAILED] ${validation.errors.length} error(s):`);
    for (const err of validation.errors) {
      console.error(`  - [${err.suite}/${err.taskId}] ${err.message}`);
    }
    process.exit(1);
  }
  console.log(`[DatasetIntegrity] Validated ${validation.checkedCount} task(s): 100% PASS.`);

  const client = new EvalGeminiClient({ delayMs });
  if (!dryRun && !client.hasApiKey()) {
    throw new Error('GEMINI_API_KEY is not set. Run with --dry-run or configure ServiceHubBackend/.env.');
  }

  const runId = makeRunId(dryRun);
  const suiteReports: Partial<Record<EvalSuiteName, SuiteReport>> = {};
  const allTraces: EvalTrialTrace[] = [];

  for (const s of selectedSuites) {
    const tasks = tasksBySuite.get(s) || [];
    if (tasks.length === 0) continue;
    const suiteTraces: EvalTrialTrace[] = [];

    for (const task of tasks) {
      for (let tIdx = 1; tIdx <= trials; tIdx++) {
        const trace = await executeTask(task, tIdx, client, dryRun);
        if (subcommand !== 'generate') {
          trace.evaluationEvents = gradeTraceDeterministic(task, trace);
          if (useJudge) {
            const jRes = await runLlmJudgeOnTrace(client, task, trace);
            trace.evaluationEvents.push(...jRes.events);
            trace.metadata.judgeModel = jRes.judgeModel;
            trace.metadata.sameFamilyJudgeWarning = jRes.sameFamilyWarning;
          }
        }
        suiteTraces.push(trace);
        allTraces.push(trace);
      }
    }

    const traceFile = saveTracesJsonl(runId, s, suiteTraces);
    console.log(`[${s}] Saved ${suiteTraces.length} trace(s) -> ${traceFile}`);
    if (subcommand !== 'generate') {
      suiteReports[s] = buildSuiteReport(s, suiteTraces);
    }
  }

  if (subcommand === 'generate') {
    console.log(`Generation complete (runId=${runId}). Use eval:ai:grade -- --traces=<file> to grade.`);
    return;
  }

  const overallGatePassed = Object.values(suiteReports).every(
    (sr) => sr?.overallGatePassed ?? true,
  );
  const report: FullEvalReport = {
    runId,
    createdAt: new Date().toISOString(),
    dryRun,
    judgeEnabled: useJudge,
    trialsPerTask: trials,
    datasetValidationPassed: true,
    suites: suiteReports,
    overallGatePassed,
  };

  const jsonPath = saveReportJson(runId, report);
  const mdPath = saveReportMarkdown(runId, renderMarkdownReport(report));
  if (useJudge) {
    const csvPath = saveCalibrationCsv(runId, buildCalibrationCsv(allTraces));
    console.log(`Calibration template saved -> ${csvPath}`);
  }
  printConsoleSummary(report);
  console.log(`\nReport JSON: ${jsonPath}\nReport MD:   ${mdPath}`);

  if (!overallGatePassed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[eval:ai] Fatal error:', err?.message || err);
  process.exit(1);
});
