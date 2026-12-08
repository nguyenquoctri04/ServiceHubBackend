/*
  ===============================
    Audit Log Service
  ===============================
*/
export const CUSTOMER_AUDIT_SERVICE_PREFIX = "api/customer/audit";

export const CUSTOMER_AUDIT_ENDPOINT = {};

/*
  ===============================
    Billing Service
  ===============================
*/
export const CUSTOMER_BILLING_SERVICE_PREFIX = "api/customer/billing";

export const CUSTOMER_INVOICES = CUSTOMER_BILLING_SERVICE_PREFIX + "/invoices";
export const CUSTOMER_INVOICE_QR_CODE = CUSTOMER_INVOICES + "/:invoiceId/qr-code";
export const CUSTOMER_INVOICE_PAYMENT_STATUS =
  CUSTOMER_INVOICES + "/:invoiceId/payment-status";
export const CUSTOMER_PAYMENTS = CUSTOMER_BILLING_SERVICE_PREFIX + "/payments";

export const CUSTOMER_BILLING_ENDPOINT = {};

/*
  ===============================
    Catalog Service
  ===============================
*/
export const CUSTOMER_CATALOG_SERVICE_PREFIX = "api/customer/catalog";

export const CUSTOMER_CATEGORIES =
    CUSTOMER_CATALOG_SERVICE_PREFIX + "/categories";
export const CUSTOMER_SERVICES = CUSTOMER_CATALOG_SERVICE_PREFIX + "/services";
export const CUSTOMER_UNITS = CUSTOMER_CATALOG_SERVICE_PREFIX + "/units";

export const CUSTOMER_CATALOG_ENDPOINT = {
    FETCH_HOME: "home",
    FETCH_SERVICE_DETAIL: "detail",
    CREATE_SERVICE_REPORT: "detail/:id/reports",
};

/*
  ===============================
    Contract Service
  ===============================
*/
export const CUSTOMER_CONTRACT_SERVICE_PREFIX = "api/customer/contract";

export const CUSTOMER_CONTRACTS =
    CUSTOMER_CONTRACT_SERVICE_PREFIX + "/contracts";
export const CUSTOMER_TEMPLATES =
    CUSTOMER_CONTRACT_SERVICE_PREFIX + "/templates";
export const CUSTOMER_TERMS = CUSTOMER_CONTRACT_SERVICE_PREFIX + "/terms";
export const CUSTOMER_VIOLATIONS =
    CUSTOMER_CONTRACT_SERVICE_PREFIX + "/violations";
export const CUSTOMER_VIOLATION_REPORTS_ROUTE = "reports";
export const CUSTOMER_VIOLATION_REPORTS =
    CUSTOMER_VIOLATIONS + "/" + CUSTOMER_VIOLATION_REPORTS_ROUTE;
export const CUSTOMER_VIOLATION_REPORT_DETAIL_ROUTE = "reports/:id";
export const CUSTOMER_VIOLATION_REPORT_CANCEL_ROUTE = "reports/:id/cancel";
export const CUSTOMER_VIOLATION_REPORT_APPEAL_ROUTE = "reports/:id/appeals";

export const CUSTOMER_CONTRACT_ENDPOINT = {
    CREATE_SERVICE_BOOKING: "booking",
    GET_USED_SERVICES: "used",
    VIEW_CONTRACT: ":contractId/file",
    CONFIRM_TERMS: ":contractId/confirm-terms",
    CANCEL_SERVICE: ":contractId/cancel",
    REQUEST_CONTRACT_RENEWAL: ":contractId/renewal-requests",
};

/*
  ===============================
    Identity & eKYC Service
  ===============================
*/
export const CUSTOMER_IDENTITY_SERVICE_PREFIX = "api/customer/identity";

export const CUSTOMER_EKYC = CUSTOMER_IDENTITY_SERVICE_PREFIX + "/ekyc";
export const CUSTOMER_EKYC_ENDPOINT = {
    OCR: "ocr",
    VERIFY_FACE: "verify-face",
    RESET: "reset",
};
export const CUSTOMER_IDENTITIES =
    CUSTOMER_IDENTITY_SERVICE_PREFIX + "/identities";

export const CUSTOMER_IDENTITY_ENDPOINT = {
    FETCH_PROVIDER_DETAIL: "providers/:id/detail",
    FETCH_CUSTOMER_INFORMATION: "detail",
    BANKS: "banks",
    BANK_ACCOUNT: "bank-account",
    BANK_ACCOUNT_LOOKUP: "bank-account/lookup",
    BANK_ACCOUNT_LOOKUP_LEGACY: "bank-account/lookup-legacy",
    SUBMIT_EKYC: "submit",
    OCR: "ocr",
    VERIFY_FACE: "verify-face",
};

/*
  ===============================
    Notification Service
  ===============================
*/
export const CUSTOMER_NOTIFICATION_SERVICE_PREFIX = "api/customer/notification";
export const CONVERSATION_PREFIX = "api/conversations";

export const CUSTOMER_NOTIFICATION_ENDPOINT = {};

/*
  ===============================
    Signature Service
  ===============================
*/
export const CUSTOMER_SIGNATURE_SERVICE_PREFIX = "api/customer/signature";

export const CUSTOMER_KEYS = CUSTOMER_SIGNATURE_SERVICE_PREFIX + "/keys";
export const CUSTOMER_SIGNATURES =
    CUSTOMER_SIGNATURE_SERVICE_PREFIX + "/signatures";

export const CUSTOMER_SIGNATURE_ENDPOINT = {
    VERIFY_CONTRACT: ":contractFileId/verify",
};
