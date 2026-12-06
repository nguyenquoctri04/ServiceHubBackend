-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.
ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_LOCK_USER';
ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_UNLOCK_USER';
ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_VERIFY_PROVIDER_APPROVED';
ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_VERIFY_PROVIDER_REJECTED';
ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_REVIEW_LEGAL_DOC_APPROVED';
ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_REVIEW_LEGAL_DOC_REJECTED';
ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_VIOLATION_FINE';
ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_VIOLATION_RESTRICT';
ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_VIOLATION_DISMISS';
ALTER TYPE "AuditAction" ADD VALUE 'REMIND_INVOICE';
ALTER TYPE "AuditAction" ADD VALUE 'EKYC_VERIFIED';
