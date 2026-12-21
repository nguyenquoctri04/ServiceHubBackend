-- Wave 5 Schema Constraints & Safety Indexes (billing-service)

ALTER TABLE "refund_reservation"
  DROP CONSTRAINT IF EXISTS ck_refund_reservation_amount_pos,
  ADD CONSTRAINT ck_refund_reservation_amount_pos CHECK ("amount" > 0);
