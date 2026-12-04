-- Minimal third-party site induction support on Job, Proposal, and Trip
ALTER TABLE "Job"
  ADD COLUMN IF NOT EXISTS "siteInductionUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "siteInductionNotes" TEXT;

ALTER TABLE "Proposal"
  ADD COLUMN IF NOT EXISTS "driverInducted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "inductionReference" TEXT;

ALTER TABLE "Trip"
  ADD COLUMN IF NOT EXISTS "driverInductionConfirmedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "driverInductionReference" TEXT;
