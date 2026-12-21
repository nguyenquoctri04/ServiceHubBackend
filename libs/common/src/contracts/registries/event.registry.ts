import {
  AiDisputeEventPatterns,
  BillingEventPatterns,
  ComplianceEventPatterns,
  ContractEventPatterns,
  DisputeEventPatterns,
  MeteringEventPatterns,
  SecurityEventPatterns,
  ServicesEventPatterns,
  TriggerEventPatterns,
  ViolationEventPatterns,
} from '../../constants/event.patterns';

export type EventLifecycleStatus = 'ACTIVE' | 'DEPRECATED' | 'RESERVED';

export type ServiceSourceName =
  | 'contract-service'
  | 'billing-service'
  | 'catalog-service'
  | 'identity-service'
  | 'signature-service';

export interface DomainEventContract {
  eventType: string;
  owner: ServiceSourceName;
  allowedSources: string[];
  status: EventLifecycleStatus;
  bindings: string[];
  strictOrder?: boolean;
  streamName?: string | null;
  note?: string;
}

const Q = {
  CATALOG: 'catalog_queue',
  BILLING: 'billing_queue',
  CONTRACT: 'contract_queue',
  NOTIFICATION: 'notification_queue',
  IDENTITY: 'identity_queue',
  AUDIT: 'audit_queue',
} as const;

const SOURCES: Record<ServiceSourceName, string[]> = {
  'contract-service': ['urn:servicehub:contract-service', 'contract-service', 'servicehub.contract', 'servicehub.internal'],
  'billing-service': ['urn:servicehub:billing-service', 'billing-service', 'servicehub.billing', 'servicehub.internal'],
  'catalog-service': ['urn:servicehub:catalog-service', 'catalog-service', 'servicehub.catalog', 'servicehub.internal'],
  'identity-service': ['urn:servicehub:identity-service', 'identity-service', 'servicehub.identity', 'servicehub.internal'],
  'signature-service': ['urn:servicehub:signature-service', 'signature-service', 'servicehub.signature', 'servicehub.internal'],
};

/**
 * Single Source of Truth cho 66 Domain Events (KHÔNG bao gồm Operational Events hay RPC patterns).
 * Track B (Event Audit) cập nhật registry này sau C3.
 */
