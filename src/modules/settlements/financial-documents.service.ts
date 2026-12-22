import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { buildBrandedPdf, loadCloxLogoBuffer } from '../trips/branded-pdf.util';
import { isGstRegisteredOnDate } from '../../shared/abn.util';
import {
  DEFAULT_CLOX_ABN,
  DEFAULT_CLOX_ISSUER_NAME,
  MASKED_CARRIER_LABEL,
} from '../../shared/masking.util';
import { AuditAction } from '../../shared/types';
import { calculatePrincipalSettlement } from './principal-gst.util';
import {
  DEFAULT_RCTI_AGREEMENT_BODY,
  DEFAULT_RCTI_AGREEMENT_TITLE,
  formatAuDate,
  formatAudAmount,
  renderRctiAgreementText,
} from './rcti-template.default';

export type FinancialDocType =
  | 'SENDER_TAX_INVOICE'
  | 'CARRIER_RCTI'
  | 'CARRIER_PAYMENT_STATEMENT'
  | 'SENDER_ADJUSTMENT_NOTE'
  | 'CARRIER_RCAN'
  | 'CARRIER_CORRECTED_STATEMENT';

const DOC_PREFIX: Record<FinancialDocType, string> = {
  SENDER_TAX_INVOICE: 'CLX-INV-',
  CARRIER_RCTI: 'CLX-RCTI-',
  CARRIER_PAYMENT_STATEMENT: 'CLX-PAY-',
  SENDER_ADJUSTMENT_NOTE: 'CLX-ADJ-',
  CARRIER_RCAN: 'CLX-RCAN-',
  CARRIER_CORRECTED_STATEMENT: 'CLX-PAYADJ-',
};

export function formatSequentialDocNumber(
  docType: FinancialDocType,
  seqNumber: number,
): string {
  return `${DOC_PREFIX[docType]}${String(seqNumber).padStart(6, '0')}`;
}

export type IssuedJobDocumentsResult = {
  senderInvoice: {
    id: string;
    docNumber: string;
    docType: 'SENDER_TAX_INVOICE';
    amountExGstCents: number;
    gstCents: number;
    amountIncGstCents: number;
    pdfBuffer: Buffer;
  };
  carrierDocument: {
    id: string;
    docNumber: string;
    docType: 'CARRIER_RCTI' | 'CARRIER_PAYMENT_STATEMENT';
    amountExGstCents: number;
    gstCents: number;
    amountIncGstCents: number;
    pdfBuffer: Buffer;
  } | null;
  payoutHeldForAdminReview: boolean;
  holdReason: string | null;
};

