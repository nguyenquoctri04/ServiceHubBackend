/**
 * Shared typed pattern constants for Durable Commands (`servicehub.commands`)
 * and internal Trigger RPC endpoints.
 * Keeps producer enqueue calls, `COMMAND_REGISTRY`, and `@MessagePattern` handlers
 * aligned under a single strongly-typed source of truth.
 */
export class CommandPatterns {
  public static readonly ISSUE_DEPOSIT_INVOICE = 'IssueDepositInvoice' as const;
  public static readonly ISSUE_PREPAYMENT_INVOICE = 'IssuePrepaymentInvoice' as const;
  public static readonly VOID_UNPAID_PREPAYMENT_INVOICES = 'VoidUnpaidPrepaymentInvoices' as const;
  public static readonly FINALIZE_CONTRACT_RENEWAL = 'FinalizeContractRenewal' as const;
  public static readonly RESERVE_AND_EXECUTE_VIOLATION_REFUND = 'ReserveAndExecuteViolationRefund' as const;
  public static readonly EXECUTE_PII_ERASURE = 'ExecutePiiErasure' as const;
  public static readonly GENERATE_DISPUTE_AI_DOSSIER = 'GenerateDisputeAiDossier' as const;
  public static readonly OPEN_DISPUTE_CONVERSATION = 'OpenDisputeConversation' as const;
  public static readonly CLOSE_DISPUTE_CONVERSATION = 'CloseDisputeConversation' as const;
  public static readonly DISPATCH_IN_APP_NOTIFICATION = 'DispatchInAppNotification' as const;
}

export class TriggerRpcPatterns {
  public static readonly CHECK_PII_SAFETY = 'triggers.compliance.checkPiiSafety' as const;
  public static readonly LIST_TAMPER_ALERTS = 'triggers.security.listTamperAlerts' as const;
  public static readonly RESOLVE_TAMPER = 'triggers.security.resolveTamper' as const;
}
