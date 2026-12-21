import { CQRS_ALLOWED_EVENT_SOURCES } from './cqrs-event.patterns';

export class ContractEventPatterns {
  public static readonly SERVICE_REGISTRATION_REQUESTED = 'contract.service_registration_requested.v1';
  public static readonly SENT_FOR_SIGNING = 'contract.sent_for_signing.v1';
  public static readonly SIGN_REMINDER = 'contract.sign_reminder.v1';
  public static readonly SIGNED = 'contract.signed.v1';
  public static readonly ACTIVATED = 'contract.activated.v1';
  public static readonly CANCELLED = 'contract.cancelled.v1';
  public static readonly ACTIVATION_FAILED = 'contract.activation_failed.v1';
  public static readonly TERMINATED = 'contract.terminated.v1';
  public static readonly DEPOSIT_CHECK_REMINDER = 'contract.deposit_check_reminder.v1';
  public static readonly CHECKIN_CONFIRMED = 'contract.checkin_confirmed.v1';
  public static readonly EXPIRY_NOTICE_30D = 'contract.expiry_notice_30d.v1';
  public static readonly EXPIRY_NOTICE_7D = 'contract.expiry_notice_7d.v1';
  public static readonly EXPIRED = 'contract.expired.v1';
  public static readonly POST_EXPIRY_GRACE_CLOSED = 'contract.post_expiry_grace_closed.v1';
  public static readonly DEPOSIT_REFUND_DUE = 'contract.deposit_refund_due.v1';
  public static readonly SERVICE_COMPLETED = 'contract.service_completed.v1';
  public static readonly SERVICE_AUTO_ACCEPTED = 'contract.service_auto_accepted.v1';
  public static readonly WARRANTY_EXPIRED = 'contract.warranty_expired.v1';
  public static readonly CHANGE_ORDER_CANCELLED = 'contract.change_order_cancelled.v1';
  public static readonly TRIGGERS_FROZEN = 'contract.triggers_frozen.v1';
  public static readonly TRIGGERS_RESUMED = 'contract.triggers_resumed.v1';
  public static readonly VIOLATION_CASE_CREATED = 'contract.violation_case_created.v1';
  public static readonly PENALTY_ENFORCED = 'contract.penalty_enforced.v1';
  public static readonly RESTRICTION_LIFTED = 'contract.restriction_lifted.v1';
  public static readonly APPEAL_REMEDIED = 'contract.appeal_remedied.v1';
  public static readonly RENEWAL_APPROVED = 'contract.renewal_approved.v1';
  public static readonly RENEWAL_REJECTED = 'contract.renewal_rejected.v1';
}

export class BillingEventPatterns {
  public static readonly PAYMENT_RECEIVED = 'billing.payment_received.v1';
  public static readonly INVOICE_PAID = 'billing.invoice_paid.v1';
  public static readonly INVOICE_ISSUED = 'billing.invoice_issued.v1';
  public static readonly INVOICE_CANCELLED = 'billing.invoice_cancelled.v1';
  public static readonly REFUND_REQUESTED = 'billing.refund_requested.v1';
  public static readonly VIOLATION_REFUND_APPROVED = 'billing.violation_refund_approved.v1';
  public static readonly FINE_INVOICE_CREATED = 'billing.fine_invoice_created.v1';
  public static readonly INVOICE_MARKED_OVERDUE = 'billing.invoice_marked_overdue.v1';
  public static readonly PAYMENT_REMIND = 'billing.payment_remind.v1';
  public static readonly PAYMENT_RECONCILED = 'billing.payment_reconciled.v1';
  public static readonly CURE_PERIOD_ACTIVATED = 'billing.cure_period_activated.v1';
  public static readonly PENALTY_IMPOSED = 'billing.penalty_imposed.v1';
  public static readonly B2C_COMPENSATION_PROPOSED = 'billing.b2c_cancellation_compensation_proposed.v1';
  public static readonly ESCROW_RELEASE_REQUESTED = 'billing.escrow_release_requested.v1';
  public static readonly WARRANTY_DEPOSIT_RELEASED = 'billing.warranty_deposit_released.v1';
  public static readonly DEPOSIT_REFUND_REQUESTED = 'billing.deposit_refund_requested.v1';
}

export class MeteringEventPatterns {
  public static readonly WINDOW_OPENED = 'metering.window_opened.v1';
  public static readonly SPIKE_DETECTED = 'metering.spike_detected.v1';
  public static readonly SPIKE_ALERT = 'metering.spike_alert.v1';
  public static readonly OVERDUE_READING = 'metering.overdue_reading.v1';
}

export class ServicesEventPatterns {
  public static readonly APPOINTMENT_REMIND = 'services.appointment_remind.v1';
  public static readonly BOOKING_COMPLETED = 'catalog.booking.completed.v1';
  public static readonly BOOKING_CANCELLED = 'catalog.booking.cancelled.v1';
}

