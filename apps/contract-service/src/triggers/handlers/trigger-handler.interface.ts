import { Contract, ContractStatus, TriggerDefinition, TriggerVersion, Prisma } from '@prisma/client-contract';
import { OutboxService } from '@app/common/reliability/outbox.service';

/**
 * Resolves the contract status upon activation by comparing the contract's
 * calendar startDate against the current date in Asia/Ho_Chi_Minh.
 */
export function resolveContractActivationStatus(
  startDate: Date | string | null | undefined,
  now: Date,
): ContractStatus {
  if (!startDate) {
    return ContractStatus.ACTIVE;
  }
  const parsedStart = startDate instanceof Date ? startDate : new Date(startDate);
  if (Number.isNaN(parsedStart.getTime())) {
    return ContractStatus.ACTIVE;
  }
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return parsedStart.toISOString().slice(0, 10) > today
    ? ContractStatus.WAIT
    : ContractStatus.ACTIVE;
}

export interface TriggerHandlerContext {
  executionId: string;
  contract: Contract;
  triggerVersion: TriggerVersion & { triggerDefinition: TriggerDefinition };
  inputSnapshot: Record<string, any>;
  tx: Prisma.TransactionClient;
  now: Date;
  outboxService: OutboxService;
}

export interface TriggerHandlerResult {
  success: boolean;
  requiresHumanApproval?: boolean;
  actionTaken?: string;
  resultPayload?: Record<string, any>;
  errorMessage?: string;
}

export interface ITriggerHandler {
  readonly triggerCode: string;
  canHandle(triggerCode: string): boolean;
  execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult>;
}

