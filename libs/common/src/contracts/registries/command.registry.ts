import type { CommandContractProfile } from '../envelope.types';
import { CommandPatterns } from '../../constants/command.patterns';

export interface CommandContract {
  commandType: string;
  profile: CommandContractProfile;
  targetService: string;
  routingKey: string;
  targetQueue: string;
  strictOrder: boolean;
  requiresExpiresAt: boolean;
  requiredFields: ReadonlyArray<string>;
}

export const COMMAND_EXCHANGE = 'servicehub.commands' as const;

/**
 * Single Source of Truth cho Durable Commands trên servicehub.commands.
 * Track C (CQRS) cập nhật/bổ sung sau C3.
 */
export const COMMAND_REGISTRY: Record<string, CommandContract> = {
  [CommandPatterns.ISSUE_DEPOSIT_INVOICE]: {
    commandType: CommandPatterns.ISSUE_DEPOSIT_INVOICE,
    profile: 'SAGA_REPLY',
    targetService: 'billing-service',
    routingKey: 'billing-service.commands',
    targetQueue: 'billing_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['contractId', 'providerId', 'customerId', 'amount'],
  },
  [CommandPatterns.ISSUE_PREPAYMENT_INVOICE]: {
    commandType: CommandPatterns.ISSUE_PREPAYMENT_INVOICE,
    profile: 'SAGA_REPLY',
    targetService: 'billing-service',
    routingKey: 'billing-service.commands',
    targetQueue: 'billing_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['contractId', 'providerId', 'customerId', 'amount'],
  },
  [CommandPatterns.VOID_UNPAID_PREPAYMENT_INVOICES]: {
    commandType: CommandPatterns.VOID_UNPAID_PREPAYMENT_INVOICES,
    profile: 'SAGA_REPLY',
    targetService: 'billing-service',
    routingKey: 'billing-service.commands',
    targetQueue: 'billing_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['contractId', 'deadlineAt'],
  },
  [CommandPatterns.FINALIZE_CONTRACT_RENEWAL]: {
    commandType: CommandPatterns.FINALIZE_CONTRACT_RENEWAL,
    profile: 'STANDARD',
    targetService: 'contract-service',
    routingKey: 'contract-service.commands',
    targetQueue: 'contract_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['contractId', 'renewalRequestId'],
  },
  [CommandPatterns.RESERVE_AND_EXECUTE_VIOLATION_REFUND]: {
    commandType: CommandPatterns.RESERVE_AND_EXECUTE_VIOLATION_REFUND,
    profile: 'SAGA_REPLY',
    targetService: 'billing-service',
    routingKey: 'billing-service.commands',
    targetQueue: 'billing_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['violationCaseId', 'invoiceId', 'amount'],
  },
  [CommandPatterns.EXECUTE_PII_ERASURE]: {
    commandType: CommandPatterns.EXECUTE_PII_ERASURE,
    profile: 'SAGA_REPLY',
    targetService: 'identity-service',
    routingKey: 'identity-service.commands',
    targetQueue: 'identity_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['contractId', 'identityId', 'authorizationVersion'],
  },
  [CommandPatterns.GENERATE_DISPUTE_AI_DOSSIER]: {
    commandType: CommandPatterns.GENERATE_DISPUTE_AI_DOSSIER,
    profile: 'STANDARD',
    targetService: 'contract-service',
    routingKey: 'contract-service.commands',
    targetQueue: 'contract_commands_queue',
    strictOrder: false,
    requiresExpiresAt: true,
    requiredFields: ['caseId'],
  },
  [CommandPatterns.OPEN_DISPUTE_CONVERSATION]: {
    commandType: CommandPatterns.OPEN_DISPUTE_CONVERSATION,
    profile: 'STANDARD',
    targetService: 'notification-service',
    routingKey: 'notification-service.commands',
    targetQueue: 'notification_commands_queue',
    strictOrder: false,
    requiresExpiresAt: false,
    requiredFields: ['violationCaseId', 'contractId'],
  },
  [CommandPatterns.CLOSE_DISPUTE_CONVERSATION]: {
    commandType: CommandPatterns.CLOSE_DISPUTE_CONVERSATION,
    profile: 'STANDARD',
    targetService: 'notification-service',
    routingKey: 'notification-service.commands',
    targetQueue: 'notification_commands_queue',
    strictOrder: false,
    requiresExpiresAt: false,
    requiredFields: ['violationCaseId'],
  },
  [CommandPatterns.DISPATCH_IN_APP_NOTIFICATION]: {
    commandType: CommandPatterns.DISPATCH_IN_APP_NOTIFICATION,
    profile: 'STANDARD',
    targetService: 'notification-service',
    routingKey: 'notification-service.commands',
    targetQueue: 'notification_commands_queue',
    strictOrder: false,
    requiresExpiresAt: false,
    requiredFields: ['userId', 'title', 'content'],
  },
};

export function resolveCommandContract(commandType: string): CommandContract {
  const contract = COMMAND_REGISTRY[commandType];
  if (!contract) {
    throw new Error(`UNKNOWN_COMMAND_CONTRACT: "${commandType}" is not registered in COMMAND_REGISTRY.`);
  }
  return contract;
}
