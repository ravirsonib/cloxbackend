-- Persist immutable snapshot of how a job's sender estimate was calculated
-- (vehicle class rate, min base floor, hourly/body modifiers, GST, and hard rate floor clamp).
ALTER TABLE "Job"
  ADD COLUMN IF NOT EXISTS "estimateBreakdown" JSONB;
