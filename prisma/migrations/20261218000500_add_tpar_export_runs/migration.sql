-- Additive migration: TparExportRun for TPAR/SERR ATO export lodgment locking and amendment versioning (Spec §9.3, §9.5)

CREATE TABLE IF NOT EXISTS "TparExportRun" (
  "id" TEXT NOT NULL,
  "reportType" TEXT NOT NULL DEFAULT 'TPAR',
  "periodKey" TEXT NOT NULL,
  "periodStart" TIMESTAMP(3) NOT NULL,
  "periodEnd" TIMESTAMP(3) NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "carrierCount" INTEGER NOT NULL DEFAULT 0,
  "totalGrossIncGstCents" INTEGER NOT NULL DEFAULT 0,
  "totalGstCents" INTEGER NOT NULL DEFAULT 0,
  "ledgerCarrierPaymentsCents" INTEGER NOT NULL DEFAULT 0,
  "reconciled" BOOLEAN NOT NULL DEFAULT false,
  "warningsJson" JSONB,
  "lodgedAt" TIMESTAMP(3),
  "lodgmentReceiptId" TEXT,
  "lodgedByAdminId" TEXT,
  "createdByAdminId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TparExportRun_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "TparExportRun_reportType_periodKey_version_key"
  ON "TparExportRun"("reportType", "periodKey", "version");

CREATE INDEX IF NOT EXISTS "TparExportRun_reportType_periodKey_status_idx"
  ON "TparExportRun"("reportType", "periodKey", "status");
