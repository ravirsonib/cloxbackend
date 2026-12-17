import { ConflictException, ForbiddenException } from '@nestjs/common';
import { PaymentEventStatus, PaymentEventType } from '@prisma/client';
import {
  AtoReportingService,
  getAuFinancialYearRange,
  getSerrHalfYearRange,
} from './ato-reporting.service';

describe('AtoReportingService (Spec §4.5, §8, §9 & Acceptance Tests #11, #12)', () => {
  const makeService = (overrides?: {
    serrExportEnabled?: boolean;
    docs?: unknown[];
    paymentEvents?: unknown[];
    carrierDocs?: unknown[];
    existingRun?: unknown;
  }) => {
    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      platformSettings: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'default',
          cloxLegalName: 'Achieve Global Enterprises Pty Ltd, trading as Clox',
          cloxAbn: '48 626 269 387',
          gstPercent: 10,
          serrExportEnabled: overrides?.serrExportEnabled ?? false,
        }),
      },
      company: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'carrier-1',
          legalName: 'Acme Freight Pty Ltd',
          abn: '51824753556',
          gstRegistered: true,
        }),
      },
      financialDocument: {
        findMany: jest.fn().mockResolvedValue(
          overrides?.docs ?? overrides?.carrierDocs ?? [],
        ),
      },
      paymentEvent: {
        findMany: jest.fn().mockResolvedValue(overrides?.paymentEvents ?? []),
      },
      tparExportRun: {
        findFirst: jest.fn().mockResolvedValue(overrides?.existingRun ?? null),
        findUnique: jest.fn().mockResolvedValue(overrides?.existingRun ?? null),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: 'run-new',
          ...data,
        })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: 'run-1',
          version: 1,
          ...data,
        })),
      },
    };
    const audit = {
      recordPlatform: jest.fn().mockResolvedValue(undefined),
    };
    const service = new AtoReportingService(prisma as never, audit as never);
    return { service, prisma, audit };
  };

  it('computes AU Financial Year (1 July – 30 June) and SERR half-year ranges accurately', () => {
    const fy = getAuFinancialYearRange(2026);
    expect(fy.periodKey).toBe('FY2026-27');
    expect(fy.start.toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(fy.end.toISOString()).toBe('2027-06-30T23:59:59.999Z');

    const h1 = getSerrHalfYearRange(2027, 'H1');
    expect(h1.periodKey).toBe('SERR-2027-H1');
    expect(h1.start.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(h1.end.toISOString()).toBe('2027-06-30T23:59:59.999Z');

    const h2 = getSerrHalfYearRange(2026, 'H2');
    expect(h2.periodKey).toBe('SERR-2026-H2');
    expect(h2.start.toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(h2.end.toISOString()).toBe('2026-12-31T23:59:59.999Z');
  });

  it('Spec §8: BAS export sums sales, GST collected, carrier purchases, RCTI GST credits, and net GST payable (including adjustments)', async () => {
    const { service } = makeService({
      docs: [
        {
          docType: 'SENDER_TAX_INVOICE',
          amountExGstCents: 100_000,
          gstCents: 10_000,
          amountIncGstCents: 110_000,
        },
        {
          docType: 'CARRIER_RCTI',
          amountExGstCents: 70_000,
          gstCents: 7_000,
          amountIncGstCents: 77_000,
        },
        {
          docType: 'SENDER_TAX_INVOICE',
          amountExGstCents: 100_000,
          gstCents: 10_000,
          amountIncGstCents: 110_000,
        },
        {
          docType: 'CARRIER_PAYMENT_STATEMENT', // unregistered carrier → $0 GST credit
          amountExGstCents: 70_000,
          gstCents: 0,
          amountIncGstCents: 70_000,
        },
      ],
    });

    const fy = getAuFinancialYearRange(2026);
    const bas = await service.getBasReport(fy);
    expect(bas.totalSalesExGstCents).toBe(200_000);
    expect(bas.gstCollectedCents).toBe(20_000);
    expect(bas.carrierPurchasesExGstCents).toBe(140_000);
    expect(bas.gstCreditsOnRctiCents).toBe(7_000);
    expect(bas.netGstPayableToAtoCents).toBe(13_000); // $30 + $100
    expect(bas.csv.toLowerCase()).not.toContain('escrow');
  });

  it('Spec §4.5 (Template E): Carrier FY statement produces Xero/MYOB CSV + PDF labelled "Payout statement for your records"', async () => {
    const { service } = makeService({
      docs: [
        {
          docNumber: 'CLX-RCTI-000001',
          docType: 'CARRIER_RCTI',
          jobId: 'job-1',
          issueDate: new Date('2026-12-10T00:00:00.000Z'),
          amountExGstCents: 70_000,
          gstCents: 7_000,
          amountIncGstCents: 77_000,
        },
      ],
    });

    const fy = getAuFinancialYearRange(2026);
    const stmt = await service.getCarrierPayoutStatement({
      companyId: 'carrier-1',
      ...fy,
      includePdf: true,
    });

    expect(stmt.label).toBe('Payout statement for your records');
    expect(stmt.totals).toEqual({
      exGstCents: 70_000,
      gstCents: 7_000,
      incGstCents: 77_000,
      count: 1,
    });
    expect(stmt.csv).toContain('CLX-RCTI-000001');
    expect(stmt.csv).toContain('770.00');
    expect(stmt.csv.toLowerCase()).not.toContain('escrow');
    expect(stmt.pdfBuffer!.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  });

  it('Acceptance Test #11 & #12: TPAR export totals equal ledger carrier payments (GST + non-GST + reversals netted) with zero escrow wording', async () => {
    const { service } = makeService({
      paymentEvents: [
        {
          jobId: 'job-1',
          type: PaymentEventType.TRANSFER,
          status: PaymentEventStatus.SUCCEEDED,
          amountIncGstCents: 77_000, // GST-registered carrier
          createdAt: new Date('2026-08-15T00:00:00.000Z'),
          job: {
            id: 'job-1',
            assignment: {
              carrierCompany: {
                id: 'c-gst',
                abn: '51824753556',
                legalName: 'Alpha Freight Pty Ltd',
                tradingName: 'Alpha Freight',
                email: 'accounts@alpha.com.au',
                phone: '0400111222',
                gstRegistered: true,
                abrStatus: 'VERIFIED',
                invoiceAddressLine1: '10 Dock Rd',
                invoiceSuburb: 'Melbourne',
                invoiceState: 'VIC',
                invoicePostcode: '3000',
              },
            },
          },
        },
        {
          jobId: 'job-2',
          type: PaymentEventType.TRANSFER,
          status: PaymentEventStatus.SUCCEEDED,
          amountIncGstCents: 70_000, // Unregistered carrier → $0 GST
          createdAt: new Date('2026-09-20T00:00:00.000Z'),
          job: {
            id: 'job-2',
            assignment: {
              carrierCompany: {
                id: 'c-nogst',
                abn: '48626269387',
                legalName: 'Beta Sole Trader',
                tradingName: null,
                email: 'beta@example.com.au',
                phone: null, // triggers warning
                gstRegistered: false,
                abrStatus: 'VERIFIED',
                invoiceAddressLine1: '20 Road St',
                invoiceSuburb: 'Geelong',
                invoiceState: 'VIC',
                invoicePostcode: '3220',
              },
            },
          },
        },
        {
          jobId: 'job-1',
          type: PaymentEventType.TRANSFER_REVERSAL,
          status: PaymentEventStatus.SUCCEEDED,
          amountIncGstCents: 11_000, // $110 reversal on GST carrier
          createdAt: new Date('2026-09-25T00:00:00.000Z'),
          job: {
            id: 'job-1',
            assignment: {
              carrierCompany: {
                id: 'c-gst',
                abn: '51824753556',
                legalName: 'Alpha Freight Pty Ltd',
                tradingName: 'Alpha Freight',
                email: 'accounts@alpha.com.au',
                phone: '0400111222',
                gstRegistered: true,
                abrStatus: 'VERIFIED',
                invoiceAddressLine1: '10 Dock Rd',
                invoiceSuburb: 'Melbourne',
                invoiceState: 'VIC',
                invoicePostcode: '3000',
              },
            },
          },
        },
      ],
      carrierDocs: [
        {
          jobId: 'job-1',
          docNumber: 'CLX-RCTI-000001',
          docType: 'CARRIER_RCTI',
          amountIncGstCents: 77_000,
          gstCents: 7_000,
        },
        {
          jobId: 'job-2',
          docNumber: 'CLX-PAY-000001',
          docType: 'CARRIER_PAYMENT_STATEMENT',
          amountIncGstCents: 70_000,
          gstCents: 0,
        },
      ],
    });

    const fy = getAuFinancialYearRange(2026);
    const tpar = await service.generatePayeeReport({
      reportType: 'TPAR',
      ...fy,
      includePdf: true,
    });

    // Acceptance Test #11: TPAR total equals ledger carrier payments ($770 + $700 - $110 = $1,360)
    expect(tpar.reconciliation.tparTotalGrossIncGstCents).toBe(136_000);
    expect(tpar.reconciliation.ledgerCarrierPaymentsCents).toBe(136_000);
    expect(tpar.reconciliation.varianceCents).toBe(0);
    expect(tpar.reconciliation.reconciled).toBe(true);

    // GST carrier netted: $770 - $110 = $660 gross, $60 GST
    const alpha = tpar.payees.find((p) => p.companyId === 'c-gst')!;
    expect(alpha.totalGrossPaidIncGstCents).toBe(66_000);
    expect(alpha.totalGstPaidCents).toBe(6_000);
    expect(alpha.totalTaxWithheldNoAbnCents).toBe(0);

    // Unregistered carrier: $700 gross, $0 GST
    const beta = tpar.payees.find((p) => p.companyId === 'c-nogst')!;
    expect(beta.totalGrossPaidIncGstCents).toBe(70_000);
    expect(beta.totalGstPaidCents).toBe(0);

    // Data quality warning surfaced for missing phone
    expect(tpar.warnings).toHaveLength(1);
    expect(tpar.warnings[0].issues).toContain('Missing phone number');

    // Acceptance Test #12: zero "escrow" wording
    expect(tpar.summaryCsv.toLowerCase()).not.toContain('escrow');
    expect(tpar.detailCsv.toLowerCase()).not.toContain('escrow');
    expect(tpar.summaryPdf!.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  });

  it('Spec §9.3: Locks TPAR run when Lodged and blocks double-lodge; new run bumps amendment version', async () => {
    const { service } = makeService({
      existingRun: {
        id: 'run-1',
        reportType: 'TPAR',
        periodKey: 'FY2026-27',
        version: 1,
        status: 'LODGED',
      },
    });

    await expect(
      service.lodgeReportRun({
        runId: 'run-1',
        receiptId: 'ATO-999',
        actorAdminId: 'admin-1',
      }),
    ).rejects.toThrow(ConflictException);

    const fy = getAuFinancialYearRange(2026);
    const amended = await service.generatePayeeReport({
      reportType: 'TPAR',
      ...fy,
      persistRun: true,
      actorAdminId: 'admin-1',
    });
    expect(amended.run?.version).toBe(2);
    expect(amended.run?.status).toBe('DRAFT');
  });

  it('Spec §9.5: SERR export is gated by serrExportEnabled setting until confirmed', async () => {
    const { service } = makeService({ serrExportEnabled: false });
    const h2 = getSerrHalfYearRange(2026, 'H2');
    await expect(
      service.generatePayeeReport({ reportType: 'SERR', ...h2 }),
    ).rejects.toThrow(ForbiddenException);
  });
});
