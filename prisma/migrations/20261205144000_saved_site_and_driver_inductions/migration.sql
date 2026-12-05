-- Phase 2: Saved per-site inductions (Sender) and completed driver inductions with expiry (Driver/Carrier)
CREATE TABLE IF NOT EXISTS "SenderSiteInduction" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "siteKey" TEXT NOT NULL,
  "siteLabel" TEXT NOT NULL,
  "inductionUrl" TEXT NOT NULL,
  "inductionNotes" TEXT,
  "defaultMode" "SiteInductionMode" NOT NULL DEFAULT 'REQUIRED_AFTER_AWARD',
  "defaultDeadlineHours" INTEGER NOT NULL DEFAULT 24,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SenderSiteInduction_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SenderSiteInduction_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "SenderSiteInduction_companyId_siteKey_key"
  ON "SenderSiteInduction"("companyId", "siteKey");
CREATE INDEX IF NOT EXISTS "SenderSiteInduction_companyId_updatedAt_idx"
  ON "SenderSiteInduction"("companyId", "updatedAt");

CREATE TABLE IF NOT EXISTS "DriverSiteInduction" (
  "id" TEXT NOT NULL,
  "driverId" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "inductionUrlNormalized" TEXT NOT NULL,
  "inductionUrl" TEXT NOT NULL,
  "siteLabel" TEXT,
  "reference" TEXT,
  "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DriverSiteInduction_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DriverSiteInduction_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "DriverSiteInduction_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "DriverSiteInduction_driverId_inductionUrlNormalized_key"
  ON "DriverSiteInduction"("driverId", "inductionUrlNormalized");
CREATE INDEX IF NOT EXISTS "DriverSiteInduction_companyId_driverId_idx"
  ON "DriverSiteInduction"("companyId", "driverId");
