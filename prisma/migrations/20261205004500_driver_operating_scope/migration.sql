-- Carrier-defined operating scope for drivers (Local <=100 km, Linehaul 100 km+, Both)
DO $$
BEGIN
  CREATE TYPE "DriverOperatingScope" AS ENUM ('LOCAL', 'LINEHAUL', 'BOTH');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "Driver"
  ADD COLUMN IF NOT EXISTS "operatingScope" "DriverOperatingScope" NOT NULL DEFAULT 'BOTH';
