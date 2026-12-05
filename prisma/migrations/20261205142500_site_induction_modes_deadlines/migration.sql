-- Phase 1: Site induction mode (REQUIRED_AFTER_AWARD vs SHORTLIST_FIRST) and deadline tracking
DO $$
BEGIN
  CREATE TYPE "SiteInductionMode" AS ENUM ('REQUIRED_AFTER_AWARD', 'SHORTLIST_FIRST');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "Job"
  ADD COLUMN IF NOT EXISTS "siteInductionMode" "SiteInductionMode" NOT NULL DEFAULT 'REQUIRED_AFTER_AWARD',
  ADD COLUMN IF NOT EXISTS "siteInductionDeadlineHours" INTEGER NOT NULL DEFAULT 24;

ALTER TABLE "Trip"
  ADD COLUMN IF NOT EXISTS "driverInductionPreviouslyCompleted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "inductionDeadlineAt" TIMESTAMP(3);
