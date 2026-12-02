-- NHVR v1.0 Malfunction workflow, Fatigue Scheme / Two-Up co-driver metadata, and tamper-evident SHA-256 record chain
ALTER TABLE "EwdWorkRestRecord"
  ADD COLUMN IF NOT EXISTS "prevHash" TEXT,
  ADD COLUMN IF NOT EXISTS "recordHash" TEXT;

ALTER TABLE "EwdDailySheet"
  ADD COLUMN IF NOT EXISTS "fatigueScheme" TEXT DEFAULT 'STANDARD_SOLO',
  ADD COLUMN IF NOT EXISTS "coDriverName" TEXT,
  ADD COLUMN IF NOT EXISTS "coDriverLicence" TEXT;

CREATE TABLE IF NOT EXISTS "EwdMalfunction" (
  "id" TEXT NOT NULL,
  "driverId" TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "endedAt" TIMESTAMP(3),
  "reason" TEXT NOT NULL,
  "wwdRef" TEXT,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EwdMalfunction_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EwdMalfunction_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "EwdMalfunction_driverId_status_idx" ON "EwdMalfunction"("driverId", "status");

