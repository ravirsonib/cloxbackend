-- CLOX Readable Reference Codes (refCode) + PostgreSQL Sequences + Chronological Backfill
-- 100% additive & non-destructive: preserves UUID primary keys and all existing data.

-- 1. Create atomic PostgreSQL sequences
CREATE SEQUENCE IF NOT EXISTS seq_clox_sender START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_carrier START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_partner_org START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_driver START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_vehicle START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_receiver START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_job START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_trip START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_compliance START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_super_admin START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_state_master START 1;
CREATE SEQUENCE IF NOT EXISTS seq_clox_local_bde START 1;

-- 2. Add nullable refCode columns
ALTER TABLE "AdminUser" ADD COLUMN IF NOT EXISTS "refCode" TEXT;
ALTER TABLE "Company" ADD COLUMN IF NOT EXISTS "refCode" TEXT;
ALTER TABLE "SenderSavedAddress" ADD COLUMN IF NOT EXISTS "refCode" TEXT;
ALTER TABLE "Vehicle" ADD COLUMN IF NOT EXISTS "refCode" TEXT;
ALTER TABLE "Driver" ADD COLUMN IF NOT EXISTS "refCode" TEXT;
ALTER TABLE "ComplianceCase" ADD COLUMN IF NOT EXISTS "refCode" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "refCode" TEXT;
ALTER TABLE "Trip" ADD COLUMN IF NOT EXISTS "refCode" TEXT;

-- 3. Backfill existing records chronologically (ordered by createdAt ASC)
WITH ordered AS (
  SELECT id, type,
         CASE
           WHEN type = 'SENDER' THEN 'SND-' || LPAD(nextval('seq_clox_sender')::text, 5, '0')
           WHEN type = 'CARRIER' THEN 'CAR-' || LPAD(nextval('seq_clox_carrier')::text, 5, '0')
           ELSE 'ORG-' || LPAD(nextval('seq_clox_partner_org')::text, 5, '0')
         END AS code
  FROM "Company"
  WHERE "refCode" IS NULL
  ORDER BY "createdAt" ASC, id ASC
)
UPDATE "Company" c SET "refCode" = o.code FROM ordered o WHERE c.id = o.id;

WITH ordered AS (
  SELECT id, 'DRV-' || LPAD(nextval('seq_clox_driver')::text, 5, '0') AS code
  FROM "Driver"
  WHERE "refCode" IS NULL
  ORDER BY "createdAt" ASC, id ASC
)
UPDATE "Driver" d SET "refCode" = o.code FROM ordered o WHERE d.id = o.id;

WITH ordered AS (
  SELECT id, 'VEH-' || LPAD(nextval('seq_clox_vehicle')::text, 5, '0') AS code
  FROM "Vehicle"
  WHERE "refCode" IS NULL
  ORDER BY "createdAt" ASC, id ASC
)
UPDATE "Vehicle" v SET "refCode" = o.code FROM ordered o WHERE v.id = o.id;

WITH ordered AS (
  SELECT id, 'RCV-' || LPAD(nextval('seq_clox_receiver')::text, 5, '0') AS code
  FROM "SenderSavedAddress"
  WHERE "refCode" IS NULL
  ORDER BY "createdAt" ASC, id ASC
)
UPDATE "SenderSavedAddress" r SET "refCode" = o.code FROM ordered o WHERE r.id = o.id;

WITH ordered AS (
  SELECT id,
         'JOB-' || TO_CHAR("createdAt", 'YY') || '-' || LPAD(nextval('seq_clox_job')::text, 5, '0') AS code
  FROM "Job"
  WHERE "refCode" IS NULL
  ORDER BY "createdAt" ASC, id ASC
)
UPDATE "Job" j SET "refCode" = o.code FROM ordered o WHERE j.id = o.id;

WITH ordered AS (
  SELECT id,
         'TRP-' || TO_CHAR("createdAt", 'YY') || '-' || LPAD(nextval('seq_clox_trip')::text, 5, '0') AS code
  FROM "Trip"
  WHERE "refCode" IS NULL
  ORDER BY "createdAt" ASC, id ASC
)
UPDATE "Trip" t SET "refCode" = o.code FROM ordered o WHERE t.id = o.id;

WITH ordered AS (
  SELECT id,
         'CMP-' || TO_CHAR("createdAt", 'YY') || '-' || LPAD(nextval('seq_clox_compliance')::text, 5, '0') AS code
  FROM "ComplianceCase"
  WHERE "refCode" IS NULL
  ORDER BY "createdAt" ASC, id ASC
)
UPDATE "ComplianceCase" cc SET "refCode" = o.code FROM ordered o WHERE cc.id = o.id;

WITH admin_regions AS (
  SELECT DISTINCT ON (s."adminUserId")
    s."adminUserId" AS admin_id,
    UPPER(r.code) AS state_code
  FROM "AdminScope" s
  JOIN "Region" r ON r.id = s."regionId"
  ORDER BY s."adminUserId", s."createdAt" ASC
),
ordered AS (
  SELECT a.id,
         CASE
           WHEN a.role = 'STATE_MASTER' THEN 'STM-' || COALESCE(ar.state_code, 'AU') || '-' || LPAD(nextval('seq_clox_state_master')::text, 2, '0')
           WHEN a.role = 'LOCAL_BDE' THEN 'BDE-' || COALESCE(ar.state_code, 'AU') || '-' || LPAD(nextval('seq_clox_local_bde')::text, 2, '0')
           ELSE 'ADM-' || LPAD(nextval('seq_clox_super_admin')::text, 4, '0')
         END AS code
  FROM "AdminUser" a
  LEFT JOIN admin_regions ar ON ar.admin_id = a.id
  WHERE a."refCode" IS NULL
  ORDER BY a."createdAt" ASC, a.id ASC
)
UPDATE "AdminUser" a SET "refCode" = o.code FROM ordered o WHERE a.id = o.id;

-- 4. Unique indexes (matching Prisma @unique)
CREATE UNIQUE INDEX IF NOT EXISTS "AdminUser_refCode_key" ON "AdminUser"("refCode");
CREATE UNIQUE INDEX IF NOT EXISTS "Company_refCode_key" ON "Company"("refCode");
CREATE UNIQUE INDEX IF NOT EXISTS "SenderSavedAddress_refCode_key" ON "SenderSavedAddress"("refCode");
CREATE UNIQUE INDEX IF NOT EXISTS "Vehicle_refCode_key" ON "Vehicle"("refCode");
CREATE UNIQUE INDEX IF NOT EXISTS "Driver_refCode_key" ON "Driver"("refCode");
CREATE UNIQUE INDEX IF NOT EXISTS "ComplianceCase_refCode_key" ON "ComplianceCase"("refCode");
CREATE UNIQUE INDEX IF NOT EXISTS "Job_refCode_key" ON "Job"("refCode");
CREATE UNIQUE INDEX IF NOT EXISTS "Trip_refCode_key" ON "Trip"("refCode");