@Injectable()
export class FinancialDocumentsService {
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
      cloxGstRegistered: row?.cloxGstRegistered ?? true,
      cloxAddress: row?.cloxAddress ?? null,
      cloxInvoiceEmail: row?.cloxInvoiceEmail ?? null,
      cloxPaymentTermsUrl: row?.cloxPaymentTermsUrl ?? null,
      cloxGoverningState: row?.cloxGoverningState ?? 'Victoria',
      gstPercent: row?.gstPercent ?? 10.0,
      surchargesIncludedInSplit: row?.surchargesIncludedInSplit ?? true,
    };
  }

  /**
   * Transactional zero-gap sequence generator (Spec §4, Acceptance Test #14).
   * Must be called inside a Prisma interactive transaction so any rollback also rolls back the counter.
   */
  private async nextDocumentNumberTx(
    tx: Prisma.TransactionClient,
    docType: FinancialDocType,
  ): Promise<string> {
    const prefix = DOC_PREFIX[docType];
    const updated = await tx.documentSequence.upsert({
      where: { docType },
      create: { docType, prefix, lastNumber: 1 },
      update: { lastNumber: { increment: 1 } },
    });
    return formatSequentialDocNumber(docType, updated.lastNumber);
  }

  // ───────────────────────── RCTI Agreement Versioning & Acceptance (Spec §5, §6) ─────────────────────────

  async getActiveRctiTemplate() {
    this.ensureDatabase();
    const active = await this.prisma.rctiAgreementTemplate.findFirst({
      where: { isActive: true },
      orderBy: { version: 'desc' },
    });
    if (active) return active;

    return this.prisma.rctiAgreementTemplate.create({
      data: {
        version: 1,
        title: DEFAULT_RCTI_AGREEMENT_TITLE,
        bodyText: DEFAULT_RCTI_AGREEMENT_BODY,
        isActive: true,
        isMandatory: true,
      },
    });
  }

  /** Spec §5 & Acceptance Test #9: Bump version while keeping all old acceptances intact. */
  async publishNewRctiTemplateVersion(params: {
    title?: string;
    bodyText: string;
    isMandatory?: boolean;
    actorAdminId: string;
  }) {
    this.ensureDatabase();
    const latest = await this.prisma.rctiAgreementTemplate.findFirst({
      orderBy: { version: 'desc' },
    });
    const nextVersion = (latest?.version ?? 0) + 1;

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.rctiAgreementTemplate.updateMany({
        where: { isActive: true },
        data: { isActive: false },
      });
      return tx.rctiAgreementTemplate.create({
        data: {
          version: nextVersion,
          title: params.title?.trim() || DEFAULT_RCTI_AGREEMENT_TITLE,
          bodyText: params.bodyText.trim(),
          isActive: true,
          isMandatory: params.isMandatory ?? true,
          createdByAdminId: params.actorAdminId,
        },
      });
    });

    await this.audit.recordPlatform({
      action: AuditAction.RCTI_TEMPLATE_PUBLISHED,
      actorAdminId: params.actorAdminId,
      entityType: 'RctiAgreementTemplate',
      entityId: created.id,
      metadata: { version: created.version, isMandatory: created.isMandatory },
    });

    return created;
  }

  async acceptRctiAgreement(params: {
    companyId: string;
    userId: string;
    email: string;
    ipAddress?: string | null;
    timezone?: string;
  }) {
    this.ensureDatabase();
    const company = await this.prisma.company.findUnique({
      where: { id: params.companyId },
      select: { id: true, abn: true, legalName: true, gstRegistered: true },
    });
    if (!company) throw new NotFoundException('Carrier company not found');
    if (!company.abn) {
      throw new BadRequestException('Carrier must have an active ABN before accepting RCTI agreement');
    }

    const template = await this.getActiveRctiTemplate();
    const settings = await this.loadCloxSettings();
    const renderedBody = renderRctiAgreementText(template.bodyText, {
      cloxAbn: settings.cloxAbn,
      carrierLegalName: company.legalName,
      carrierAbn: company.abn,
      governingState: settings.cloxGoverningState,
    });

    const acceptedAt = new Date();
    const timezone = params.timezone || 'Australia/Melbourne';

    const pdfBuffer = await buildBrandedPdf({
      documentTitle: template.title,
      subtitle: `Version ${template.version} | Accepted ${formatAuDate(acceptedAt)}`,
      headerRef: `RCTI-AGR-V${template.version} | ABN ${company.abn}`,
      logo: loadCloxLogoBuffer(),
      footerNote: `${settings.cloxLegalName} | ABN ${settings.cloxAbn}`,
      sections: [
        {
          title: 'Acceptance record',
          rows: [
            { label: 'Carrier legal name', value: company.legalName },
            { label: 'Carrier ABN', value: company.abn },
            { label: 'Agreement version', value: `v${template.version}` },
            { label: 'Accepted by', value: params.email },
            { label: 'Accepted at', value: `${acceptedAt.toISOString()} (${timezone})` },
            { label: 'IP address', value: params.ipAddress ?? 'recorded' },
          ],
        },
        {
          title: 'Agreement terms',
          paragraphs: renderedBody.split(/\n\n+/).map((p) => p.trim()).filter(Boolean),
        },
      ],
    });

    const acceptance = await this.prisma.rctiAgreementAcceptance.create({
      data: {
        companyId: company.id,
        abn: company.abn,
        legalName: company.legalName,
        agreementVersion: template.version,
        acceptedAt,
        acceptedTimezone: timezone,
        acceptedByUserId: params.userId,
        acceptedByEmail: params.email,
        ipAddress: params.ipAddress ?? null,
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.RCTI_AGREEMENT_ACCEPTED,
      actorUserId: params.userId,
      entityType: 'RctiAgreementAcceptance',
      entityId: acceptance.id,
      metadata: {
        companyId: company.id,
        abn: company.abn,
        agreementVersion: template.version,
        acceptedAt: acceptedAt.toISOString(),
        ipAddress: params.ipAddress ?? null,
      },
    });

    return { acceptance, pdfBuffer };
  }

  async getCurrentActiveAcceptance(companyId: string) {
    const template = await this.getActiveRctiTemplate();
    return this.prisma.rctiAgreementAcceptance.findFirst({
      where: {
        companyId,
        agreementVersion: template.version,
        endedAt: null,
      },
      orderBy: { acceptedAt: 'desc' },
    });
  }

  /** Clause 9.2 / Acceptance Test #5: Automatically end agreement when carrier loses GST registration. */
  async endRctiAgreementOnGstLoss(companyId: string) {
    this.ensureDatabase();
    return this.prisma.rctiAgreementAcceptance.updateMany({
      where: { companyId, endedAt: null },
      data: {
        endedAt: new Date(),
        endedReason: 'GST_REGISTRATION_ENDED',
      },
    });
  }

  // ───────────────────────── Immutable Sequential Financial Documents (Spec §4) ─────────────────────────

  async issueJobCompletionDocuments(params: {
    jobId: string;
    tripId?: string | null;
    freightExGstCents: number;
    surchargesExGstCents?: number;
    carrierPercent?: number;
    jobCompletedAt?: Date;
    paymentMethodLabel?: string;
    paymentDate?: Date;
  }): Promise<IssuedJobDocumentsResult> {
    this.ensureDatabase();
    const jobCompletedAt = params.jobCompletedAt ?? new Date();
    const settings = await this.loadCloxSettings();

    // Idempotency guard (QA-FIN-11): never allocate duplicate sequential invoices/RCTIs on retry.
    const existingOriginals = await this.prisma.financialDocument.findMany({
      where: {
        jobId: params.jobId,
        docType: {
          in: ['SENDER_TAX_INVOICE', 'CARRIER_RCTI', 'CARRIER_PAYMENT_STATEMENT'],
        },
      },
    });
    const existingSenderInv = existingOriginals.find(
      (d) => d.docType === 'SENDER_TAX_INVOICE',
    );
    const existingCarrierDoc = existingOriginals.find(
      (d) => d.docType === 'CARRIER_RCTI' || d.docType === 'CARRIER_PAYMENT_STATEMENT',
    );
    if (existingSenderInv && existingCarrierDoc) {
      return {
        senderInvoice: {
          id: existingSenderInv.id,
          docNumber: existingSenderInv.docNumber,
          docType: 'SENDER_TAX_INVOICE',
          amountExGstCents: existingSenderInv.amountExGstCents,
          gstCents: existingSenderInv.gstCents,
          amountIncGstCents: existingSenderInv.amountIncGstCents,
          pdfBuffer: Buffer.alloc(0),
        },
        carrierDocument: {
          id: existingCarrierDoc.id,
          docNumber: existingCarrierDoc.docNumber,
          docType: existingCarrierDoc.docType as 'CARRIER_RCTI' | 'CARRIER_PAYMENT_STATEMENT',
          amountExGstCents: existingCarrierDoc.amountExGstCents,
          gstCents: existingCarrierDoc.gstCents,
          amountIncGstCents: existingCarrierDoc.amountIncGstCents,
          pdfBuffer: Buffer.alloc(0),
        },
        payoutHeldForAdminReview: false,
        holdReason: null,
      };
    }

    const job = await this.prisma.job.findUnique({
      where: { id: params.jobId },
      include: {
        stops: { orderBy: { sequence: 'asc' } },
        senderCompany: true,
        assignment: { include: { carrierCompany: true } },
      },
    });
    if (!job) throw new NotFoundException('Job not found');
    const carrier = job.assignment?.carrierCompany;
    if (!carrier) throw new BadRequestException('Job has no assigned carrier');

    // Spec §7.4: Check GST registration ON THE JOB DATE (fallback to carrier.gstRegistered if dates not yet populated)
    const carrierGstOnJobDate =
      carrier.gstEffectiveFrom != null
        ? isGstRegisteredOnDate({
            gstEffectiveFrom: carrier.gstEffectiveFrom,
            gstEffectiveTo: carrier.gstEffectiveTo,
            onDate: jobCompletedAt,
          })
        : Boolean(carrier.gstRegistered);

    const calc = calculatePrincipalSettlement({
      freightExGstCents: params.freightExGstCents,
      surchargesExGstCents: params.surchargesExGstCents ?? 0,
      carrierPercent: params.carrierPercent ?? 70,
      gstPercent: settings.gstPercent,
      cloxGstRegistered: settings.cloxGstRegistered,
      carrierGstRegistered: carrierGstOnJobDate,
      includeSurchargesInSplit: settings.surchargesIncludedInSplit,
    });

    const firstStop = job.stops?.[0];
    const lastStop = job.stops?.[job.stops.length - 1];
    const routeLabel = `${firstStop?.suburb ?? '-'} to ${lastStop?.suburb ?? '-'}`;
    const jobRef = job.refCode ?? `CLX-${job.id.slice(0, 8).toUpperCase()}`;
    const issueDate = new Date();
    const senderName =
      job.senderCompany.invoiceLegalName ||
      job.senderCompany.legalName;
    const senderAddress = [
      job.senderCompany.invoiceAddressLine1,
      [
        job.senderCompany.invoiceSuburb,
        job.senderCompany.invoiceState,
        job.senderCompany.invoicePostcode,
      ]
        .filter(Boolean)
        .join(' '),
    ]
      .filter(Boolean)
      .join(', ');

    const carrierAddress = [
      carrier.invoiceAddressLine1,
      [carrier.invoiceSuburb, carrier.invoiceState, carrier.invoicePostcode]
        .filter(Boolean)
        .join(' '),
    ]
      .filter(Boolean)
      .join(', ');

    // Spec §4.2: Check all 3 RCTI conditions if carrier is GST-registered
    let payoutHeldForAdminReview = false;
    let holdReason: string | null = null;
    let activeAcceptance: {
      agreementVersion: number;
      acceptedAt: Date;
    } | null = null;

    if (carrierGstOnJobDate) {
      if (!settings.cloxGstRegistered) {
        payoutHeldForAdminReview = true;
        holdReason = 'Clox GST registration is not active in settings';
      } else if (carrier.abrStatus === 'CANCELLED' || !carrier.abn) {
        payoutHeldForAdminReview = true;
        holdReason = 'Carrier ABN is missing or cancelled in ABR';
      } else {
        const acc = await this.getCurrentActiveAcceptance(carrier.id);
        if (!acc) {
          payoutHeldForAdminReview = true;
          holdReason =
            'GST-registered carrier has not accepted the current RCTI agreement version';
        } else {
          activeAcceptance = {
            agreementVersion: acc.agreementVersion,
            acceptedAt: acc.acceptedAt,
          };
        }
      }
    }

    const { senderDoc, carrierDoc } = await this.prisma.$transaction(async (tx) => {
      const senderDocNumber = await this.nextDocumentNumberTx(
        tx,
        'SENDER_TAX_INVOICE',
      );
      const createdSender = await tx.financialDocument.create({
        data: {
          docNumber: senderDocNumber,
          docType: 'SENDER_TAX_INVOICE',
          jobId: job.id,
          tripId: params.tripId ?? null,
          companyId: job.senderCompanyId,
          recipientRole: 'SENDER',
          issueDate,
          jobCompletedAt,
          amountExGstCents: calc.senderInvoice.exGstCents,
          gstCents: calc.senderInvoice.gstCents,
          amountIncGstCents: calc.senderInvoice.incGstCents,
          currency: 'AUD',
          metadataJson: {
            jobRef,
            route: routeLabel,
            carrierLabel: MASKED_CARRIER_LABEL,
            issuedBy: settings.cloxLegalName,
            issuedByAbn: settings.cloxAbn,
          },
        },
      });

      let createdCarrier: typeof createdSender | null = null;
      if (!payoutHeldForAdminReview) {
        const carrierDocType: 'CARRIER_RCTI' | 'CARRIER_PAYMENT_STATEMENT' =
          carrierGstOnJobDate ? 'CARRIER_RCTI' : 'CARRIER_PAYMENT_STATEMENT';
        const carrierDocNumber = await this.nextDocumentNumberTx(
          tx,
          carrierDocType,
        );
        createdCarrier = await tx.financialDocument.create({
          data: {
            docNumber: carrierDocNumber,
            docType: carrierDocType,
            jobId: job.id,
            tripId: params.tripId ?? null,
            companyId: carrier.id,
            recipientRole: 'CARRIER',
            agreementVersion: activeAcceptance?.agreementVersion ?? null,
            agreementAcceptedAt: activeAcceptance?.acceptedAt ?? null,
            issueDate,
            jobCompletedAt,
            amountExGstCents: calc.carrierPayout.exGstCents,
            gstCents: calc.carrierPayout.gstCents,
            amountIncGstCents: calc.carrierPayout.incGstCents,
            currency: 'AUD',
            metadataJson: {
              jobRef,
              route: routeLabel,
              carrierLegalName: carrier.legalName,
              carrierAbn: carrier.abn,
              carrierGstOnJobDate,
            },
          },
        });
      }

      return { senderDoc: createdSender, carrierDoc: createdCarrier };
    });

    // Template A: Sender Tax Invoice PDF (NEVER contains carrier name/ABN/contact — Acceptance Test #1)
    const senderPdf = await buildBrandedPdf({
      documentTitle: 'Tax Invoice',
      subtitle: `${senderDoc.docNumber} | ${formatAuDate(issueDate)} | Paid | AUD`,
      headerRef: `${senderDoc.docNumber} | ${jobRef}`,
      logo: loadCloxLogoBuffer(),
      footerNote: `Payment received via ${params.paymentMethodLabel ?? 'Card (Protected Payment Hold)'} on ${formatAuDate(params.paymentDate ?? issueDate)}.`,
      sections: [
        {
          title: 'Issuer & customer',
          rows: [
            { label: 'Issued by', value: `${settings.cloxLegalName} · ABN ${settings.cloxAbn}` },
            ...(settings.cloxAddress ? [{ label: 'Clox address', value: settings.cloxAddress }] : []),
            ...(settings.cloxInvoiceEmail ? [{ label: 'Contact email', value: settings.cloxInvoiceEmail }] : []),
            { label: 'Issued to', value: senderName },
            ...(job.senderCompany.abn ? [{ label: 'Sender ABN', value: job.senderCompany.abn }] : []),
            ...(senderAddress ? [{ label: 'Billing address', value: senderAddress }] : []),
          ],
        },
        {
          title: 'Freight details',
          rows: [
            { label: 'Invoice number', value: senderDoc.docNumber },
            { label: 'Issue date', value: formatAuDate(issueDate) },
            { label: 'Job ID', value: jobRef },
            { label: 'Service description', value: `Freight service (${routeLabel})` },
            { label: 'Carrier', value: MASKED_CARRIER_LABEL },
          ],
        },
        {
          title: 'Amounts (AUD)',
          table: {
            headers: ['Line', 'Amount'],
            rows: [
              ['Freight service (ex-GST)', formatAudAmount(params.freightExGstCents)],
              ...((params.surchargesExGstCents ?? 0) > 0
                ? [['Surcharges (ex-GST)', formatAudAmount(params.surchargesExGstCents ?? 0)]]
                : []),
              ['Total ex-GST', formatAudAmount(calc.senderInvoice.exGstCents)],
              [`GST (${settings.gstPercent}%)`, formatAudAmount(calc.senderInvoice.gstCents)],
              ['Total inc-GST', formatAudAmount(calc.senderInvoice.incGstCents)],
            ],
            accentRowIndexes: [(params.surchargesExGstCents ?? 0) > 0 ? 4 : 3],
          },
        },
      ],
    });

    let carrierPdf: Buffer | null = null;
    if (carrierDoc) {
      if (carrierDoc.docType === 'CARRIER_RCTI') {
        // Template B: RCTI for GST-registered carrier (Acceptance Test #2)
        carrierPdf = await buildBrandedPdf({
          documentTitle: 'Recipient Created Tax Invoice',
          subtitle: `${carrierDoc.docNumber} | ${formatAuDate(issueDate)} | AUD`,
          headerRef: `${carrierDoc.docNumber} | ${jobRef}`,
          logo: loadCloxLogoBuffer(),
          footerNote:
            'Payment will be released after the Protected Payment Hold ends. Do not issue your own tax invoice for this job.',
          sections: [
            {
              title: 'Parties',
              rows: [
                {
                  label: 'Issued by (recipient)',
                  value: `${settings.cloxLegalName} · ABN ${settings.cloxAbn}`,
                },
                { label: 'Supplier', value: carrier.legalName },
                { label: 'Supplier ABN', value: carrier.abn ?? '-' },
                ...(carrierAddress ? [{ label: 'Supplier address', value: carrierAddress }] : []),
              ],
            },
            {
              title: 'Details',
              rows: [
                { label: 'RCTI number', value: carrierDoc.docNumber },
                { label: 'Issue date', value: formatAuDate(issueDate) },
                { label: 'Job completion date', value: formatAuDate(jobCompletedAt) },
                { label: 'Job ID', value: jobRef },
                { label: 'Route', value: routeLabel },
                { label: 'Description', value: 'Freight service performed for Clox' },
                {
                  label: 'Agreement reference',
                  value: activeAcceptance
                    ? `Version ${activeAcceptance.agreementVersion} accepted ${formatAuDate(activeAcceptance.acceptedAt)}`
                    : '-',
                },
              ],
            },
            {
              title: 'Amounts (AUD)',
              table: {
                headers: ['Line', 'Amount'],
                rows: [
                  ['Freight service (ex-GST)', formatAudAmount(calc.carrierPayout.exGstCents)],
                  ['Total ex-GST', formatAudAmount(calc.carrierPayout.exGstCents)],
                  [`GST (${settings.gstPercent}%)`, formatAudAmount(calc.carrierPayout.gstCents)],
                  ['Total payable inc-GST', formatAudAmount(calc.carrierPayout.incGstCents)],
                ],
                accentRowIndexes: [3],
              },
            },
            {
              title: 'RCTI Declaration',
              paragraphs: [
                'This is a recipient created tax invoice issued under an agreement between the supplier and recipient. The supplier will not issue a tax invoice for these supplies.',
              ],
            },
          ],
        });
      } else {
        // Template C: Payment Statement for non-GST carrier (NO "Tax Invoice" or "RCTI" wording — Acceptance Test #3)
        carrierPdf = await buildBrandedPdf({
          documentTitle: 'Payment Statement',
          subtitle: `${carrierDoc.docNumber} | ${formatAuDate(issueDate)} | AUD`,
          headerRef: `${carrierDoc.docNumber} | ${jobRef}`,
          logo: loadCloxLogoBuffer(),
          footerNote: 'The supplier is not registered for GST at the date of this supply.',
          sections: [
            {
              title: 'Carrier details',
              rows: [
                { label: 'Legal name', value: carrier.legalName },
                { label: 'ABN', value: carrier.abn ?? '-' },
                ...(carrierAddress ? [{ label: 'Address', value: carrierAddress }] : []),
              ],
            },
            {
              title: 'Details',
              rows: [
                { label: 'Statement number', value: carrierDoc.docNumber },
                { label: 'Date', value: formatAuDate(issueDate) },
                { label: 'Job ID', value: jobRef },
                { label: 'Route', value: routeLabel },
                { label: 'Description', value: 'Freight service performed for Clox' },
              ],
            },
            {
              title: 'Amounts (AUD)',
              table: {
                headers: ['Line', 'Amount'],
                rows: [
                  ['Freight service (ex-GST)', formatAudAmount(calc.carrierPayout.exGstCents)],
                  ['GST', 'Not applicable (supplier not registered for GST)'],
                  ['Total payable', formatAudAmount(calc.carrierPayout.incGstCents)],
                ],
                accentRowIndexes: [2],
              },
            },
          ],
        });
      }
    } else if (payoutHeldForAdminReview) {
      await this.audit.recordPlatform({
        action: AuditAction.TAX_INVOICE_GENERATED,
        entityType: 'Job',
        entityId: job.id,
        metadata: {
          senderDocNumber: senderDoc.docNumber,
          carrierPayoutHeld: true,
          holdReason,
          carrierCompanyId: carrier.id,
        },
      });
    }

    return {
      senderInvoice: {
        id: senderDoc.id,
        docNumber: senderDoc.docNumber,
        docType: 'SENDER_TAX_INVOICE',
        amountExGstCents: senderDoc.amountExGstCents,
        gstCents: senderDoc.gstCents,
        amountIncGstCents: senderDoc.amountIncGstCents,
        pdfBuffer: senderPdf,
      },
      carrierDocument: carrierDoc && carrierPdf
        ? {
            id: carrierDoc.id,
            docNumber: carrierDoc.docNumber,
            docType: carrierDoc.docType as 'CARRIER_RCTI' | 'CARRIER_PAYMENT_STATEMENT',
            amountExGstCents: carrierDoc.amountExGstCents,
            gstCents: carrierDoc.gstCents,
            amountIncGstCents: carrierDoc.amountIncGstCents,
            pdfBuffer: carrierPdf,
          }
        : null,
      payoutHeldForAdminReview,
      holdReason,
    };
  }

  /**
   * Template D: Issue immutable Adjustment Notes for cancellations, price changes, or credits
   * after original documents have been issued (Spec §4.4, Acceptance Test #10).
   */
  async issueAdjustmentNotesForJob(params: {
    jobId: string;
    reason: string;
    /** Negative for cancellation/credit (e.g. -100_000 for full $1,000 cancellation). */
    deltaSenderExGstCents: number;
    deltaCarrierExGstCents: number;
    actorAdminId: string;
  }) {
    this.ensureDatabase();
    const settings = await this.loadCloxSettings();
    const originals = await this.prisma.financialDocument.findMany({
      where: {
        jobId: params.jobId,
        docType: {
          in: ['SENDER_TAX_INVOICE', 'CARRIER_RCTI', 'CARRIER_PAYMENT_STATEMENT'],
        },
      },
    });
    const origSender = originals.find((d) => d.docType === 'SENDER_TAX_INVOICE');
    const origCarrier = originals.find(
      (d) => d.docType === 'CARRIER_RCTI' || d.docType === 'CARRIER_PAYMENT_STATEMENT',
    );
    if (!origSender) {
      throw new NotFoundException('No original sender tax invoice found for this job');
    }

    const senderDeltaGst = settings.cloxGstRegistered
      ? Math.round((params.deltaSenderExGstCents * settings.gstPercent) / 100)
      : 0;
    const senderDeltaInc = params.deltaSenderExGstCents + senderDeltaGst;

    const carrierIsRcti = origCarrier?.docType === 'CARRIER_RCTI';
    const carrierDeltaGst =
      carrierIsRcti && settings.cloxGstRegistered
        ? Math.round((params.deltaCarrierExGstCents * settings.gstPercent) / 100)
        : 0;
    const carrierDeltaInc = params.deltaCarrierExGstCents + carrierDeltaGst;
    const issueDate = new Date();

    const { senderAdj, carrierAdj } = await this.prisma.$transaction(async (tx) => {
      const senderAdjNum = await this.nextDocumentNumberTx(
        tx,
        'SENDER_ADJUSTMENT_NOTE',
      );
      const createdSenderAdj = await tx.financialDocument.create({
        data: {
          docNumber: senderAdjNum,
          docType: 'SENDER_ADJUSTMENT_NOTE',
          jobId: params.jobId,
          tripId: origSender.tripId,
          companyId: origSender.companyId,
          recipientRole: 'SENDER',
          originalDocumentId: origSender.id,
          issueDate,
          amountExGstCents: params.deltaSenderExGstCents,
          gstCents: senderDeltaGst,
          amountIncGstCents: senderDeltaInc,
          currency: 'AUD',
          metadataJson: {
            originalDocNumber: origSender.docNumber,
            reason: params.reason,
            carrierLabel: MASKED_CARRIER_LABEL,
          },
        },
      });

      let createdCarrierAdj: typeof createdSenderAdj | null = null;
      if (origCarrier) {
        const adjType: FinancialDocType = carrierIsRcti
          ? 'CARRIER_RCAN'
          : 'CARRIER_CORRECTED_STATEMENT';
        const carrierAdjNum = await this.nextDocumentNumberTx(tx, adjType);
        createdCarrierAdj = await tx.financialDocument.create({
          data: {
            docNumber: carrierAdjNum,
            docType: adjType,
            jobId: params.jobId,
            tripId: origCarrier.tripId,
            companyId: origCarrier.companyId,
            recipientRole: 'CARRIER',
            originalDocumentId: origCarrier.id,
            issueDate,
            amountExGstCents: params.deltaCarrierExGstCents,
            gstCents: carrierDeltaGst,
            amountIncGstCents: carrierDeltaInc,
            currency: 'AUD',
            metadataJson: {
              originalDocNumber: origCarrier.docNumber,
              reason: params.reason,
            },
          },
        });
      }

      return { senderAdj: createdSenderAdj, carrierAdj: createdCarrierAdj };
    });

    await this.audit.recordPlatform({
      action: AuditAction.TAX_INVOICE_GENERATED,
      actorAdminId: params.actorAdminId,
      entityType: 'Job',
      entityId: params.jobId,
      metadata: {
        adjustmentReason: params.reason,
        senderAdjustmentDocNumber: senderAdj.docNumber,
        carrierAdjustmentDocNumber: carrierAdj?.docNumber ?? null,
      },
    });

    return { senderAdjustment: senderAdj, carrierAdjustment: carrierAdj };
  }

  async resolveUserCompanyId(userId: string): Promise<string | null> {
    this.ensureDatabase();
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { companyId: true },
    });
    return user?.companyId ?? null;
  }

  /** Role-scoped document listing (Spec §2: Sender sees only own SENDER docs; Carrier only own CARRIER docs; Admin sees all). */
  async listDocumentsForRole(params: {
    role: string;
    userId?: string;
    companyId?: string | null;
    jobId?: string;
  }) {
    this.ensureDatabase();
    const isSuperAdmin = params.role === 'SUPER_ADMIN';
    if (params.role === 'STATE_MASTER' || params.role === 'LOCAL_BDE') {
      throw new ForbiddenException(
        'National financial documents are restricted to Super Admin, Sender, or Carrier',
      );
    }
    const companyId =
      params.companyId ??
      (!isSuperAdmin && params.userId
        ? await this.resolveUserCompanyId(params.userId)
        : null);
    if (!isSuperAdmin && !companyId) {
      throw new ForbiddenException('Company context required to list financial documents');
    }

    const where: Prisma.FinancialDocumentWhereInput = {
      ...(params.jobId ? { jobId: params.jobId } : {}),
      ...(isSuperAdmin
        ? {}
        : params.role === 'SENDER'
          ? { companyId: companyId!, recipientRole: 'SENDER' }
          : { companyId: companyId!, recipientRole: 'CARRIER' }),
    };

    return this.prisma.financialDocument.findMany({
      where,
      orderBy: { issueDate: 'desc' },
      take: 200,
    });
  }
}
