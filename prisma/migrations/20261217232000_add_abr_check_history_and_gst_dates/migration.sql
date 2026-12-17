-- Additive migration: ABR verification status & GST effective dates on Company + AbrCheckHistory audit table (Spec §7.6)

ALTER TABLE "Company"
  ADD COLUMN IF NOT EXISTS "abrStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "abrLastCheckedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "gstEffectiveFrom" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "gstEffectiveTo" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "abrEntityType" TEXT,
  ADD COLUMN IF NOT EXISTS "abrState" TEXT,
  ADD COLUMN IF NOT EXISTS "abrPostcode" TEXT,
  ADD COLUMN IF NOT EXISTS "carrierDocMode" TEXT;

CREATE TABLE IF NOT EXISTS "AbrCheckHistory" (
  "id" TEXT NOT NULL,
  "companyId" TEXT,
  "abn" TEXT NOT NULL,
  "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "trigger" TEXT NOT NULL,
  "resultStatus" TEXT NOT NULL,
  "abnActive" BOOLEAN,
  "legalName" TEXT,
  "entityType" TEXT,
  "state" TEXT,
  "postcode" TEXT,
  "gstRegistered" BOOLEAN,
  "gstEffectiveFrom" TIMESTAMP(3),
  "gstEffectiveTo" TIMESTAMP(3),
  "rawResponse" JSONB,
  "errorMessage" TEXT,

  CONSTRAINT "AbrCheckHistory_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AbrCheckHistory_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "AbrCheckHistory_companyId_checkedAt_idx"
  ON "AbrCheckHistory"("companyId", "checkedAt");

CREATE INDEX IF NOT EXISTS "AbrCheckHistory_abn_checkedAt_idx"
  ON "AbrCheckHistory"("abn", "checkedAt");
