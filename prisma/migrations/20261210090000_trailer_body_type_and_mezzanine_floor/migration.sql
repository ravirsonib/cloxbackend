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

-- Seed default MEZZANINE (+10%) body loading on all existing RateFloorVersion rows (idempotent)
INSERT INTO "RateFloorBodyLoading" ("id", "versionId", "bodyCode", "loadingPct", "minHours")
SELECT
  gen_random_uuid()::text,
  v."id",
  'MEZZANINE',
  10,
  NULL
FROM "RateFloorVersion" v
WHERE NOT EXISTS (
  SELECT 1
  FROM "RateFloorBodyLoading" b
  WHERE b."versionId" = v."id" AND b."bodyCode" = 'MEZZANINE'
);
