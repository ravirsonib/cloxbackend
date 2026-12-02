-- NHVR v2: Trip-scoped EWD document + Trip-linked EwdWorkRestRecord + restType
ALTER TABLE "Trip" ADD COLUMN IF NOT EXISTS "ewdStorageKey" TEXT;
ALTER TABLE "Trip" ADD COLUMN IF NOT EXISTS "requiresNhvrEwd" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "EwdWorkRestRecord" ADD COLUMN IF NOT EXISTS "tripId" TEXT;
ALTER TABLE "EwdWorkRestRecord" ADD COLUMN IF NOT EXISTS "restType" TEXT DEFAULT 'STATIONARY';
CREATE INDEX IF NOT EXISTS "EwdWorkRestRecord_tripId_idx" ON "EwdWorkRestRecord"("tripId");

