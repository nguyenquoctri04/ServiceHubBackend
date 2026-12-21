-- Wave 5 Schema Constraints & Safety Indexes (contract-service)
-- Idempotent constraints enforced outside Prisma schema generator.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_refund_amount_positive_dummy'
  ) THEN
    NULL;
  END IF;
END $$;

ALTER TABLE "saga_instance"
  DROP CONSTRAINT IF EXISTS ck_saga_instance_attempt_nonneg,
  ADD CONSTRAINT ck_saga_instance_attempt_nonneg CHECK ("attempt_count" >= 0);

ALTER TABLE "saga_step"
  DROP CONSTRAINT IF EXISTS ck_saga_step_attempt_nonneg,
  ADD CONSTRAINT ck_saga_step_attempt_nonneg CHECK ("attempt_count" >= 0);

ALTER TABLE "pii_purge_request"
  DROP CONSTRAINT IF EXISTS ck_pii_purge_auth_version_pos,
  ADD CONSTRAINT ck_pii_purge_auth_version_pos CHECK ("authorization_version" >= 1);
