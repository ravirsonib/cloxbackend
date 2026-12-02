-- Optional supporting document (e.g. Medical Certificate / Statutory Declaration) on driver leave requests
ALTER TABLE "DriverScheduleEntry" ADD COLUMN IF NOT EXISTS "supportingDocumentId" TEXT;
