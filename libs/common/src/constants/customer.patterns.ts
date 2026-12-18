export class CustomerPatterns {
    /*
        ===============================
            Audit Log Service
        ===============================
    */
    public static readonly AUDIT = "customer.audit.";

    /*
        ===============================
            Billing Service
        ===============================
    */
    public static readonly INVOICES = "customer.invoices.";
    public static readonly PAYMENTS = "customer.payments.";

    public static readonly FETCH_INVOICES = this.INVOICES + "fetch";
    public static readonly CREATE_QR_CODE = this.INVOICES + "create-qr-code";
    public static readonly CHECK_PAYMENT_STATUS =
        this.INVOICES + "check-payment-status";

    /*
        ===============================
            Catalog Service
        ===============================
    */
    public static readonly CATEGORIES = "customer.categories.";
    public static readonly SERVICES = "customer.services.";
    public static readonly UNITS = "customer.units.";

    public static readonly GET_HOME_CATEGORIES =
        this.CATEGORIES + "get-home-categories";

    public static readonly GET_ACTIVE_SERVICES_FOR_POPULAR =
        this.SERVICES + "get-active-services-for-popular";

    public static readonly GET_POPULAR_SERVICE_DETAIL =
        this.SERVICES + "get-popular-services";

    public static readonly GET_SERVICE_PRICE_MAPPINGS =
        this.SERVICES + "get-service-price-mappings";

    public static readonly GET_SERVICES = this.SERVICES + "get-services";

    public static readonly GET_CATEGORIES = this.CATEGORIES + "get-categories";

    public static readonly GET_SERVICE_DETAIL =
        this.SERVICES + "get-service-detail";

    public static readonly CREATE_SERVICE_REPORT =
        this.SERVICES + "create-service-report";
    public static readonly GET_MY_SERVICE_REPORTS =
        this.SERVICES + "get-my-service-reports";
    public static readonly ADMIN_LIST_SERVICE_REPORTS =
        this.SERVICES + "admin-list-service-reports";
    public static readonly ADMIN_GET_SERVICE_REPORT_DETAIL =
        this.SERVICES + "admin-get-service-report-detail";
    public static readonly ADMIN_REVIEW_SERVICE_REPORT =
        this.SERVICES + "admin-review-service-report";

    public static readonly GET_RELATED_SERVICES =
        this.SERVICES + "get-related-services";

    public static readonly GET_PROVIDER_SERVICES_AND_PROPERTIES =
        this.SERVICES + "get-provider-services-and-properties";

    public static readonly VALIDATE_SERVICE_PRICE =
        this.SERVICES + "validate-service-price";

    public static readonly GET_SERVICE_PRICE_DETAILS =
        this.SERVICES + "get-service-price-details";
    /*
        ===============================
            Contract Service
        ===============================
    */
    public static readonly CONTRACTS = "customer.contracts.";
    public static readonly TEMPLATES = "customer.templates.";
    public static readonly TERMS = "customer.terms.";
    public static readonly VIOLATIONS = "customer.violations.";

    public static readonly GET_POPULAR_SERVICES =
        this.CONTRACTS + "get-popular-services";
    public static readonly CREATE_SERVICE_REQUEST =
        this.CONTRACTS + "create-service-request";

    public static readonly GET_MARKETPLACE_RESTRICTIONS =
        this.CONTRACTS + "get-marketplace-restrictions";

    public static readonly CHECK_SERVICE_ACCESS =
        this.CONTRACTS + "check-service-access";

    public static readonly CHECK_PROVIDER_ACCESS =
        this.CONTRACTS + "check-provider-access";

    public static readonly GET_PROVIDER_SERVICE_INSIGHTS =
        this.CONTRACTS + "get-provider-service-insights";

    public static readonly CREATE_SERVICE_BOOKING =
        this.CONTRACTS + "create_service_booking";

    public static readonly GET_CONTRACT_FILE_HASH_FOR_SIGNING =
        this.CONTRACTS + "get-contract-file-hash-for-signing";

    public static readonly GET_CONTRACT_FILE_HASH_FOR_VERIFY =
        this.CONTRACTS + "get_contract_file_hash_for_verify";

    public static readonly GET_USED_SERVICES =
        this.CONTRACTS + "get-used-services";

    public static readonly GET_USED_SERVICE_DETAIL =
        this.CONTRACTS + "get-used-service-detail";
    public static readonly GET_DUE_RECURRING_BILLING_PERIODS =
        this.CONTRACTS + "get-due-recurring-billing-periods";
    public static readonly GET_RECURRING_BILLING_PERIOD_FOR_DATE =
        this.CONTRACTS + "get-recurring-billing-period-for-date";
    public static readonly GET_CONTRACT_SETTLEMENT_CONTEXT =
        this.CONTRACTS + "get-contract-settlement-context";
    public static readonly GET_CONTRACT_STATUSES_BY_IDS =
        this.CONTRACTS + "get-contract-statuses-by-ids";

    public static readonly GET_VIOLATION_RULES =
        this.VIOLATIONS + "get-violation-rules";
    public static readonly CREATE_VIOLATION_REPORT =
        this.VIOLATIONS + "create-violation-report";
    public static readonly GET_VIOLATION_REPORTS =
        this.VIOLATIONS + "get-violation-reports";
    public static readonly GET_VIOLATION_REPORT =
        this.VIOLATIONS + "get-violation-report";
    public static readonly CANCEL_VIOLATION_REPORT =
        this.VIOLATIONS + "cancel-violation-report";
    public static readonly CREATE_VIOLATION_APPEAL =
        this.VIOLATIONS + "create-violation-appeal";
    public static readonly ADMIN_LIST_VIOLATION_APPEALS =
        this.VIOLATIONS + "admin-list-appeals";
    public static readonly ADMIN_REVIEW_VIOLATION_APPEAL =
        this.VIOLATIONS + "admin-review-appeal";
    public static readonly ADMIN_GET_VIOLATION_DISPUTE_RESOLUTION =
        this.VIOLATIONS + "admin-get-dispute-resolution";
    public static readonly ADMIN_RESOLVE_VIOLATION_DISPUTE =
        this.VIOLATIONS + "admin-resolve-dispute";

    public static readonly GET_CONTRACT_FILE_FOR_VIEWING =
        this.CONTRACTS + "get-contract-file-for-viewing";

    public static readonly ACTIVATE_CONTRACT_AFTER_CUSTOMER_SIGN =
        this.CONTRACTS + "activate-contract-after-customer-sign";
    public static readonly NOTIFY_CONTRACT_PROVIDER_SIGNED =
        this.CONTRACTS + "notify-contract-provider-signed";
    public static readonly ACTIVATE_CONTRACT_AFTER_PREPAYMENT =
        this.CONTRACTS + "activate-contract-after-prepayment";

    public static readonly CONFIRM_CONTRACT_TERMS =
        this.CONTRACTS + "confirm-contract-terms";
    public static readonly CANCEL_CUSTOMER_CONTRACT =
        this.CONTRACTS + "cancel-customer-contract";
    public static readonly CREATE_CONTRACT_RENEWAL_REQUEST =
        this.CONTRACTS + "create-renewal-request";
    public static readonly CHECK_CUSTOMER_OUTSTANDING_INVOICES =
        this.CONTRACTS + "check-customer-outstanding-invoices";
    public static readonly FINALIZE_CONTRACT_RENEWAL =
        this.CONTRACTS + "finalize-renewal";
    public static readonly CREATE_CONTRACT_PREPAYMENT_INVOICE =
        this.CONTRACTS + "create-prepayment-invoice";
    public static readonly CREATE_CONTRACT_DEPOSIT_INVOICE =
        this.CONTRACTS + "create-deposit-invoice";
    public static readonly CHECK_CONTRACT_REQUIRED_PAYMENTS =
        this.CONTRACTS + "check-contract-required-payments";
    public static readonly DELETE_CONTRACT_PREPAYMENT_INVOICE =
        this.CONTRACTS + "delete-prepayment-invoice";
    public static readonly CANCEL_CONTRACT_PREPAYMENT_INVOICE =
        this.CONTRACTS + "cancel-prepayment-invoice";

    /*
        ===============================
            Identity & eKYC Service
        ===============================
    */
    public static readonly EKYC = "customer.ekyc.";
    public static readonly EKYC_OCR = this.EKYC + "ocr";
    public static readonly EKYC_VERIFY_FACE = this.EKYC + "verify-face";
    public static readonly EKYC_RESET = this.EKYC + "reset";
    public static readonly IDENTITIES = "customer.identities.";

    public static readonly SUBMIT_EKYC = CustomerPatterns.EKYC + "submit";

    public static readonly OCR = CustomerPatterns.EKYC + "ocr";

    public static readonly VERIFY_FACE = CustomerPatterns.EKYC + "verify-face";

    public static readonly RESET_EKYC = CustomerPatterns.EKYC + "reset";

    public static readonly GET_PROVIDER_IN_POPULAR =
        this.IDENTITIES + "get-provider-in-popular";

    public static readonly GET_PROVIDER_SUMMARY =
        this.IDENTITIES + "get-provider-summary";

    public static readonly GET_ACCESSIBLE_PROVIDERS =
        this.IDENTITIES + "get-accessible-providers";

    public static readonly GET_PROVIDER_DETAIL_FOR_CUSTOMER =
        this.IDENTITIES + "get-provider-detail-for-customer";

    public static readonly GET_PROVIDER_IDENTITY_ID_FOR_CHAT =
        this.IDENTITIES + "get-provider-identity-id-for-chat";

    public static readonly GET_CONVERSATION_MEMBER_NAMES =
        this.IDENTITIES + "get-conversation-member-names";

    public static readonly GET_CUSTOMER_INFORMATION =
        this.IDENTITIES + "get-customer-information";

    public static readonly GET_CUSTOMER_REFUND_PAYOUT_PROFILE =
        this.IDENTITIES + "get-customer-refund-payout-profile";

    public static readonly GET_BANKS = this.IDENTITIES + "get-banks";

    public static readonly UPDATE_CUSTOMER_BANK_ACCOUNT =
        this.IDENTITIES + "update-customer-bank-account";

    public static readonly LOOKUP_CUSTOMER_BANK_ACCOUNT =
        this.IDENTITIES + "lookup-customer-bank-account";

    public static readonly LOOKUP_CUSTOMER_BANK_ACCOUNT_LEGACY =
        this.IDENTITIES + "lookup-customer-bank-account-legacy";

    public static readonly GET_SIGNATURE_INFOR =
        this.IDENTITIES + "get-signature-infor";

    public static readonly GET_PROVIDERS_FULL =
        this.IDENTITIES + "get-providers-full";

    /*
        ===============================
            Notification Service
        ===============================
    */
    public static readonly NOTIFICATION = "customer.notification.";

    public static readonly NOTIFY_SERVICE_REGISTRATION =
        this.NOTIFICATION + "notify-service-registration";

    /*
        ===============================
            Signature Service
        ===============================
    */
    public static readonly KEYS = "customer.keys.";
    public static readonly SIGNATURES = "customer.signatures.";

    public static readonly GET_DIGITAL_SIGNATURE_IN_SETTING =
        this.KEYS + "get-digital-signature-in-setting";

    public static readonly CREATE_SIGNATURE = this.KEYS + "create";

    public static readonly SIGN_CONTRACT_FILE =
        this.SIGNATURES + "sign-contract-file";

    public static readonly VERIFY_CONTRACT =
        this.SIGNATURES + "verify-contract";

    public static readonly GET_SIGNATURES_BY_CONTRACT_FILE_IDS =
        this.SIGNATURES + "get-signatures-by-contract-file-ids";
}
