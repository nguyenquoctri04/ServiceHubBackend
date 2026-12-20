-- Partial indexes & CHECK constraints (D-11) for notification-service

CREATE INDEX IF NOT EXISTS "idx_inbox_stream"
  ON "inbox_message" ("consumer_name", "aggregate_type", "aggregate_id", "stream_name", "stream_sequence")
  WHERE "stream_sequence" IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_inbox_stream_sequence_pair') THEN
    ALTER TABLE "inbox_message"
      ADD CONSTRAINT "ck_inbox_stream_sequence_pair"
      CHECK (("stream_name" IS NULL AND "stream_sequence" IS NULL) OR ("stream_name" IS NOT NULL AND "stream_sequence" IS NOT NULL AND "stream_sequence" > 0));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "idx_leased_work_ready"
  ON "leased_work_item" ("consumer_name", "next_retry_at")
  WHERE "status" IN ('RECEIVED', 'RETRY');

CREATE INDEX IF NOT EXISTS "idx_leased_work_stale_lease"
  ON "leased_work_item" ("consumer_name", "lease_until")
  WHERE "status" = 'PROCESSING';