export const DOMAIN_EVENT_REGISTRY: Record<string, DomainEventContract> = {
  // === Contract Domain Events (27) ===
  [ContractEventPatterns.SERVICE_REGISTRATION_REQUESTED]: {
    eventType: ContractEventPatterns.SERVICE_REGISTRATION_REQUESTED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [ContractEventPatterns.SENT_FOR_SIGNING]: {
    eventType: ContractEventPatterns.SENT_FOR_SIGNING,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [ContractEventPatterns.SIGN_REMINDER]: {
    eventType: ContractEventPatterns.SIGN_REMINDER,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [ContractEventPatterns.SIGNED]: {
    eventType: ContractEventPatterns.SIGNED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT, Q.NOTIFICATION, Q.AUDIT],
    note: 'Activated in Wave 5 (Signing Activation Saga)',
  },
  [ContractEventPatterns.ACTIVATED]: {
    eventType: ContractEventPatterns.ACTIVATED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.CATALOG, Q.CONTRACT, Q.NOTIFICATION, Q.AUDIT],
  },
  [ContractEventPatterns.CANCELLED]: {
    eventType: ContractEventPatterns.CANCELLED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.CATALOG, Q.BILLING, Q.NOTIFICATION, Q.AUDIT],
  },
  [ContractEventPatterns.ACTIVATION_FAILED]: {
    eventType: ContractEventPatterns.ACTIVATION_FAILED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING],
  },
  [ContractEventPatterns.TERMINATED]: {
    eventType: ContractEventPatterns.TERMINATED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.CATALOG, Q.NOTIFICATION, Q.AUDIT],
  },
  [ContractEventPatterns.DEPOSIT_CHECK_REMINDER]: {
    eventType: ContractEventPatterns.DEPOSIT_CHECK_REMINDER,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [ContractEventPatterns.CHECKIN_CONFIRMED]: {
    eventType: ContractEventPatterns.CHECKIN_CONFIRMED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [ContractEventPatterns.EXPIRY_NOTICE_30D]: {
    eventType: ContractEventPatterns.EXPIRY_NOTICE_30D,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [ContractEventPatterns.EXPIRY_NOTICE_7D]: {
    eventType: ContractEventPatterns.EXPIRY_NOTICE_7D,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [ContractEventPatterns.EXPIRED]: {
    eventType: ContractEventPatterns.EXPIRED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING, Q.NOTIFICATION, Q.AUDIT],
  },
  [ContractEventPatterns.POST_EXPIRY_GRACE_CLOSED]: {
    eventType: ContractEventPatterns.POST_EXPIRY_GRACE_CLOSED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [ContractEventPatterns.DEPOSIT_REFUND_DUE]: {
    eventType: ContractEventPatterns.DEPOSIT_REFUND_DUE,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [ContractEventPatterns.SERVICE_COMPLETED]: {
    eventType: ContractEventPatterns.SERVICE_COMPLETED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'DEPRECATED',
    bindings: [Q.CONTRACT],
    note: 'D-03: Gỡ hoàn toàn ở Wave 3 sau khi drain backlog',
  },
  [ContractEventPatterns.SERVICE_AUTO_ACCEPTED]: {
    eventType: ContractEventPatterns.SERVICE_AUTO_ACCEPTED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING, Q.NOTIFICATION],
  },
  [ContractEventPatterns.WARRANTY_EXPIRED]: {
    eventType: ContractEventPatterns.WARRANTY_EXPIRED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING, Q.NOTIFICATION],
  },
  [ContractEventPatterns.CHANGE_ORDER_CANCELLED]: {
    eventType: ContractEventPatterns.CHANGE_ORDER_CANCELLED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING, Q.NOTIFICATION],
  },
  [ContractEventPatterns.TRIGGERS_FROZEN]: {
    eventType: ContractEventPatterns.TRIGGERS_FROZEN,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.AUDIT],
  },
  [ContractEventPatterns.TRIGGERS_RESUMED]: {
    eventType: ContractEventPatterns.TRIGGERS_RESUMED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.AUDIT],
  },
  [ContractEventPatterns.VIOLATION_CASE_CREATED]: {
    eventType: ContractEventPatterns.VIOLATION_CASE_CREATED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.AUDIT],
  },
  [ContractEventPatterns.PENALTY_ENFORCED]: {
    eventType: ContractEventPatterns.PENALTY_ENFORCED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.AUDIT],
  },
  [ContractEventPatterns.RESTRICTION_LIFTED]: {
    eventType: ContractEventPatterns.RESTRICTION_LIFTED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.AUDIT],
  },
  [ContractEventPatterns.APPEAL_REMEDIED]: {
    eventType: ContractEventPatterns.APPEAL_REMEDIED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.AUDIT],
  },
  [ContractEventPatterns.RENEWAL_APPROVED]: {
    eventType: ContractEventPatterns.RENEWAL_APPROVED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.AUDIT],
  },
  [ContractEventPatterns.RENEWAL_REJECTED]: {
    eventType: ContractEventPatterns.RENEWAL_REJECTED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.AUDIT],
  },

  // === Billing Domain Events (16) ===
  [BillingEventPatterns.PAYMENT_RECEIVED]: {
    eventType: BillingEventPatterns.PAYMENT_RECEIVED,
    owner: 'billing-service',
    allowedSources: SOURCES['billing-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [BillingEventPatterns.INVOICE_PAID]: {
    eventType: BillingEventPatterns.INVOICE_PAID,
    owner: 'billing-service',
    allowedSources: SOURCES['billing-service'],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT, Q.NOTIFICATION],
  },
  [BillingEventPatterns.INVOICE_ISSUED]: {
    eventType: BillingEventPatterns.INVOICE_ISSUED,
    owner: 'billing-service',
    allowedSources: SOURCES['billing-service'],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT, Q.NOTIFICATION],
  },
  [BillingEventPatterns.INVOICE_CANCELLED]: {
    eventType: BillingEventPatterns.INVOICE_CANCELLED,
    owner: 'billing-service',
    allowedSources: SOURCES['billing-service'],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT, Q.NOTIFICATION],
    note: 'Activated in Wave 5 for soft-void & ContractInvoiceSummaryProjection',
  },
  [BillingEventPatterns.REFUND_REQUESTED]: {
    eventType: BillingEventPatterns.REFUND_REQUESTED,
    owner: 'billing-service',
    allowedSources: SOURCES['billing-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.AUDIT],
  },
  [BillingEventPatterns.VIOLATION_REFUND_APPROVED]: {
    eventType: BillingEventPatterns.VIOLATION_REFUND_APPROVED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING],
  },
  [BillingEventPatterns.FINE_INVOICE_CREATED]: {
    eventType: BillingEventPatterns.FINE_INVOICE_CREATED,
    owner: 'billing-service',
    allowedSources: SOURCES['billing-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [BillingEventPatterns.INVOICE_MARKED_OVERDUE]: {
    eventType: BillingEventPatterns.INVOICE_MARKED_OVERDUE,
    owner: 'billing-service',
    allowedSources: SOURCES['billing-service'],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT, Q.NOTIFICATION],
  },
  [BillingEventPatterns.PAYMENT_REMIND]: {
    eventType: BillingEventPatterns.PAYMENT_REMIND,
    owner: 'contract-service',
    allowedSources: [...SOURCES['contract-service'], ...SOURCES['billing-service']],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [BillingEventPatterns.PAYMENT_RECONCILED]: {
    eventType: BillingEventPatterns.PAYMENT_RECONCILED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'DEPRECATED',
    bindings: [],
    note: 'D-04: Xóa hoàn toàn ở Wave 3 (trigger.executed_safe.v1 đã đảm nhiệm)',
  },
  [BillingEventPatterns.CURE_PERIOD_ACTIVATED]: {
    eventType: BillingEventPatterns.CURE_PERIOD_ACTIVATED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [BillingEventPatterns.PENALTY_IMPOSED]: {
    eventType: BillingEventPatterns.PENALTY_IMPOSED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING, Q.AUDIT],
  },
  [BillingEventPatterns.B2C_COMPENSATION_PROPOSED]: {
    eventType: BillingEventPatterns.B2C_COMPENSATION_PROPOSED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING],
  },
  [BillingEventPatterns.ESCROW_RELEASE_REQUESTED]: {
    eventType: BillingEventPatterns.ESCROW_RELEASE_REQUESTED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING, Q.AUDIT],
  },
  [BillingEventPatterns.WARRANTY_DEPOSIT_RELEASED]: {
    eventType: BillingEventPatterns.WARRANTY_DEPOSIT_RELEASED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING, Q.AUDIT],
  },
  [BillingEventPatterns.DEPOSIT_REFUND_REQUESTED]: {
    eventType: BillingEventPatterns.DEPOSIT_REFUND_REQUESTED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'DEPRECATED',
    bindings: [Q.BILLING],
    note: 'Gỡ ở Wave 3 sau drain-before-unbind',
  },

  // === Metering Domain Events (4) ===
  [MeteringEventPatterns.WINDOW_OPENED]: {
    eventType: MeteringEventPatterns.WINDOW_OPENED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [MeteringEventPatterns.SPIKE_DETECTED]: {
    eventType: MeteringEventPatterns.SPIKE_DETECTED,
    owner: 'billing-service',
    allowedSources: SOURCES['billing-service'],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT],
  },
  [MeteringEventPatterns.SPIKE_ALERT]: {
    eventType: MeteringEventPatterns.SPIKE_ALERT,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [MeteringEventPatterns.OVERDUE_READING]: {
    eventType: MeteringEventPatterns.OVERDUE_READING,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },

  // === Services / Catalog Booking Events (3) ===
  [ServicesEventPatterns.APPOINTMENT_REMIND]: {
    eventType: ServicesEventPatterns.APPOINTMENT_REMIND,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },
  [ServicesEventPatterns.BOOKING_COMPLETED]: {
    eventType: ServicesEventPatterns.BOOKING_COMPLETED,
    owner: 'catalog-service',
    allowedSources: [...SOURCES['catalog-service'], ...SOURCES['contract-service']],
    status: 'DEPRECATED',
    bindings: [Q.CONTRACT],
  },
  [ServicesEventPatterns.BOOKING_CANCELLED]: {
    eventType: ServicesEventPatterns.BOOKING_CANCELLED,
    owner: 'catalog-service',
    allowedSources: [...SOURCES['catalog-service'], ...SOURCES['contract-service']],
    status: 'DEPRECATED',
    bindings: [Q.CONTRACT],
  },

  // === Violation Domain Events (5) ===
  [ViolationEventPatterns.FINE_IMPOSED]: {
    eventType: ViolationEventPatterns.FINE_IMPOSED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.BILLING],
  },
  [ViolationEventPatterns.REFUND_REQUESTED]: {
    eventType: ViolationEventPatterns.REFUND_REQUESTED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'DEPRECATED',
    bindings: [Q.BILLING],
    note: 'Gỡ ở Wave 3 sau khi chuyển hoàn toàn sang billing.violation_refund_approved.v1',
  },
  [ViolationEventPatterns.CASE_CREATED]: {
    eventType: ViolationEventPatterns.CASE_CREATED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT],
  },
  [ViolationEventPatterns.APPEAL_RESOLVED]: {
    eventType: ViolationEventPatterns.APPEAL_RESOLVED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT],
  },
  [ViolationEventPatterns.CASE_RESOLVED]: {
    eventType: ViolationEventPatterns.CASE_RESOLVED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION],
  },

  // === Dispute Domain Events (2) ===
  [DisputeEventPatterns.OPENED]: {
    eventType: DisputeEventPatterns.OPENED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'DEPRECATED',
    bindings: [Q.CONTRACT],
  },
  [DisputeEventPatterns.RESOLVED]: {
    eventType: DisputeEventPatterns.RESOLVED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'DEPRECATED',
    bindings: [Q.CONTRACT],
  },

  // === Compliance Domain Events (5) ===
  [ComplianceEventPatterns.DOCUMENT_EXPIRING]: {
    eventType: ComplianceEventPatterns.DOCUMENT_EXPIRING,
    owner: 'identity-service',
    allowedSources: [...SOURCES['identity-service'], ...SOURCES['contract-service']],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT, Q.NOTIFICATION, Q.AUDIT],
  },
  [ComplianceEventPatterns.DOCUMENT_EXPIRED]: {
    eventType: ComplianceEventPatterns.DOCUMENT_EXPIRED,
    owner: 'identity-service',
    allowedSources: SOURCES['identity-service'],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT, Q.AUDIT],
  },
  [ComplianceEventPatterns.PROVIDER_LOCKED]: {
    eventType: ComplianceEventPatterns.PROVIDER_LOCKED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.IDENTITY, Q.AUDIT],
  },
  [ComplianceEventPatterns.PII_PURGED]: {
    eventType: ComplianceEventPatterns.PII_PURGED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.IDENTITY, Q.AUDIT],
  },
  [ComplianceEventPatterns.PII_PURGE_BLOCKED]: {
    eventType: ComplianceEventPatterns.PII_PURGE_BLOCKED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.AUDIT],
  },

  // === Security, Trigger & AI Dispute Events (4) ===
  [SecurityEventPatterns.INTEGRITY_TAMPER_DETECTED]: {
    eventType: SecurityEventPatterns.INTEGRITY_TAMPER_DETECTED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.AUDIT],
  },
  [TriggerEventPatterns.EXECUTED_SAFE]: {
    eventType: TriggerEventPatterns.EXECUTED_SAFE,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.AUDIT],
  },
  [TriggerEventPatterns.AWAITING_APPROVAL]: {
    eventType: TriggerEventPatterns.AWAITING_APPROVAL,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.NOTIFICATION, Q.AUDIT],
  },
  [AiDisputeEventPatterns.REQUESTED]: {
    eventType: AiDisputeEventPatterns.REQUESTED,
    owner: 'contract-service',
    allowedSources: SOURCES['contract-service'],
    status: 'ACTIVE',
    bindings: [Q.CONTRACT],
  },
};