export class ViolationEventPatterns {
  public static readonly FINE_IMPOSED = 'violation.fine_imposed.v1';
  public static readonly REFUND_REQUESTED = 'violation.refund_requested.v1';
  public static readonly CASE_CREATED = 'violation.case_created.v1';
  public static readonly APPEAL_RESOLVED = 'violation.appeal_resolved.v1';
  public static readonly CASE_RESOLVED = 'violation.case_resolved.v1';
}

export class DisputeEventPatterns {
  public static readonly OPENED = 'dispute.opened.v1';
  public static readonly RESOLVED = 'dispute.resolved.v1';
}

export class ComplianceEventPatterns {
  public static readonly DOCUMENT_EXPIRING = 'compliance.document_expiring.v1';
  public static readonly DOCUMENT_EXPIRED = 'compliance.document_expired.v1';
  public static readonly PROVIDER_LOCKED = 'compliance.provider_locked.v1';
  public static readonly PII_PURGED = 'compliance.pii_purged.v1';
  public static readonly PII_PURGE_BLOCKED = 'compliance.pii_purge_blocked.v1';
}

export class SecurityEventPatterns {
  public static readonly INTEGRITY_TAMPER_DETECTED = 'security.integrity_tamper_detected.v1';
}

export class TriggerEventPatterns {
  public static readonly EXECUTED_SAFE = 'trigger.executed_safe.v1';
  public static readonly AWAITING_APPROVAL = 'trigger.awaiting_approval.v1';
}

export class AiDisputeEventPatterns {
  public static readonly REQUESTED = 'ai.dispute.requested.v1';
}

export const CONTRACT_SOURCES = [
  'urn:servicehub:contract-service',
  'contract-service',
  'servicehub.contract',
  'servicehub.internal',
];
export const BILLING_SOURCES = [
  'urn:servicehub:billing-service',
  'billing-service',
  'servicehub.billing',
  'servicehub.internal',
];
export const CATALOG_SOURCES = [
  'urn:servicehub:catalog-service',
  'catalog-service',
  'servicehub.catalog',
  'servicehub.internal',
];
export const IDENTITY_SOURCES = [
  'urn:servicehub:identity-service',
  'identity-service',
  'servicehub.identity',
  'servicehub.internal',
];
export const SIGNATURE_SOURCES = [
  'urn:servicehub:signature-service',
  'signature-service',
  'servicehub.signature',
  'servicehub.internal',
];

/**
 * Allowlist nguồn phát đáng tin cậy cho từng Domain Event, chống giả mạo event (spoofing).
 */
