-- CQRS Wave 4B Partial Indexes for contract-service Projections (§7.2)

CREATE INDEX IF NOT EXISTS "idx_contract_provider_proj_active"
  ON "contract_provider_projection" ("status", "id")
  WHERE "is_deleted" = false;
