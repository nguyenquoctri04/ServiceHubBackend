-- CQRS Wave 4B Hot Partial Index for billing-service Projections (§7.2)

CREATE INDEX IF NOT EXISTS "idx_billing_contract_proj_hot"
  ON "billing_contract_projection" ("start_date", "id")
  WHERE "status" IN ('ACTIVE', 'EXPIRED')
    AND "is_execution_paused" = false
    AND "is_deleted" = false;
