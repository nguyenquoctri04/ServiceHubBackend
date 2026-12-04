import { Contract, TriggerDefinition, TriggerVersion, Prisma } from '@prisma/client-contract';
import { OutboxService } from '@app/common/reliability/outbox.service';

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

