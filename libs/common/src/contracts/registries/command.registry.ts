import type { CommandContractProfile } from '../envelope.types';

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
  IssueDepositInvoice: {
    commandType: 'IssueDepositInvoice',
    profile: 'SAGA_REPLY',
    targetService: 'billing-service',
    routingKey: 'billing-service.commands',
    targetQueue: 'billing_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['contractId', 'providerId', 'customerId', 'amount'],
  },
  IssuePrepaymentInvoice: {
    commandType: 'IssuePrepaymentInvoice',
    profile: 'SAGA_REPLY',
    targetService: 'billing-service',
    routingKey: 'billing-service.commands',
    targetQueue: 'billing_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['contractId', 'providerId', 'customerId', 'amount'],
  },
  VoidUnpaidPrepaymentInvoices: {
    commandType: 'VoidUnpaidPrepaymentInvoices',
    profile: 'SAGA_REPLY',
    targetService: 'billing-service',
    routingKey: 'billing-service.commands',
    targetQueue: 'billing_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['contractId', 'deadlineAt'],
  },
  FinalizeContractRenewal: {
    commandType: 'FinalizeContractRenewal',
    profile: 'STANDARD',
    targetService: 'contract-service',
    routingKey: 'contract-service.commands',
    targetQueue: 'contract_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['contractId', 'renewalRequestId'],
  },
  ReserveAndExecuteViolationRefund: {
    commandType: 'ReserveAndExecuteViolationRefund',
    profile: 'SAGA_REPLY',
    targetService: 'billing-service',
    routingKey: 'billing-service.commands',
    targetQueue: 'billing_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['violationCaseId', 'invoiceId', 'amount'],
  },
  ExecutePiiErasure: {
    commandType: 'ExecutePiiErasure',
    profile: 'SAGA_REPLY',
    targetService: 'identity-service',
    routingKey: 'identity-service.commands',
    targetQueue: 'identity_commands_queue',
    strictOrder: true,
    requiresExpiresAt: true,
    requiredFields: ['contractId', 'identityId', 'authorizationVersion'],
  },
  GenerateDisputeAiDossier: {
    commandType: 'GenerateDisputeAiDossier',
    profile: 'STANDARD',
    targetService: 'contract-service',
    routingKey: 'contract-service.commands',
    targetQueue: 'contract_commands_queue',
    strictOrder: false,
    requiresExpiresAt: true,
    requiredFields: ['caseId'],
  },
  OpenDisputeConversation: {
    commandType: 'OpenDisputeConversation',
    profile: 'STANDARD',
    targetService: 'notification-service',
    routingKey: 'notification-service.commands',
    targetQueue: 'notification_commands_queue',
    strictOrder: false,
    requiresExpiresAt: false,
    requiredFields: ['violationCaseId', 'contractId'],
  },
  CloseDisputeConversation: {
    commandType: 'CloseDisputeConversation',
    profile: 'STANDARD',
    targetService: 'notification-service',
    routingKey: 'notification-service.commands',
    targetQueue: 'notification_commands_queue',
    strictOrder: false,
    requiresExpiresAt: false,
    requiredFields: ['violationCaseId'],
  },
};

export function resolveCommandContract(commandType: string): CommandContract {
  const contract = COMMAND_REGISTRY[commandType];
  if (!contract) {
    throw new Error(`UNKNOWN_COMMAND_CONTRACT: "${commandType}" is not registered in COMMAND_REGISTRY.`);
  }
  return contract;
}
