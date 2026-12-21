export class ProviderBillingPatterns {
  // Invoices
  public static readonly INVOICES_FIND = 'billing.invoices.find';
  public static readonly INVOICES_PAY = 'billing.invoices.pay';
  public static readonly INVOICES_REMIND = 'billing.invoices.remind';
  public static readonly INVOICES_OUTSTANDING_TOTALS = 'billing.invoices.outstandingTotals';

  // Meters
  public static readonly METERS_FIND = 'billing.meters.find';
  public static readonly METERS_CREATE = 'billing.meters.create';
  public static readonly METERS_UPDATE = 'billing.meters.update';
  public static readonly METERS_GROUPED = 'billing.meters.grouped';
  public static readonly METERS_READING_CREATE = 'billing.meters.reading.create';
  public static readonly METERS_READING_CANCEL = 'billing.meters.reading.cancel';
  public static readonly METERS_OCR = 'billing.meters.ocr';
  public static readonly METERS_OCR_CONFIRM = 'billing.meters.ocr.confirm';
  public static readonly METERS_IMPORT_PREVIEW = 'billing.meters.import.preview';
  public static readonly METERS_IMPORT_CONFIRM = 'billing.meters.import.confirm';

  // Cross-Service Batch RPCs
  public static readonly CATALOG_ROOMS_BY_IDS = 'catalog.rooms.findByIds';
  public static readonly CONTRACTS_BY_IDS = 'contracts.byIds';

  // Provider Dashboard & Analytics
  public static readonly INVOICES_DASHBOARD_STATS = 'billing.invoices.dashboardStats';
  public static readonly INVOICES_REVENUE_GROWTH = 'billing.invoices.revenueGrowth';
  public static readonly INVOICES_AGING = 'billing.invoices.aging';
  public static readonly INVOICES_RECENT_PAYMENTS = 'billing.invoices.recentPayments';
  public static readonly REVENUE_SUMMARY = 'billing.revenue.summary';
  public static readonly REVENUE_TRANSACTIONS = 'billing.revenue.transactions';
  public static readonly METERS_DASHBOARD_STATS = 'billing.meters.dashboardStats';
  public static readonly CONTRACT_BILLING_SUMMARY = 'billing.contract.summary';

  // Admin Read-only
  public static readonly ADMIN_INVOICES_FIND = 'billing.admin.invoices.find';
  public static readonly ADMIN_INVOICES_STATS = 'billing.admin.invoices.stats';
  public static readonly ADMIN_PAID_INVOICES_BY_CONTRACT = 'billing.admin.paidInvoicesByContract';
  public static readonly CONTRACT_INVOICE_SETTLEMENT_STATUS = 'billing.contract.invoiceSettlementStatus';
  public static readonly CUSTOMER_INVOICE_SETTLEMENT_STATUS = 'billing.customer.invoiceSettlementStatus';
  public static readonly ADMIN_RECURRING_INVOICE_RUNS = 'billing.admin.recurringInvoices.runs';
  public static readonly ADMIN_VALIDATE_DISPUTE_REFUND = 'billing.admin.disputeRefund.validate';
}
