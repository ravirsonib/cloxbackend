-- Additive migration: Versioned RCTI agreements, zero-gap DocumentSequence, and immutable FinancialDocument table (Spec §4, §5)

CREATE TABLE IF NOT EXISTS "RctiAgreementTemplate" (
  "id" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "title" TEXT NOT NULL DEFAULT 'RECIPIENT CREATED TAX INVOICE (RCTI) AGREEMENT',
  "bodyText" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isMandatory" BOOLEAN NOT NULL DEFAULT true,
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdByAdminId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RctiAgreementTemplate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "RctiAgreementTemplate_version_key" ON "RctiAgreementTemplate"("version");
CREATE INDEX IF NOT EXISTS "RctiAgreementTemplate_isActive_version_idx" ON "RctiAgreementTemplate"("isActive", "version");

CREATE TABLE IF NOT EXISTS "RctiAgreementAcceptance" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "abn" TEXT NOT NULL,
  "legalName" TEXT NOT NULL,
  "agreementVersion" INTEGER NOT NULL,
  "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "acceptedTimezone" TEXT NOT NULL DEFAULT 'Australia/Melbourne',
  "acceptedByUserId" TEXT NOT NULL,
  "acceptedByEmail" TEXT NOT NULL,
  "ipAddress" TEXT,
  "pdfStorageKey" TEXT,
  "endedAt" TIMESTAMP(3),
  "endedReason" TEXT,
  CONSTRAINT "RctiAgreementAcceptance_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "RctiAgreementAcceptance_companyId_agreementVersion_idx" ON "RctiAgreementAcceptance"("companyId", "agreementVersion");
CREATE INDEX IF NOT EXISTS "RctiAgreementAcceptance_companyId_endedAt_idx" ON "RctiAgreementAcceptance"("companyId", "endedAt");

CREATE TABLE IF NOT EXISTS "DocumentSequence" (
  "docType" TEXT NOT NULL,
  "prefix" TEXT NOT NULL,
  "lastNumber" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DocumentSequence_pkey" PRIMARY KEY ("docType")
);

CREATE TABLE IF NOT EXISTS "FinancialDocument" (
  "id" TEXT NOT NULL,
  "docNumber" TEXT NOT NULL,
  "docType" TEXT NOT NULL,
  "jobId" TEXT NOT NULL,
  "tripId" TEXT,
  "companyId" TEXT NOT NULL,
  "recipientRole" TEXT NOT NULL,
  "originalDocumentId" TEXT,
  "agreementVersion" INTEGER,
  "agreementAcceptedAt" TIMESTAMP(3),
  "issueDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "jobCompletedAt" TIMESTAMP(3),
  "amountExGstCents" INTEGER NOT NULL,
  "gstCents" INTEGER NOT NULL,
  "amountIncGstCents" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'AUD',
  "metadataJson" JSONB,
  "pdfStorageKey" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FinancialDocument_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "FinancialDocument_docNumber_key" ON "FinancialDocument"("docNumber");
CREATE INDEX IF NOT EXISTS "FinancialDocument_jobId_docType_idx" ON "FinancialDocument"("jobId", "docType");
CREATE INDEX IF NOT EXISTS "FinancialDocument_companyId_recipientRole_issueDate_idx" ON "FinancialDocument"("companyId", "recipientRole", "issueDate");
CREATE INDEX IF NOT EXISTS "FinancialDocument_docType_issueDate_idx" ON "FinancialDocument"("docType", "issueDate");
