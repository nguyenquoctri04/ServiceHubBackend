-- Migration: Contract Renewal Constraints
-- 1. Ensure at most one PENDING renewal request per contract.
-- 2. Ensure requested_end_date is strictly greater than current_end_date.

CREATE UNIQUE INDEX IF NOT EXISTS uq_contract_renewal_one_pending
  ON contract_renewal_request (contract_id)
  WHERE status = 'PENDING';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_renewal_end_date_valid'
  ) THEN
    ALTER TABLE contract_renewal_request
      ADD CONSTRAINT chk_renewal_end_date_valid
      CHECK (requested_end_date > current_end_date);
  END IF;
END $$;
