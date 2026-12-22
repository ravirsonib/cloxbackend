-- Add rescue carrier bonus settings (from CLOX share) and immutable Proposal split/fee snapshots.

ALTER TABLE "PlatformSettings"
  ADD COLUMN IF NOT EXISTS "rescueCarrierBonusPercent" INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS "rescueMinPlatformPercent" INTEGER NOT NULL DEFAULT 5;

ALTER TABLE "Job"
  ADD COLUMN IF NOT EXISTS "rescueCarrierBonusPercent" INTEGER;

ALTER TABLE "Proposal"
  ADD COLUMN IF NOT EXISTS "carrierNetIncGstCents" INTEGER,
  ADD COLUMN IF NOT EXISTS "lockedCarrierPercent" INTEGER,
  ADD COLUMN IF NOT EXISTS "lockedRescueBonusPercent" INTEGER,
  ADD COLUMN IF NOT EXISTS "lockedFeePercent" INTEGER,
  ADD COLUMN IF NOT EXISTS "lockedFeeMode" "SenderPlatformFeeMode",
  ADD COLUMN IF NOT EXISTS "lockedPolicyVersionId" TEXT,
  ADD COLUMN IF NOT EXISTS "lockedCarrierUpliftId" TEXT;