export const ALLOWED_EVENT_SOURCES: Record<string, string[]> = {
  [ContractEventPatterns.SERVICE_REGISTRATION_REQUESTED]: CONTRACT_SOURCES,
  [ContractEventPatterns.SENT_FOR_SIGNING]: CONTRACT_SOURCES,
  [ContractEventPatterns.SIGN_REMINDER]: CONTRACT_SOURCES,
  [ContractEventPatterns.SIGNED]: CONTRACT_SOURCES,
  [ContractEventPatterns.ACTIVATED]: CONTRACT_SOURCES,
  [ContractEventPatterns.CANCELLED]: CONTRACT_SOURCES,
  [ContractEventPatterns.ACTIVATION_FAILED]: CONTRACT_SOURCES,
  [ContractEventPatterns.TERMINATED]: CONTRACT_SOURCES,
  [ContractEventPatterns.DEPOSIT_CHECK_REMINDER]: CONTRACT_SOURCES,
  [ContractEventPatterns.CHECKIN_CONFIRMED]: CONTRACT_SOURCES,
  [ContractEventPatterns.EXPIRY_NOTICE_30D]: CONTRACT_SOURCES,
  [ContractEventPatterns.EXPIRY_NOTICE_7D]: CONTRACT_SOURCES,
  [ContractEventPatterns.EXPIRED]: CONTRACT_SOURCES,
  [ContractEventPatterns.POST_EXPIRY_GRACE_CLOSED]: CONTRACT_SOURCES,
  [ContractEventPatterns.DEPOSIT_REFUND_DUE]: CONTRACT_SOURCES,
  [ContractEventPatterns.SERVICE_COMPLETED]: CONTRACT_SOURCES,
  [ContractEventPatterns.SERVICE_AUTO_ACCEPTED]: CONTRACT_SOURCES,
  [ContractEventPatterns.WARRANTY_EXPIRED]: CONTRACT_SOURCES,
  [ContractEventPatterns.CHANGE_ORDER_CANCELLED]: CONTRACT_SOURCES,
  [ContractEventPatterns.TRIGGERS_FROZEN]: CONTRACT_SOURCES,
  [ContractEventPatterns.TRIGGERS_RESUMED]: CONTRACT_SOURCES,
  [ContractEventPatterns.VIOLATION_CASE_CREATED]: CONTRACT_SOURCES,
  [ContractEventPatterns.PENALTY_ENFORCED]: CONTRACT_SOURCES,
  [ContractEventPatterns.RESTRICTION_LIFTED]: CONTRACT_SOURCES,
  [ContractEventPatterns.APPEAL_REMEDIED]: CONTRACT_SOURCES,
  [ContractEventPatterns.RENEWAL_APPROVED]: CONTRACT_SOURCES,
  [ContractEventPatterns.RENEWAL_REJECTED]: CONTRACT_SOURCES,

  [BillingEventPatterns.PAYMENT_RECEIVED]: BILLING_SOURCES,
  [BillingEventPatterns.INVOICE_PAID]: BILLING_SOURCES,
  [BillingEventPatterns.INVOICE_ISSUED]: BILLING_SOURCES,
  [BillingEventPatterns.INVOICE_CANCELLED]: BILLING_SOURCES,
  [BillingEventPatterns.REFUND_REQUESTED]: BILLING_SOURCES,
  [BillingEventPatterns.VIOLATION_REFUND_APPROVED]: CONTRACT_SOURCES,
  [BillingEventPatterns.FINE_INVOICE_CREATED]: BILLING_SOURCES,
  [BillingEventPatterns.INVOICE_MARKED_OVERDUE]: BILLING_SOURCES,
  [BillingEventPatterns.PAYMENT_REMIND]: [...CONTRACT_SOURCES, ...BILLING_SOURCES],
  [BillingEventPatterns.PAYMENT_RECONCILED]: CONTRACT_SOURCES,
  [BillingEventPatterns.CURE_PERIOD_ACTIVATED]: CONTRACT_SOURCES,
  [BillingEventPatterns.PENALTY_IMPOSED]: CONTRACT_SOURCES,
  [BillingEventPatterns.B2C_COMPENSATION_PROPOSED]: CONTRACT_SOURCES,
  [BillingEventPatterns.ESCROW_RELEASE_REQUESTED]: CONTRACT_SOURCES,
  [BillingEventPatterns.WARRANTY_DEPOSIT_RELEASED]: CONTRACT_SOURCES,
  [BillingEventPatterns.DEPOSIT_REFUND_REQUESTED]: CONTRACT_SOURCES,

  [MeteringEventPatterns.WINDOW_OPENED]: CONTRACT_SOURCES,
  [MeteringEventPatterns.SPIKE_DETECTED]: BILLING_SOURCES,
  [MeteringEventPatterns.SPIKE_ALERT]: CONTRACT_SOURCES,
  [MeteringEventPatterns.OVERDUE_READING]: CONTRACT_SOURCES,

  [ServicesEventPatterns.APPOINTMENT_REMIND]: CONTRACT_SOURCES,
  [ServicesEventPatterns.BOOKING_COMPLETED]: [...CATALOG_SOURCES, ...CONTRACT_SOURCES],
  [ServicesEventPatterns.BOOKING_CANCELLED]: [...CATALOG_SOURCES, ...CONTRACT_SOURCES],

  [ViolationEventPatterns.FINE_IMPOSED]: CONTRACT_SOURCES,
  [ViolationEventPatterns.REFUND_REQUESTED]: CONTRACT_SOURCES,
  [ViolationEventPatterns.CASE_CREATED]: CONTRACT_SOURCES,
  [ViolationEventPatterns.APPEAL_RESOLVED]: CONTRACT_SOURCES,
  [ViolationEventPatterns.CASE_RESOLVED]: CONTRACT_SOURCES,

  [DisputeEventPatterns.OPENED]: CONTRACT_SOURCES,
  [DisputeEventPatterns.RESOLVED]: CONTRACT_SOURCES,

  [ComplianceEventPatterns.DOCUMENT_EXPIRING]: [...IDENTITY_SOURCES, ...CONTRACT_SOURCES],
  [ComplianceEventPatterns.DOCUMENT_EXPIRED]: IDENTITY_SOURCES,
  [ComplianceEventPatterns.PROVIDER_LOCKED]: CONTRACT_SOURCES,
  [ComplianceEventPatterns.PII_PURGED]: CONTRACT_SOURCES,
  [ComplianceEventPatterns.PII_PURGE_BLOCKED]: CONTRACT_SOURCES,

  [SecurityEventPatterns.INTEGRITY_TAMPER_DETECTED]: CONTRACT_SOURCES,
  [TriggerEventPatterns.EXECUTED_SAFE]: CONTRACT_SOURCES,
  [TriggerEventPatterns.AWAITING_APPROVAL]: CONTRACT_SOURCES,
  [AiDisputeEventPatterns.REQUESTED]: CONTRACT_SOURCES,
};

export function isAllowedEventSource(eventType: string, source?: string): boolean {
  const allowed = ALLOWED_EVENT_SOURCES[eventType] ?? CQRS_ALLOWED_EVENT_SOURCES[eventType];
  if (!allowed) {
    return false;
  }
  return Boolean(source && allowed.includes(source));
}
