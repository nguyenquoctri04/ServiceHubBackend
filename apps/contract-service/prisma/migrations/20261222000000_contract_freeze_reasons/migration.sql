CREATE TYPE "ContractFreezeReasonType" AS ENUM ('DISPUTE', 'LEGAL_HOLD', 'ADMIN', 'COMPLIANCE');
CREATE TYPE "ContractFreezeReasonStatus" AS ENUM ('ACTIVE', 'RELEASED');

CREATE TABLE "contract_freeze_reason" (
  "id" UUID NOT NULL,
  "contract_id" UUID NOT NULL,
  "reason_type" "ContractFreezeReasonType" NOT NULL,
  "reason_id" TEXT NOT NULL,
  "status" "ContractFreezeReasonStatus" NOT NULL DEFAULT 'ACTIVE',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "released_at" TIMESTAMP(3),
  CONSTRAINT "contract_freeze_reason_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "contract_freeze_reason_contract_id_fkey" FOREIGN KEY ("contract_id") REFERENCES "contract"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "contract_freeze_reason_contract_id_reason_type_reason_id_key"
  ON "contract_freeze_reason"("contract_id", "reason_type", "reason_id");
CREATE INDEX "contract_freeze_reason_contract_id_status_idx"
  ON "contract_freeze_reason"("contract_id", "status");

-- Preserve existing paused state as an admin-owned freeze until an operator reviews it.
INSERT INTO "contract_freeze_reason" ("id", "contract_id", "reason_type", "reason_id", "status", "created_at")
SELECT gen_random_uuid(), "id", 'ADMIN', 'legacy-backfill', 'ACTIVE', CURRENT_TIMESTAMP
FROM "contract"
WHERE "is_execution_paused" = TRUE
ON CONFLICT ("contract_id", "reason_type", "reason_id") DO NOTHING;
