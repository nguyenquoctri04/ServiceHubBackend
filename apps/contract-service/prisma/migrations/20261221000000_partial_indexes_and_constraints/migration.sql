-- Partial unique indexes & CHECK constraints (D-02, D-11, D-13) for contract-service

CREATE UNIQUE INDEX IF NOT EXISTS "uq_outbox_command_idempotency_key"
  ON "outbox_message" ("idempotency_key")
  WHERE "message_kind" = 'COMMAND' AND "idempotency_key" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "uq_outbox_event_idempotency_key"
  ON "outbox_message" ("message_type", "idempotency_key")
  WHERE "message_kind" = 'EVENT' AND "idempotency_key" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "uq_outbox_stream_sequence"
  ON "outbox_message" ("aggregate_type", "aggregate_id", "stream_name", "stream_sequence")
  WHERE "stream_sequence" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_outbox_ready_claim"
  ON "outbox_message" ("next_attempt_at", "occurred_at")
  WHERE "status" IN ('PENDING', 'RETRY_WAIT');

CREATE INDEX IF NOT EXISTS "idx_outbox_stale_lease"
  ON "outbox_message" ("lease_until")
  WHERE "status" = 'PUBLISHING';

CREATE INDEX IF NOT EXISTS "idx_outbox_command_expiry"
  ON "outbox_message" ("expires_at")
  WHERE "message_kind" = 'COMMAND' AND "status" IN ('PENDING', 'RETRY_WAIT') AND "expires_at" IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_outbox_stream_sequence_pair') THEN
    ALTER TABLE "outbox_message"
      ADD CONSTRAINT "ck_outbox_stream_sequence_pair"
      CHECK (("stream_name" IS NULL AND "stream_sequence" IS NULL) OR ("stream_name" IS NOT NULL AND "stream_sequence" IS NOT NULL AND "stream_sequence" > 0));
  END IF;
END $$;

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
