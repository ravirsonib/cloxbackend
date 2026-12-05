-- Client sign-off #4 (Shortlist-first link gating) & #6 (Per-stop induction links and statuses)
ALTER TABLE "Proposal"
  ADD COLUMN IF NOT EXISTS "shortlistedAt" TIMESTAMP(3);

ALTER TABLE "JobStop"
  ADD COLUMN IF NOT EXISTS "siteInductionUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "siteInductionNotes" TEXT;

ALTER TABLE "TripStopProgress"
  ADD COLUMN IF NOT EXISTS "driverInductionConfirmedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "driverInductionReference" TEXT,
  ADD COLUMN IF NOT EXISTS "driverInductionPreviouslyCompleted" BOOLEAN NOT NULL DEFAULT false;
