import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  PaymentEventStatus,
  PaymentEventType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { buildBrandedPdf, loadCloxLogoBuffer } from '../trips/branded-pdf.util';
import { effectivePlatformGstPercent } from '../trips/geofence.util';
import { buildCsv } from '../../shared/csv';
import {
  DEFAULT_CLOX_ABN,
  DEFAULT_CLOX_ISSUER_NAME,
} from '../../shared/masking.util';
import { AuditAction } from '../../shared/types';
import { formatAuDate, formatAudAmount } from './rcti-template.default';

export function getAuFinancialYearRange(fyStartYear: number): {
  periodKey: string;
  start: Date;
  end: Date;
} {
  const start = new Date(Date.UTC(fyStartYear, 6, 1, 0, 0, 0, 0)); // 1 July
  const end = new Date(Date.UTC(fyStartYear + 1, 5, 30, 23, 59, 59, 999)); // 30 June
  const yy = String((fyStartYear + 1) % 100).padStart(2, '0');
  return { periodKey: `FY${fyStartYear}-${yy}`, start, end };
}

export function getSerrHalfYearRange(
  year: number,
  half: 'H1' | 'H2',
): { periodKey: string; start: Date; end: Date } {
  if (half === 'H1') {
    return {
      periodKey: `SERR-${year}-H1`,
      start: new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0)), // 1 Jan
      end: new Date(Date.UTC(year, 5, 30, 23, 59, 59, 999)), // 30 Jun
    };
  }
  return {
    periodKey: `SERR-${year}-H2`,
    start: new Date(Date.UTC(year, 6, 1, 0, 0, 0, 0)), // 1 Jul
    end: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)), // 31 Dec
  };
}

