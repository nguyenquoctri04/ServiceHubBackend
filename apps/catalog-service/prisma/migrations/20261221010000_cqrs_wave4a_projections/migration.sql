-- CQRS Wave 4A Partial Indexes for catalog-service Projections (§7.2)

CREATE INDEX IF NOT EXISTS "idx_catalog_provider_proj_active"
  ON "catalog_provider_projection" ("status", "id")
  WHERE "is_deleted" = false;

CREATE INDEX IF NOT EXISTS "idx_catalog_restriction_proj_active"
  ON "catalog_restriction_projection" ("scope_type", "customer_id", "provider_id", "service_id")
  WHERE "is_deleted" = false;
