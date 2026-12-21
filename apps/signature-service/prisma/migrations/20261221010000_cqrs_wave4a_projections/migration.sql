-- CQRS Wave 4A Partial Unique Indexes for signature-service (§5.2 & §7.2)

CREATE UNIQUE INDEX IF NOT EXISTS "uq_contract_signature_file_rev_role_signer"
  ON "contract_signatures" ("contract_file_id", "document_revision", "signer_role", "signer_identity_id")
  WHERE "signer_role" IS NOT NULL AND "signer_identity_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_signature_contract_file_proj_active"
  ON "signature_contract_file_projection" ("contract_id")
  WHERE "is_deleted" = false;
