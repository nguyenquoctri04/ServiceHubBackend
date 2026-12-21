/**
 * CQRS Projection & Sync Event Patterns (Wave 4A+):
 * Kept distinct from the 66 legacy Domain Event constants in `event.patterns.ts`
 * so C1 baseline contract counts remain exact while keeping HmacGuard fail-closed.
 */
export class CatalogSyncEventPatterns {
  public static readonly PROPERTY_SYNCED = 'catalog.property.synced.v1';
  public static readonly BLOCK_SYNCED = 'catalog.block.synced.v1';
  public static readonly FLOOR_SYNCED = 'catalog.floor.synced.v1';
  public static readonly ROOM_TYPE_SYNCED = 'catalog.room_type.synced.v1';
  public static readonly ROOM_SYNCED = 'catalog.room.synced.v1';
  public static readonly SERVICE_SYNCED = 'catalog.service.synced.v1';
  public static readonly SERVICE_PRICE_SYNCED = 'catalog.service_price.synced.v1';
  public static readonly BILLING_RULE_SYNCED = 'catalog.billing_rule.synced.v1';
}

export class SignatureSyncEventPatterns {
  public static readonly PARTY_SIGNED = 'signature.party_signed.v1';
  public static readonly KEY_CHANGED = 'signature.key_changed.v1';
}

export class IdentitySyncEventPatterns {
  public static readonly PROVIDER_SYNCED = 'identity.provider.synced.v1';
  public static readonly USER_DISPLAY_SYNCED = 'identity.user_display.synced.v1';
  public static readonly KEY_SYNCED = 'identity.key.synced.v1';
  public static readonly PII_ERASED = 'identity.pii_erased.v1';
}

export class ContractSyncEventPatterns {
  public static readonly RESTRICTION_SYNCED = 'contract.restriction.synced.v1';
  public static readonly FILE_SYNCED = 'contract.file_synced.v1';
  public static readonly CONTRACT_SYNCED = 'contract.snapshot.synced.v1';
  public static readonly PERIOD_SYNCED = 'contract.period.synced.v1';
}

export class BillingSyncEventPatterns {
  public static readonly INVOICE_SUMMARY_SYNCED = 'billing.invoice_summary.synced.v1';
}

const CATALOG_CANONICAL_SOURCES = ['urn:servicehub:catalog-service'];
const SIGNATURE_CANONICAL_SOURCES = ['urn:servicehub:signature-service'];
const IDENTITY_CANONICAL_SOURCES = ['urn:servicehub:identity-service'];
const CONTRACT_CANONICAL_SOURCES = ['urn:servicehub:contract-service'];
const BILLING_CANONICAL_SOURCES = ['urn:servicehub:billing-service'];

export const CQRS_ALLOWED_EVENT_SOURCES: Record<string, string[]> = {
  [CatalogSyncEventPatterns.PROPERTY_SYNCED]: CATALOG_CANONICAL_SOURCES,
  [CatalogSyncEventPatterns.BLOCK_SYNCED]: CATALOG_CANONICAL_SOURCES,
  [CatalogSyncEventPatterns.FLOOR_SYNCED]: CATALOG_CANONICAL_SOURCES,
  [CatalogSyncEventPatterns.ROOM_TYPE_SYNCED]: CATALOG_CANONICAL_SOURCES,
  [CatalogSyncEventPatterns.ROOM_SYNCED]: CATALOG_CANONICAL_SOURCES,
  [CatalogSyncEventPatterns.SERVICE_SYNCED]: CATALOG_CANONICAL_SOURCES,
  [CatalogSyncEventPatterns.SERVICE_PRICE_SYNCED]: CATALOG_CANONICAL_SOURCES,
  [CatalogSyncEventPatterns.BILLING_RULE_SYNCED]: CATALOG_CANONICAL_SOURCES,

  [SignatureSyncEventPatterns.PARTY_SIGNED]: SIGNATURE_CANONICAL_SOURCES,
  [SignatureSyncEventPatterns.KEY_CHANGED]: SIGNATURE_CANONICAL_SOURCES,

  [IdentitySyncEventPatterns.PROVIDER_SYNCED]: IDENTITY_CANONICAL_SOURCES,
  [IdentitySyncEventPatterns.USER_DISPLAY_SYNCED]: IDENTITY_CANONICAL_SOURCES,
  [IdentitySyncEventPatterns.KEY_SYNCED]: IDENTITY_CANONICAL_SOURCES,
  [IdentitySyncEventPatterns.PII_ERASED]: IDENTITY_CANONICAL_SOURCES,

  [ContractSyncEventPatterns.RESTRICTION_SYNCED]: CONTRACT_CANONICAL_SOURCES,
  [ContractSyncEventPatterns.FILE_SYNCED]: CONTRACT_CANONICAL_SOURCES,
  [ContractSyncEventPatterns.CONTRACT_SYNCED]: CONTRACT_CANONICAL_SOURCES,
  [ContractSyncEventPatterns.PERIOD_SYNCED]: CONTRACT_CANONICAL_SOURCES,

  [BillingSyncEventPatterns.INVOICE_SUMMARY_SYNCED]: BILLING_CANONICAL_SOURCES,
};
