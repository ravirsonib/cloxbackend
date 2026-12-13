-- Add boolean flag so senders can declare site induction requirement at job creation
-- and provide the third-party induction URL at/after bid acceptance.
ALTER TABLE "Job"
  ADD COLUMN IF NOT EXISTS "requiresSiteInduction" BOOLEAN NOT NULL DEFAULT false;

-- Backfill existing jobs that already carry a job-level or stop-level induction URL.
UPDATE "Job"
SET "requiresSiteInduction" = true
WHERE "siteInductionUrl" IS NOT NULL
   OR EXISTS (
     SELECT 1 FROM "JobStop" s
     WHERE s."jobId" = "Job"."id" AND s."siteInductionUrl" IS NOT NULL
   );
