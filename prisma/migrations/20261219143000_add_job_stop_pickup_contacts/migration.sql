-- Add optional per-pickup-stop warehouse / supplier contact fields (PICKUP stops only)
ALTER TABLE "JobStop"
  ADD COLUMN IF NOT EXISTS "pickupContactName" TEXT,
  ADD COLUMN IF NOT EXISTS "pickupContactEmail" TEXT,
  ADD COLUMN IF NOT EXISTS "pickupContactPhone" TEXT;
