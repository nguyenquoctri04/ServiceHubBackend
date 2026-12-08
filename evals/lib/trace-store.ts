import * as fs from 'fs';
import * as path from 'path';
import {
  EVAL_DATASETS_DIR,
  EVAL_REPORTS_DIR,
  EVAL_TRACES_DIR,
} from '../config';
import {
  DatasetSplit,
  EvalSuiteName,
  EvalTask,
  EvalTrialTrace,
  FullEvalReport,
} from '../types';

export function ensureDirSync(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

export function loadJsonlFile<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Dataset or trace file not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf-8');
  const lines = raw.split(/\r?\n/);
  const items: T[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      items.push(JSON.parse(trimmed) as T);
    } catch (err: any) {
      throw new Error(
        `Invalid JSON in ${filePath} at line ${i + 1}: ${err?.message || err}`,
      );
    }
  }
  return items;
}

export function getDatasetPath(
  suite: EvalSuiteName,
  split: DatasetSplit,
): string {
  return path.join(EVAL_DATASETS_DIR, `${suite}.${split}.jsonl`);
}

export function loadSuiteTasks(
  suite: EvalSuiteName,
  splitFilter: DatasetSplit | 'all' = 'all',
): EvalTask[] {
  const splits: DatasetSplit[] =
    splitFilter === 'all' ? ['representative', 'stress'] : [splitFilter];
  const tasks: EvalTask[] = [];
  for (const split of splits) {
    const filePath = getDatasetPath(suite, split);
    if (fs.existsSync(filePath)) {
      tasks.push(...loadJsonlFile<EvalTask>(filePath));
    }
  }
  return tasks;
}

export function saveTracesJsonl(
  runId: string,
  suite: EvalSuiteName,
  traces: EvalTrialTrace[],
): string {
  ensureDirSync(EVAL_TRACES_DIR);
  const outPath = path.join(EVAL_TRACES_DIR, `${runId}-${suite}.jsonl`);
  const content = traces.map((t) => JSON.stringify(t)).join('\n') + '\n';
  fs.writeFileSync(outPath, content, 'utf-8');
  return outPath;
}

export function loadTracesJsonl(filePath: string): EvalTrialTrace[] {
  return loadJsonlFile<EvalTrialTrace>(path.resolve(filePath));
}

export function saveReportJson(runId: string, report: FullEvalReport): string {
  ensureDirSync(EVAL_REPORTS_DIR);
  const outPath = path.join(EVAL_REPORTS_DIR, `${runId}.json`);
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf-8');
  return outPath;
}

export function saveReportMarkdown(runId: string, markdown: string): string {
  ensureDirSync(EVAL_REPORTS_DIR);
  const outPath = path.join(EVAL_REPORTS_DIR, `${runId}.md`);
  fs.writeFileSync(outPath, markdown, 'utf-8');
  return outPath;
}

export function saveCalibrationCsv(runId: string, csv: string): string {
  ensureDirSync(EVAL_REPORTS_DIR);
  const outPath = path.join(EVAL_REPORTS_DIR, `${runId}-calibration.csv`);
  fs.writeFileSync(outPath, csv, 'utf-8');
  return outPath;
}
