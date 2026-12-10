-- CreateEnum
CREATE TYPE "TrailerBodyType" AS ENUM ('TAUTLINER', 'PANTECH', 'DROP_DECK', 'FLATBED', 'REEFER', 'CONTAINER');

-- AlterTable
ALTER TABLE "Vehicle"
  ADD COLUMN "trailerBodyType" "TrailerBodyType",
  ADD COLUMN "hasMezzanineFloor" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Job"
  ADD COLUMN "requiredTrailerBodyType" "TrailerBodyType",
  ADD COLUMN "requiresMezzanineFloor" BOOLEAN NOT NULL DEFAULT false;

-- Seed default MEZZANINE (+10%) body loading on DRAFT RateFloorVersion rows only
-- (PUBLISHED/ARCHIVED versions are strictly immutable via DB trigger; runtime falls back to DEFAULT_BODY_LOADINGS 10% until a new draft is published).
INSERT INTO "RateFloorBodyLoading" ("id", "versionId", "bodyCode", "loadingPct", "minHours", "createdAt", "updatedAt")
SELECT
  gen_random_uuid()::text,
  v."id",
  'MEZZANINE',
  10,
  NULL,
  NOW(),
  NOW()
FROM "RateFloorVersion" v
WHERE v."status" = 'DRAFT'
  AND NOT EXISTS (
    SELECT 1
    FROM "RateFloorBodyLoading" b
    WHERE b."versionId" = v."id" AND b."bodyCode" = 'MEZZANINE'
  );
