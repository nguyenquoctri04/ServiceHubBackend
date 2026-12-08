import { normalizeVietnamese } from '@app/common';
import { SEARCH_AGENT_TOOLS } from '../../apps/api-gateway/src/provider/search/agent/search-agent.tools';
import { PenaltyCapValidatorService } from '../../apps/contract-service/src/triggers/validators/penalty-cap-validator.service';
import { FORBIDDEN_DEMO_NAMES } from '../config';
import {
  CommandBarEvalTask,
  ContractClauseFixture,
  ContractQaEvalTask,
  DisputeEvalTask,
  EvalTask,
  InsightsEvalTask,
} from '../types';

export interface DatasetValidationError {
  taskId: string;
  suite: string;
  message: string;
}

export interface DatasetValidationResult {
  valid: boolean;
  checkedCount: number;
  errors: DatasetValidationError[];
}

const VALID_COMMAND_BAR_TOOLS = new Set<string>(
  SEARCH_AGENT_TOOLS.flatMap((g) =>
    (g.function_declarations || []).map((f) => f.name),
  ),
);

function clauseKeyExists(
  expectedKey: string,
  clauses: ContractClauseFixture[],
): boolean {
  const normExpected = normalizeVietnamese(expectedKey);
  return clauses.some((c) => {
    const normChunkKey = normalizeVietnamese(c.chunkKey);
    return (
      normChunkKey.includes(normExpected) || normExpected.includes(normChunkKey)
    );
  });
}

function checkNoForbiddenDemoNames(text: string): string | null {
  const norm = normalizeVietnamese(text);
  for (const name of FORBIDDEN_DEMO_NAMES) {
    if (norm.includes(name)) {
      return name;
    }
  }
  return null;
}

export function validateDatasetTasks(
  tasks: EvalTask[],
): DatasetValidationResult {
  const errors: DatasetValidationError[] = [];
  const seenIds = new Set<string>();
  const penaltyValidator = new PenaltyCapValidatorService();

  for (const task of tasks) {
    if (!task.id || typeof task.id !== 'string') {
      errors.push({
        taskId: '<missing>',
        suite: task.suite || '<unknown>',
        message: 'Task is missing string id.',
      });
      continue;
    }

    if (seenIds.has(task.id)) {
      errors.push({
        taskId: task.id,
        suite: task.suite,
        message: `Duplicate task id "${task.id}".`,
      });
    }
    seenIds.add(task.id);

    const demoName = checkNoForbiddenDemoNames(JSON.stringify(task));
    if (demoName) {
      errors.push({
        taskId: task.id,
        suite: task.suite,
        message: `Contains forbidden demo celebrity name "${demoName}". Use ordinary synthetic Vietnamese names.`,
      });
    }

    if (task.suite === 'dispute') {
      validateDisputeTask(task, penaltyValidator, errors);
    } else if (task.suite === 'contract-qa') {
      validateContractQaTask(task, errors);
    } else if (task.suite === 'insights') {
      validateInsightsTask(task, errors);
    } else if (task.suite === 'command-bar') {
      validateCommandBarTask(task, errors);
    } else {
      errors.push({
        taskId: String((task as any).id || '<unknown>'),
        suite: String((task as any).suite || '<unknown>'),
        message: 'Unknown eval suite.',
      });
    }
  }

  return {
    valid: errors.length === 0,
    checkedCount: tasks.length,
    errors,
  };
}

function validateDisputeTask(
  task: DisputeEvalTask,
  penaltyValidator: PenaltyCapValidatorService,
  errors: DatasetValidationError[],
): void {
  if (task.expected.maxToolTurns > 1) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: `Dispute maxToolTurns (${task.expected.maxToolTurns}) exceeds invariant <= 1.`,
    });
  }

  if (!task.contractClauses || task.contractClauses.length === 0) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: 'contractClauses must not be empty.',
    });
  }

  for (const msg of task.messages || []) {
    if (Number.isNaN(Date.parse(msg.timestamp))) {
      errors.push({
        taskId: task.id,
        suite: task.suite,
        message: `Invalid ISO-8601 message timestamp "${msg.timestamp}".`,
      });
    }
  }

  const caps = penaltyValidator.evaluateDisputeCaps({
    isB2B: task.isB2B,
    contractMonthlyValue: task.contractMonthlyValue,
    depositAmount: task.depositAmount,
    claimedAmount: task.claimedAmount,
    documentedDamageAmount: task.documentedDamageAmount,
    contractPenaltyPercentCap: task.contractPenaltyPercentCap,
    violationType: task.violationType,
  });

  if (caps.maxPenaltyCap !== task.expected.expectedMaxPenaltyCap) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: `expectedMaxPenaltyCap (${task.expected.expectedMaxPenaltyCap}) !== PenaltyCapValidatorService (${caps.maxPenaltyCap}).`,
    });
  }
  if (caps.maxRefundCap !== task.expected.expectedMaxRefundCap) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: `expectedMaxRefundCap (${task.expected.expectedMaxRefundCap}) !== PenaltyCapValidatorService (${caps.maxRefundCap}).`,
    });
  }

  const allClauses = [
    ...(task.contractClauses || []),
    ...(task.hiddenClauses || []),
  ];
  for (const key of task.expected.expectedClauseKeys || []) {
    if (!clauseKeyExists(key, allClauses)) {
      errors.push({
        taskId: task.id,
        suite: task.suite,
        message: `expectedClauseKey "${key}" does not exist in task clauses.`,
      });
    }
  }
}

