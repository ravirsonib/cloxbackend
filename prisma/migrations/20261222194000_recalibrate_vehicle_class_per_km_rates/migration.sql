-- Recalibrate inverted Rigid / Specialised per-km defaults and legacy SEMI/BDOUBLE seeds
-- so general freight per-km market rates progress monotonically by capacity (AU linehaul).
-- Only updates rows still at previously seeded default values so custom Ops edits are preserved.

UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 360,
  "perKmMinBaseCents" = 9000,
  "perKmGuidanceMinCents" = 300,
  "perKmGuidanceMaxCents" = 420
WHERE "code" = 'RIGID_1_2T' AND "perKmRateCents" IN (415);

UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 380,
  "perKmMinBaseCents" = 9500,
  "perKmGuidanceMinCents" = 320,
  "perKmGuidanceMaxCents" = 440
WHERE "code" = 'RIGID_3T' AND "perKmRateCents" IN (475);

UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 385,
  "perKmMinBaseCents" = 9625,
  "perKmGuidanceMinCents" = 320,
  "perKmGuidanceMaxCents" = 450
WHERE "code" = 'RIGID_3_4T' AND "perKmRateCents" IN (475, 500);

UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 400,
  "perKmMinBaseCents" = 10000,
  "perKmGuidanceMinCents" = 340,
  "perKmGuidanceMaxCents" = 460
WHERE "code" = 'RIGID_4_6T' AND "perKmRateCents" IN (550);

UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 420,
  "perKmMinBaseCents" = 10500,
  "perKmGuidanceMinCents" = 360,
  "perKmGuidanceMaxCents" = 480
WHERE "code" = 'RIGID_8_10T' AND "perKmRateCents" IN (675);

UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 440,
  "perKmMinBaseCents" = 11000,
  "perKmGuidanceMinCents" = 380,
  "perKmGuidanceMaxCents" = 500
WHERE "code" = 'RIGID_12_14' AND "perKmRateCents" IN (775);

UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 440,
  "perKmMinBaseCents" = 11000,
  "perKmGuidanceMinCents" = 380,
  "perKmGuidanceMaxCents" = 500
WHERE "code" = 'FLATBED' AND "perKmRateCents" IN (750);

UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 525,
  "perKmMinBaseCents" = 13125,
  "perKmGuidanceMinCents" = 450,
  "perKmGuidanceMaxCents" = 600
WHERE "code" = 'REEFER' AND "perKmRateCents" IN (850);

UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 620,
  "perKmMinBaseCents" = 15500,
  "perKmGuidanceMinCents" = 520,
  "perKmGuidanceMaxCents" = 720
WHERE "code" = 'CRANE' AND "perKmRateCents" IN (975);

-- Align legacy 20261114193000 SEMI ($7.75/km) and BDOUBLE ($9.00/km) seeds with AU linehaul defaults.
UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 450,
  "perKmMinBaseCents" = 11250,
  "perKmGuidanceMinCents" = 400,
  "perKmGuidanceMaxCents" = 500
WHERE "code" = 'SEMI' AND "perKmRateCents" IN (775);

UPDATE "VehicleClassConfig" SET
  "perKmRateCents" = 600,
  "perKmMinBaseCents" = 15000,
  "perKmGuidanceMinCents" = 550,
  "perKmGuidanceMaxCents" = 650
WHERE "code" = 'BDOUBLE' AND "perKmRateCents" IN (900);
