-- Retire legacy CONTAINER vehicle class (containers are hauled by Prime Mover + Skel/Container trailer)
UPDATE "VehicleClassConfig"
SET "isActive" = false,
    "name" = 'Container (legacy — use Prime Mover + Skel Trailer)',
    "updatedAt" = NOW()
WHERE "code" = 'CONTAINER';

-- Align SEMI display label with Prime Mover / Semi-Trailer (only if still using legacy default label)
UPDATE "VehicleClassConfig"
SET "name" = 'Prime Mover / Semi-Trailer (up to 24t)',
    "updatedAt" = NOW()
WHERE "code" = 'SEMI'
  AND "name" IN ('Semi-Trailer (up to 24t)', 'Semi-Trailer');