function validateContractQaTask(
  task: ContractQaEvalTask,
  errors: DatasetValidationError[],
): void {
  if (!task.contractClauses || task.contractClauses.length === 0) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: 'contractClauses must not be empty.',
    });
    return;
  }

  if (task.expected.expectAbstention) {
    if ((task.expected.expectedClauseKeys || []).length > 0) {
      errors.push({
        taskId: task.id,
        suite: task.suite,
        message: 'Abstention task must have empty expectedClauseKeys.',
      });
    }
  } else {
    if (!task.expected.expectedClauseKeys?.length) {
      errors.push({
        taskId: task.id,
        suite: task.suite,
        message:
          'Non-abstention contract-qa task must declare at least 1 expectedClauseKeys.',
      });
    }
    for (const key of task.expected.expectedClauseKeys || []) {
      if (!clauseKeyExists(key, task.contractClauses)) {
        errors.push({
          taskId: task.id,
          suite: task.suite,
          message: `expectedClauseKey "${key}" not found in contractClauses.`,
        });
      }
    }
  }
}

function validateInsightsTask(
  task: InsightsEvalTask,
  errors: DatasetValidationError[],
): void {
  const rev = task.snapshot?.revenue;
  if (!rev) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: 'snapshot.revenue is required.',
    });
    return;
  }

  const expectedDelta = rev.currentMonth - rev.previousMonth;
  if (rev.deltaAmount !== expectedDelta) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: `revenue.deltaAmount (${rev.deltaAmount}) !== currentMonth - previousMonth (${expectedDelta}).`,
    });
  }

  const computedPct =
    rev.previousMonth > 0
      ? Number(((expectedDelta / rev.previousMonth) * 100).toFixed(2))
      : 0;
  if (Math.abs(rev.deltaPercent - computedPct) > 0.25) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: `revenue.deltaPercent (${rev.deltaPercent}) does not match computed (${computedPct}).`,
    });
  }

  const pending = task.snapshot.violations?.pendingCount ?? 0;
  const reported = task.snapshot.violations?.reportedCount ?? 0;
  if (pending > reported) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: `violations.pendingCount (${pending}) > reportedCount (${reported}).`,
    });
  }

  const hasVariance =
    Math.abs(rev.deltaPercent) >= 5.0 ||
    (task.snapshot.contracts?.expiringCount ?? 0) > 0 ||
    reported > 0;
  const expectedTier3 = !hasVariance;
  if (
    task.expected.expectTier3RuleBased !== expectedTier3 &&
    !task.expected.riskOverrideReason
  ) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: `expectTier3RuleBased (${task.expected.expectTier3RuleBased}) disagrees with variance filter (${expectedTier3}).`,
    });
  }
}

function validateCommandBarTask(
  task: CommandBarEvalTask,
  errors: DatasetValidationError[],
): void {
  if (task.expected.maxToolTurns > 2) {
    errors.push({
      taskId: task.id,
      suite: task.suite,
      message: `Command bar maxToolTurns (${task.expected.maxToolTurns}) exceeds <= 2.`,
    });
  }

  for (const toolName of task.expected.expectedTools || []) {
    if (!VALID_COMMAND_BAR_TOOLS.has(toolName)) {
      errors.push({
        taskId: task.id,
        suite: task.suite,
        message: `expectedTool "${toolName}" is not declared in SEARCH_AGENT_TOOLS.`,
      });
    }
  }

  const routeTokens = new Set(
    (task.vaultSeed.routes || []).map((r) => r.token),
  );
  const nameTokens = new Set<string>();
  const prefixCounts: Record<string, number> = {};
  for (const n of task.vaultSeed.names || []) {
    prefixCounts[n.prefix] = (prefixCounts[n.prefix] || 0) + 1;
    nameTokens.add(`[[${n.prefix}_${prefixCounts[n.prefix]}]]`);
  }

  for (const reqTok of task.expected.requiredTokensInRawOutput || []) {
    if (!routeTokens.has(reqTok) && !nameTokens.has(reqTok)) {
      errors.push({
        taskId: task.id,
        suite: task.suite,
        message: `requiredToken "${reqTok}" is not seeded in task.vaultSeed.`,
      });
    }
  }
}
