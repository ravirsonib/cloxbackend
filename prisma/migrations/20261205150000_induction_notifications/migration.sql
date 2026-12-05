-- Phase 3: Site induction notification types and idempotent dedupe timestamps on Trip
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'INDUCTION_ASSIGNED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'INDUCTION_REMINDER';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'INDUCTION_OVERDUE';

ALTER TABLE "Trip"
  ADD COLUMN IF NOT EXISTS "inductionAssignedNotifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "inductionReminderSentAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "inductionOverdueAlertedAt" TIMESTAMP(3);
