-- Additive per-vehicle-class waiting & detention policy overrides.
-- Null values automatically fall back to the global geofence.v1 Platform Settings defaults.
ALTER TABLE "VehicleClassConfig"
  ADD COLUMN IF NOT EXISTS "freeWaitPickupMinutes" INTEGER,
  ADD COLUMN IF NOT EXISTS "freeWaitDropMinutes" INTEGER,
  ADD COLUMN IF NOT EXISTS "waitingCentsPerMinuteIncGst" INTEGER;