export function getAuQuarterRange(
  fyStartYear: number,
  quarter: 1 | 2 | 3 | 4,
): { periodKey: string; start: Date; end: Date } {
  // AU Q1: Jul-Sep, Q2: Oct-Dec, Q3: Jan-Mar (next yr), Q4: Apr-Jun (next yr)
  const map: Record<1 | 2 | 3 | 4, [number, number, number, number, number]> = {
    1: [fyStartYear, 6, fyStartYear, 8, 30],
    2: [fyStartYear, 9, fyStartYear, 11, 31],
    3: [fyStartYear + 1, 0, fyStartYear + 1, 2, 31],
    4: [fyStartYear + 1, 3, fyStartYear + 1, 5, 30],
  };
  const [sy, sm, ey, em, ed] = map[quarter];
  return {
    periodKey: `FY${fyStartYear}-Q${quarter}`,
    start: new Date(Date.UTC(sy, sm, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(ey, em, ed, 23, 59, 59, 999)),
  };
}

export function getMonthRange(year: number, month1To12: number): {
  periodKey: string;
  start: Date;
  end: Date;
} {
  const start = new Date(Date.UTC(year, month1To12 - 1, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, month1To12, 0, 23, 59, 59, 999));
  return {
    periodKey: `${year}-${String(month1To12).padStart(2, '0')}`,
    start,
    end,
  };
}

function centsToDecimal(cents: number): string {
  return (cents / 100).toFixed(2);
}

export type TparPayeeRow = {
  companyId: string;
  abn: string;
  legalName: string;
  tradingName: string;
  address: string;
  phone: string;
  email: string;
  bankBsb: string;
  bankAccountNumber: string;
  gstRegistered: boolean;
  totalGrossPaidIncGstCents: number;
  totalGstPaidCents: number;
  totalTaxWithheldNoAbnCents: number;
  paymentCount: number;
};

export type TparDetailRow = {
  companyId: string;
  abn: string;
  legalName: string;
  jobId: string;
  docNumber: string;
  paymentDate: string;
  amountExGstCents: number;
  gstCents: number;
  amountIncGstCents: number;
};

export type TparWarning = {
  companyId: string;
  legalName: string;
  abn: string | null;
  issues: string[];
};

@Injectable()
export class AtoReportingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  private async loadCloxSettings() {
    const row = await this.prisma.platformSettings.findUnique({
      where: { id: 'default' },
    });
    return {
      cloxLegalName: row?.cloxLegalName ?? DEFAULT_CLOX_ISSUER_NAME,
      cloxAbn: row?.cloxAbn ?? DEFAULT_CLOX_ABN,
      gstPercent: effectivePlatformGstPercent(row),
      serrExportEnabled: row?.serrExportEnabled ?? false,
    };
  }

  // ───────────────────────── 1. Clox BAS Export (Spec §8) ─────────────────────────

  async getBasReport(params: {
    start: Date;
    end: Date;
    periodKey: string;
  }) {
    this.ensureDatabase();
    const docs = await this.prisma.financialDocument.findMany({
      where: {
        issueDate: { gte: params.start, lte: params.end },
      },
      orderBy: { issueDate: 'asc' },
    });

    let totalSalesExGstCents = 0;
    let gstCollectedCents = 0;
    let totalSalesIncGstCents = 0;

    let carrierPurchasesExGstCents = 0;
    let gstCreditsOnRctiCents = 0;
    let carrierPurchasesIncGstCents = 0;

    for (const d of docs) {
      if (
        d.docType === 'SENDER_TAX_INVOICE' ||
        d.docType === 'SENDER_ADJUSTMENT_NOTE'
      ) {
        totalSalesExGstCents += d.amountExGstCents;
        gstCollectedCents += d.gstCents;
        totalSalesIncGstCents += d.amountIncGstCents;
      } else if (
        d.docType === 'CARRIER_RCTI' ||
        d.docType === 'CARRIER_RCAN' ||
        d.docType === 'CARRIER_PAYMENT_STATEMENT' ||
        d.docType === 'CARRIER_CORRECTED_STATEMENT'
      ) {
        carrierPurchasesExGstCents += d.amountExGstCents;
        gstCreditsOnRctiCents += d.gstCents;
        carrierPurchasesIncGstCents += d.amountIncGstCents;
      }
    }

    const netGstPayableToAtoCents = gstCollectedCents - gstCreditsOnRctiCents;

    const csv = buildCsv(
      [
        'Period',
        'PeriodStart',
        'PeriodEnd',
        'TotalSalesExGst',
        'GstCollected',
        'TotalSalesIncGst',
        'CarrierPurchasesExGst',
        'GstCreditsOnRctis',
        'CarrierPurchasesIncGst',
        'NetGstPayableToAto',
      ],
      [
        [
          params.periodKey,
          formatAuDate(params.start),
          formatAuDate(params.end),
          centsToDecimal(totalSalesExGstCents),
          centsToDecimal(gstCollectedCents),
          centsToDecimal(totalSalesIncGstCents),
          centsToDecimal(carrierPurchasesExGstCents),
          centsToDecimal(gstCreditsOnRctiCents),
          centsToDecimal(carrierPurchasesIncGstCents),
          centsToDecimal(netGstPayableToAtoCents),
        ],
      ],
    );

    return {
      periodKey: params.periodKey,
      periodStart: params.start.toISOString(),
      periodEnd: params.end.toISOString(),
      documentCount: docs.length,
      totalSalesExGstCents,
      gstCollectedCents,
      totalSalesIncGstCents,
      carrierPurchasesExGstCents,
      gstCreditsOnRctiCents,
      carrierPurchasesIncGstCents,
      netGstPayableToAtoCents,
      csv,
    };
  }

  // ───────────────────────── 2. Template E: Carrier Monthly / FY Statement (Spec §4.5) ─────────────────────────

  async getCarrierPayoutStatement(params: {
    companyId: string;
    start: Date;
    end: Date;
    periodKey: string;
    includePdf?: boolean;
  }) {
    this.ensureDatabase();
    const company = await this.prisma.company.findUnique({
      where: { id: params.companyId },
      select: {
        id: true,
        legalName: true,
        abn: true,
        gstRegistered: true,
      },
    });
    if (!company) throw new NotFoundException('Carrier company not found');

    const settings = await this.loadCloxSettings();
    const docs = await this.prisma.financialDocument.findMany({
      where: {
        companyId: company.id,
        recipientRole: 'CARRIER',
        issueDate: { gte: params.start, lte: params.end },
      },
      orderBy: { issueDate: 'asc' },
    });

    let totalExGstCents = 0;
    let totalGstCents = 0;
    let totalIncGstCents = 0;

    const lines = docs.map((d) => {
      totalExGstCents += d.amountExGstCents;
      totalGstCents += d.gstCents;
      totalIncGstCents += d.amountIncGstCents;
      return {
        docNumber: d.docNumber,
        docType: d.docType,
        jobId: d.jobId,
        issueDate: formatAuDate(d.issueDate),
        amountExGstCents: d.amountExGstCents,
        gstCents: d.gstCents,
        amountIncGstCents: d.amountIncGstCents,
        taxType:
          d.gstCents !== 0 ? 'GST on Income' : 'GST Free / Not Registered',
      };
    });

    // Xero & MYOB importable CSV (Spec §4.5)
    const csv = buildCsv(
      [
        'Date',
        'DocumentNumber',
        'DocumentType',
        'JobId',
        'Description',
        'TaxType',
        'AmountExGst',
        'GstAmount',
        'TotalPaidIncGst',
      ],
      lines.map((l) => [
        l.issueDate,
        l.docNumber,
        l.docType,
        l.jobId,
        `Freight payout (${l.docNumber})`,
        l.taxType,
        centsToDecimal(l.amountExGstCents),
        centsToDecimal(l.gstCents),
        centsToDecimal(l.amountIncGstCents),
      ]),
    );

    let pdfBuffer: Buffer | null = null;
    if (params.includePdf) {
      pdfBuffer = await buildBrandedPdf({
        documentTitle: 'Payout statement for your records',
        subtitle: `${params.periodKey} (${formatAuDate(params.start)} to ${formatAuDate(params.end)}) | AUD`,
        headerRef: `STMT-${params.periodKey} | ABN ${company.abn ?? '-'}`,
        logo: loadCloxLogoBuffer(),
        footerNote:
          'Payout statement for your records — this is not a tax return. Retain for your accountant, Xero, or MYOB.',
        sections: [
          {
            title: 'Carrier summary',
            rows: [
              { label: 'Carrier legal name', value: company.legalName },
              { label: 'ABN', value: company.abn ?? '-' },
              { label: 'Issued by', value: `${settings.cloxLegalName} · ABN ${settings.cloxAbn}` },
              { label: 'Period', value: `${formatAuDate(params.start)} to ${formatAuDate(params.end)}` },
              { label: 'Total ex-GST', value: formatAudAmount(totalExGstCents) },
              { label: 'Total GST', value: formatAudAmount(totalGstCents) },
              { label: 'Total paid (inc-GST)', value: formatAudAmount(totalIncGstCents) },
            ],
          },
          {
            title: 'Job payouts',
            table: {
              headers: ['Date', 'Document #', 'Ex-GST', 'GST', 'Total Paid'],
              rows:
                lines.length > 0
                  ? lines.map((l) => [
                      l.issueDate,
                      l.docNumber,
                      formatAudAmount(l.amountExGstCents),
                      formatAudAmount(l.gstCents),
                      formatAudAmount(l.amountIncGstCents),
                    ])
                  : [['-', 'No payouts in period', 'A$0.00', 'A$0.00', 'A$0.00']],
            },
          },
        ],
      });
    }

    return {
      label: 'Payout statement for your records',
      periodKey: params.periodKey,
      periodStart: params.start.toISOString(),
      periodEnd: params.end.toISOString(),
      carrier: company,
      totals: {
        exGstCents: totalExGstCents,
        gstCents: totalGstCents,
        incGstCents: totalIncGstCents,
        count: lines.length,
      },
      lines,
      csv,
      pdfBuffer,
    };
  }

  // ───────────────────────── 3. TPAR Annual & SERR Half-Year Exports (Spec §9, Test #11) ─────────────────────────

  async generatePayeeReport(params: {
    reportType: 'TPAR' | 'SERR';
    periodKey: string;
    start: Date;
    end: Date;
    actorAdminId?: string;
    persistRun?: boolean;
    includePdf?: boolean;
    forceWhenSerrDisabled?: boolean;
  }) {
    this.ensureDatabase();
    const settings = await this.loadCloxSettings();

    if (
      params.reportType === 'SERR' &&
      !settings.serrExportEnabled &&
      !params.forceWhenSerrDisabled
    ) {
      throw new ForbiddenException(
        'SERR export is disabled in Platform Settings (enable serrExportEnabled once confirmed by accountant)',
      );
    }

    // Spec §9.3: Base strictly on PAYMENTS MADE in the period (payment date), not job date.
    // Includes CARRIER_TRANSFER (positive) and TRANSFER_REVERSAL (negative) so totals net cleanly.
    const rawPaymentEvents = await this.prisma.paymentEvent.findMany({
      where: {
        type: {
          in: [PaymentEventType.TRANSFER, PaymentEventType.TRANSFER_REVERSAL],
        },
        status: PaymentEventStatus.SUCCEEDED,
        createdAt: { gte: params.start, lte: params.end },
      },
      include: {
        job: {
          select: {
            id: true,
            assignment: {
              select: {
                carrierCompany: {
                  select: {
                    id: true,
                    abn: true,
                    legalName: true,
                    tradingName: true,
                    email: true,
                    phone: true,
                    gstRegistered: true,
                    abrStatus: true,
                    invoiceAddressLine1: true,
                    invoiceSuburb: true,
                    invoiceState: true,
                    invoicePostcode: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Filter strictly to CARRIER transfers (QA-FIN-10): never sum STATE_MASTER/LOCAL_BDE
    // commission payouts into a carrier's TPAR/SERR reported gross income.
    const paymentEvents = rawPaymentEvents.filter((pe) => {
      const meta = (pe.metadata ?? {}) as { recipientType?: string };
      if (meta.recipientType && meta.recipientType !== 'CARRIER') {
        return false;
      }
      return true;
    });

    // Fetch carrier financial documents for paid jobs to look up exact document numbers & GST split
    const jobIds = [
      ...new Set(
        paymentEvents
          .map((pe) => pe.jobId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const carrierDocs =
      jobIds.length > 0
        ? await this.prisma.financialDocument.findMany({
            where: {
              jobId: { in: jobIds },
              recipientRole: 'CARRIER',
            },
          })
        : [];
    const docByJobId = new Map<string, (typeof carrierDocs)[number]>();
    for (const d of carrierDocs) {
      if (
        d.docType === 'CARRIER_RCTI' ||
        d.docType === 'CARRIER_PAYMENT_STATEMENT'
      ) {
        docByJobId.set(d.jobId, d);
      }
    }

    const payeeMap = new Map<string, TparPayeeRow>();
    const details: TparDetailRow[] = [];
    const warningsMap = new Map<string, TparWarning>();

    let ledgerCarrierPaymentsCents = 0;

    for (const pe of paymentEvents) {
      const sign = pe.type === PaymentEventType.TRANSFER_REVERSAL ? -1 : 1;
      const grossCents = sign * pe.amountIncGstCents;
      ledgerCarrierPaymentsCents += grossCents;

      const carrier = pe.job?.assignment?.carrierCompany;
      if (!carrier) continue;

      const doc = pe.jobId ? docByJobId.get(pe.jobId) : undefined;
      const isTaxable = doc
        ? doc.docType === 'CARRIER_RCTI'
        : Boolean(carrier.gstRegistered);

      const gstCents = isTaxable
        ? doc && sign === 1 && doc.amountIncGstCents === pe.amountIncGstCents
          ? doc.gstCents
          : Math.round(grossCents - grossCents / (1 + settings.gstPercent / 100))
        : 0;
      const exGstCents = grossCents - gstCents;

      const address = [
        carrier.invoiceAddressLine1,
        [carrier.invoiceSuburb, carrier.invoiceState, carrier.invoicePostcode]
          .filter(Boolean)
          .join(' '),
      ]
        .filter(Boolean)
        .join(', ');

      // Spec §9.4 Data quality warning list
      const issues: string[] = [];
      if (!carrier.abn) issues.push('Missing ABN');
      if (!address) issues.push('Missing business address');
      if (!carrier.phone) issues.push('Missing phone number');
      if (!carrier.email) issues.push('Missing email address');
      if (carrier.abrStatus && carrier.abrStatus !== 'VERIFIED') {
        issues.push(`ABR status is ${carrier.abrStatus}`);
      }
      if (issues.length > 0 && !warningsMap.has(carrier.id)) {
        warningsMap.set(carrier.id, {
          companyId: carrier.id,
          legalName: carrier.legalName,
          abn: carrier.abn,
          issues,
        });
      }

      const existing = payeeMap.get(carrier.id);
      if (existing) {
        existing.totalGrossPaidIncGstCents += grossCents;
        existing.totalGstPaidCents += gstCents;
        existing.paymentCount += 1;
      } else {
        payeeMap.set(carrier.id, {
          companyId: carrier.id,
          abn: carrier.abn ?? '',
          legalName: carrier.legalName,
          tradingName: carrier.tradingName ?? '',
          address,
          phone: carrier.phone ?? '',
          email: carrier.email ?? '',
          bankBsb: '',
          bankAccountNumber: '',
          gstRegistered: isTaxable,
          totalGrossPaidIncGstCents: grossCents,
          totalGstPaidCents: gstCents,
          totalTaxWithheldNoAbnCents: 0, // Spec §9.2: always $0 (carriers without ABN cannot onboard)
          paymentCount: 1,
        });
      }

      details.push({
        companyId: carrier.id,
        abn: carrier.abn ?? '',
        legalName: carrier.legalName,
        jobId: pe.jobId ?? '-',
        docNumber: doc?.docNumber ?? '-',
        paymentDate: formatAuDate(pe.createdAt),
        amountExGstCents: exGstCents,
        gstCents,
        amountIncGstCents: grossCents,
      });
    }

    const payees = [...payeeMap.values()].sort((a, b) =>
      a.legalName.localeCompare(b.legalName),
    );
    const totalGrossIncGstCents = payees.reduce(
      (sum, p) => sum + p.totalGrossPaidIncGstCents,
      0,
    );
    const totalGstCents = payees.reduce((sum, p) => sum + p.totalGstPaidCents, 0);
    const varianceCents = totalGrossIncGstCents - ledgerCarrierPaymentsCents;
    const reconciled = varianceCents === 0;
    const warnings = [...warningsMap.values()];

    // Spec §9.2 & §9.3 Summary CSV (one row per carrier ABN)
    const summaryCsv = buildCsv(
      [
        'ABN',
        'LegalName',
        'BusinessName',
        'Address',
        'Phone',
        'Email',
        'BankBSB',
        'BankAccountNumber',
        'TotalGrossPaidIncGst',
        'TotalGstPaid',
        'TotalTaxWithheldNoAbn',
      ],
      payees.map((p) => [
        p.abn,
        p.legalName,
        p.tradingName,
        p.address,
        p.phone,
        p.email,
        p.bankBsb,
        p.bankAccountNumber,
        centsToDecimal(p.totalGrossPaidIncGstCents),
        centsToDecimal(p.totalGstPaidCents),
        centsToDecimal(p.totalTaxWithheldNoAbnCents),
      ]),
    );

    const detailCsv = buildCsv(
      [
        'ABN',
        'LegalName',
        'JobId',
        'DocumentNumber',
        'PaymentDate',
        'AmountExGst',
        'GstAmount',
        'AmountIncGst',
      ],
      details.map((d) => [
        d.abn,
        d.legalName,
        d.jobId,
        d.docNumber,
        d.paymentDate,
        centsToDecimal(d.amountExGstCents),
        centsToDecimal(d.gstCents),
        centsToDecimal(d.amountIncGstCents),
      ]),
    );

    let persistedRun: { id: string; version: number; status: string } | null = null;
    if (params.persistRun) {
      const latest = await this.prisma.tparExportRun.findFirst({
        where: { reportType: params.reportType, periodKey: params.periodKey },
        orderBy: { version: 'desc' },
      });
      const nextVersion = latest
        ? latest.status === 'LODGED'
          ? latest.version + 1
          : latest.version
        : 1;

      if (latest && latest.status === 'DRAFT') {
        const updated = await this.prisma.tparExportRun.update({
          where: { id: latest.id },
          data: {
            carrierCount: payees.length,
            totalGrossIncGstCents,
            totalGstCents,
            ledgerCarrierPaymentsCents,
            reconciled,
            warningsJson: warnings as unknown as Prisma.InputJsonValue,
          },
        });
        persistedRun = {
          id: updated.id,
          version: updated.version,
          status: updated.status,
        };
      } else {
        const created = await this.prisma.tparExportRun.create({
          data: {
            reportType: params.reportType,
            periodKey: params.periodKey,
            periodStart: params.start,
            periodEnd: params.end,
            version: nextVersion,
            status: 'DRAFT',
            carrierCount: payees.length,
            totalGrossIncGstCents,
            totalGstCents,
            ledgerCarrierPaymentsCents,
            reconciled,
            warningsJson: warnings as unknown as Prisma.InputJsonValue,
            createdByAdminId: params.actorAdminId ?? null,
          },
        });
        persistedRun = {
          id: created.id,
          version: created.version,
          status: created.status,
        };
      }
    }

    let summaryPdf: Buffer | null = null;
    if (params.includePdf) {
      summaryPdf = await buildBrandedPdf({
        documentTitle:
          params.reportType === 'TPAR'
            ? 'TPAR Annual Payee Summary'
            : 'SERR Half-Year Payee Summary',
        subtitle: `${params.periodKey} (${formatAuDate(params.start)} to ${formatAuDate(params.end)}) | AUD`,
        headerRef: `${params.reportType}-${params.periodKey}`,
        logo: loadCloxLogoBuffer(),
        footerNote: `${settings.cloxLegalName} | ABN ${settings.cloxAbn} | ATO Reporting Export`,
        sections: [
          {
            title: 'Reconciliation summary',
            rows: [
              { label: 'Report type', value: params.reportType },
              { label: 'Period', value: `${formatAuDate(params.start)} to ${formatAuDate(params.end)}` },
              { label: 'Carriers paid', value: String(payees.length) },
              { label: 'Total gross paid (inc-GST)', value: formatAudAmount(totalGrossIncGstCents) },
              { label: 'Total GST paid', value: formatAudAmount(totalGstCents) },
              { label: 'Ledger carrier payments', value: formatAudAmount(ledgerCarrierPaymentsCents) },
              {
                label: 'Reconciliation status',
                value: reconciled
                  ? 'RECONCILED (0.00 variance)'
                  : `VARIANCE ${formatAudAmount(varianceCents)}`,
              },
            ],
          },
          {
            title: 'Payees',
            table: {
              headers: ['ABN', 'Legal name', 'Gross Paid', 'GST Paid'],
              rows:
                payees.length > 0
                  ? payees.map((p) => [
                      p.abn || '-',
                      p.legalName,
                      formatAudAmount(p.totalGrossPaidIncGstCents),
                      formatAudAmount(p.totalGstPaidCents),
                    ])
                  : [['-', 'No carrier payments in period', 'A$0.00', 'A$0.00']],
            },
          },
        ],
      });
    }

    return {
      reportType: params.reportType,
      periodKey: params.periodKey,
      periodStart: params.start.toISOString(),
      periodEnd: params.end.toISOString(),
      run: persistedRun,
      reconciliation: {
        tparTotalGrossIncGstCents: totalGrossIncGstCents,
        totalGstCents,
        ledgerCarrierPaymentsCents,
        varianceCents,
        reconciled,
      },
      warnings,
      payees,
      details,
      summaryCsv,
      detailCsv,
      summaryPdf,
    };
  }

  /** Spec §9.3: Lock a TPAR/SERR export once marked "Lodged" with lodgment date & receipt ID. */
  async lodgeReportRun(params: {
    runId: string;
    receiptId: string;
    actorAdminId: string;
  }) {
    this.ensureDatabase();
    if (!params.receiptId.trim()) {
      throw new BadRequestException('ATO lodgment receipt ID is required');
    }
    const existing = await this.prisma.tparExportRun.findUnique({
      where: { id: params.runId },
    });
    if (!existing) throw new NotFoundException('Export run not found');
    if (existing.status === 'LODGED') {
      throw new ConflictException(
        'This export run is already locked as Lodged; generate a new version for an amendment',
      );
    }

    const lodged = await this.prisma.tparExportRun.update({
      where: { id: existing.id },
      data: {
        status: 'LODGED',
        lodgedAt: new Date(),
        lodgmentReceiptId: params.receiptId.trim(),
        lodgedByAdminId: params.actorAdminId,
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.FINANCE_LEDGER_EXPORTED,
      actorAdminId: params.actorAdminId,
      entityType: 'TparExportRun',
      entityId: lodged.id,
      metadata: {
        reportType: lodged.reportType,
        periodKey: lodged.periodKey,
        version: lodged.version,
        lodgmentReceiptId: lodged.lodgmentReceiptId,
        lodgedAt: lodged.lodgedAt?.toISOString() ?? null,
      },
    });

    return lodged;
  }
}
