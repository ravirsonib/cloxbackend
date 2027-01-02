-- Additive, backward-compatible migration for versioned ToS / Privacy clickwrap audit trail (QA-UX-06)
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "tosAcceptedVersion" TEXT,
  ADD COLUMN IF NOT EXISTS "tosAcceptedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "privacyAcceptedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "tosAcceptedIpHash" TEXT;

ALTER TABLE "Company"
  ADD COLUMN IF NOT EXISTS "tosAcceptedVersion" TEXT,
  ADD COLUMN IF NOT EXISTS "tosAcceptedAt" TIMESTAMP(3);
