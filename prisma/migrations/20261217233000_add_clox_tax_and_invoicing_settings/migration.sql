-- Additive migration: Configurable Clox invoicing, ABN, GST & reporting settings on PlatformSettings (Spec §1, §11)

ALTER TABLE "PlatformSettings"
  ADD COLUMN IF NOT EXISTS "cloxLegalName" TEXT NOT NULL DEFAULT 'Achieve Global Enterprises Pty Ltd, trading as Clox',
  ADD COLUMN IF NOT EXISTS "cloxAbn" TEXT NOT NULL DEFAULT '48 626 269 387',
  ADD COLUMN IF NOT EXISTS "cloxGstRegistered" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "cloxAddress" TEXT,
  ADD COLUMN IF NOT EXISTS "cloxInvoiceEmail" TEXT,
  ADD COLUMN IF NOT EXISTS "cloxPaymentTermsUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "cloxGoverningState" TEXT NOT NULL DEFAULT 'Victoria',
  ADD COLUMN IF NOT EXISTS "surchargesIncludedInSplit" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "serrExportEnabled" BOOLEAN NOT NULL DEFAULT false;
