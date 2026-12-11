-- Additive, non-destructive columns for Sender alternate contact and Job PO / Consignment reference
ALTER TABLE "Company" ADD COLUMN IF NOT EXISTS "alternateEmail" TEXT;
ALTER TABLE "Company" ADD COLUMN IF NOT EXISTS "alternatePhone" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "poReference" TEXT;
