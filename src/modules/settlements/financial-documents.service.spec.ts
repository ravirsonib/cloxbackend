import * as brandedPdfUtil from '../trips/branded-pdf.util';
import {
  FinancialDocumentsService,
  formatSequentialDocNumber,
} from './financial-documents.service';
import { MASKED_CARRIER_LABEL } from '../../shared/masking.util';

describe('FinancialDocumentsService (Spec §4, §5 & Acceptance Tests #1-4, #9-10, #14)', () => {
  const makeMocks = (opts?: {
    carrierGstRegistered?: boolean;
    carrierHasAcceptedRcti?: boolean;
    cloxGstRegistered?: boolean;
    activeTemplateVersion?: number;
  }) => {
    const sequences: Record<string, number> = {};
    const createdDocs: Array<Record<string, unknown>> = [];

    const tx = {
      documentSequence: {
        upsert: jest.fn(async ({ where }: { where: { docType: string } }) => {
          sequences[where.docType] = (sequences[where.docType] ?? 0) + 1;
          return {
            docType: where.docType,
            lastNumber: sequences[where.docType],
          };
        }),
      },
      financialDocument: {
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `doc-${createdDocs.length + 1}`, ...data };
          createdDocs.push(row);
          return row;
        }),
      },
      rctiAgreementTemplate: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: `tpl-${data.version}`,
          ...data,
        })),
      },
    };

    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      $transaction: jest.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
      platformSettings: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'default',
          cloxLegalName: 'Achieve Global Enterprises Pty Ltd, trading as Clox',
          cloxAbn: '48 626 269 387',
          cloxGstRegistered: opts?.cloxGstRegistered ?? true,
          cloxAddress: '100 Collins St, Melbourne VIC 3000',
          cloxInvoiceEmail: 'accounts@clox.com.au',
          cloxGoverningState: 'Victoria',
          gstPercent: 10,
          surchargesIncludedInSplit: true,
        }),
      },
      rctiAgreementTemplate: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'tpl-active',
          version: opts?.activeTemplateVersion ?? 1,
          title: 'RECIPIENT CREATED TAX INVOICE (RCTI) AGREEMENT',
          bodyText: 'Parties\nRecipient: Clox (ABN [Clox ABN])\nSupplier: [Carrier legal name] (ABN [Carrier ABN])',
          isActive: true,
          isMandatory: true,
        }),
      },
      rctiAgreementAcceptance: {
        findFirst: jest.fn().mockResolvedValue(
          opts?.carrierHasAcceptedRcti === false
            ? null
            : {
                id: 'acc-1',
                companyId: 'carrier-1',
                agreementVersion: opts?.activeTemplateVersion ?? 1,
                acceptedAt: new Date('2026-12-01T00:00:00.000Z'),
                endedAt: null,
              },
        ),
      },
      job: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          refCode: 'CLX-1042',
          senderCompanyId: 'sender-1',
          stops: [
            { sequence: 1, suburb: 'Dandenong' },
            { sequence: 2, suburb: 'Geelong' },
          ],
          senderCompany: {
            id: 'sender-1',
            legalName: 'Melbourne Widgets Pty Ltd',
            invoiceLegalName: 'Melbourne Widgets Pty Ltd',
            abn: '51824753556',
            invoiceAddressLine1: '1 Factory Rd',
            invoiceSuburb: 'Dandenong',
            invoiceState: 'VIC',
            invoicePostcode: '3175',
          },
          assignment: {
            carrierCompany: {
              id: 'carrier-1',
              legalName: 'Secret Carrier Haulage Pty Ltd',
              abn: '48626269387',
              abrStatus: 'VERIFIED',
              gstRegistered: opts?.carrierGstRegistered ?? true,
              gstEffectiveFrom:
                opts?.carrierGstRegistered === false
                  ? null
                  : new Date('2020-07-01T00:00:00.000Z'),
              gstEffectiveTo: null,
              invoiceAddressLine1: '5 Depot Way',
              invoiceSuburb: 'Laverton',
              invoiceState: 'VIC',
              invoicePostcode: '3028',
            },
          },
        }),
      },
      financialDocument: {
        findMany: jest.fn(async () => createdDocs),
      },
    };

    const audit = {
      recordPlatform: jest.fn().mockResolvedValue(undefined),
    };

    const service = new FinancialDocumentsService(prisma as never, audit as never);
    return { service, prisma, tx, audit, createdDocs };
  };

  it('Acceptance Tests #1, #2 & #14: GST-registered carrier with accepted RCTI gets CLX-RCTI-000001 ($770) and sender invoice masks carrier', async () => {
    const pdfSpy = jest.spyOn(brandedPdfUtil, 'buildBrandedPdf');
    const { service } = makeMocks({
      carrierGstRegistered: true,
      carrierHasAcceptedRcti: true,
    });

    const res = await service.issueJobCompletionDocuments({
      jobId: 'job-1',
      freightExGstCents: 100_000, // $1,000 ex-GST
      carrierPercent: 70,
    });

    expect(res.payoutHeldForAdminReview).toBe(false);
    expect(res.senderInvoice.docNumber).toBe('CLX-INV-000001');
    expect(res.senderInvoice.amountIncGstCents).toBe(110_000);
    expect(res.senderInvoice.pdfBuffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    // Acceptance Test #1: Sender Tax Invoice never contains carrier name or ABN
    const senderPdfPayload = JSON.stringify(pdfSpy.mock.calls[0]?.[0] ?? {});
    expect(senderPdfPayload).toContain(MASKED_CARRIER_LABEL);
    expect(senderPdfPayload).not.toContain('Secret Carrier Haulage');
    expect(senderPdfPayload).not.toContain('48626269387');

    // Acceptance Test #2: GST-registered carrier gets RCTI of $770
    expect(res.carrierDocument).not.toBeNull();
    expect(res.carrierDocument!.docType).toBe('CARRIER_RCTI');
    expect(res.carrierDocument!.docNumber).toBe('CLX-RCTI-000001');
    expect(res.carrierDocument!.amountExGstCents).toBe(70_000);
    expect(res.carrierDocument!.gstCents).toBe(7_000);
    expect(res.carrierDocument!.amountIncGstCents).toBe(77_000);
    expect(res.carrierDocument!.pdfBuffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    const rctiPdfPayload = JSON.stringify(pdfSpy.mock.calls[1]?.[0] ?? {});
    expect(rctiPdfPayload).toContain('Recipient Created Tax Invoice');
    expect(rctiPdfPayload).toContain('$770.00');
    pdfSpy.mockRestore();
  });

  it('Acceptance Test #3: Unregistered carrier gets CLX-PAY-000001 ($700, $0 GST, NO Tax Invoice / RCTI wording)', async () => {
    const pdfSpy = jest.spyOn(brandedPdfUtil, 'buildBrandedPdf');
    const { service } = makeMocks({
      carrierGstRegistered: false,
      carrierHasAcceptedRcti: false,
    });

    const res = await service.issueJobCompletionDocuments({
      jobId: 'job-1',
      freightExGstCents: 100_000,
      carrierPercent: 70,
    });

    expect(res.payoutHeldForAdminReview).toBe(false);
    expect(res.carrierDocument).not.toBeNull();
    expect(res.carrierDocument!.docType).toBe('CARRIER_PAYMENT_STATEMENT');
    expect(res.carrierDocument!.docNumber).toBe('CLX-PAY-000001');
    expect(res.carrierDocument!.gstCents).toBe(0);
    expect(res.carrierDocument!.amountIncGstCents).toBe(70_000);
    const payStmtPayload = JSON.stringify(pdfSpy.mock.calls[1]?.[0] ?? {});
    expect(payStmtPayload).toContain('Payment Statement');
    expect(payStmtPayload).toContain('Not applicable (supplier not registered for GST)');
    expect(payStmtPayload).not.toContain('Tax Invoice');
    expect(payStmtPayload).not.toContain('RCTI');
    pdfSpy.mockRestore();
  });

  it('Acceptance Test #4: GST-registered carrier without accepted RCTI agreement gets NO RCTI and payout is held & flagged', async () => {
    const { service, audit } = makeMocks({
      carrierGstRegistered: true,
      carrierHasAcceptedRcti: false,
    });

    const res = await service.issueJobCompletionDocuments({
      jobId: 'job-1',
      freightExGstCents: 100_000,
      carrierPercent: 70,
    });

    expect(res.carrierDocument).toBeNull();
    expect(res.payoutHeldForAdminReview).toBe(true);
    expect(res.holdReason).toContain('not accepted the current RCTI agreement');
    expect(audit.recordPlatform).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ carrierPayoutHeld: true }),
      }),
    );
  });

  it('Acceptance Test #9: Publishing a new RCTI version bumps version and leaves prior acceptances untouched', async () => {
    const { service, tx } = makeMocks({ activeTemplateVersion: 1 });
    const next = await service.publishNewRctiTemplateVersion({
      bodyText: 'Updated RCTI terms v2...',
      actorAdminId: 'admin-1',
    });

    expect(next.version).toBe(2);
    expect(tx.rctiAgreementTemplate.updateMany).toHaveBeenCalledWith({
      where: { isActive: true },
      data: { isActive: false },
    });
  });

  it('Acceptance Test #10 & #14: Post-invoice cancellation produces sequential CLX-ADJ-000001 and CLX-RCAN-000001', async () => {
    const { service } = makeMocks({
      carrierGstRegistered: true,
      carrierHasAcceptedRcti: true,
    });

    await service.issueJobCompletionDocuments({
      jobId: 'job-1',
      freightExGstCents: 100_000,
      carrierPercent: 70,
    });

    const adj = await service.issueAdjustmentNotesForJob({
      jobId: 'job-1',
      reason: 'Full cancellation credit',
      deltaSenderExGstCents: -100_000,
      deltaCarrierExGstCents: -70_000,
      actorAdminId: 'admin-1',
    });

    expect(adj.senderAdjustment.docNumber).toBe('CLX-ADJ-000001');
    expect(adj.senderAdjustment.amountExGstCents).toBe(-100_000);
    expect(adj.senderAdjustment.gstCents).toBe(-10_000);
    expect(adj.senderAdjustment.amountIncGstCents).toBe(-110_000);

    expect(adj.carrierAdjustment).not.toBeNull();
    expect(adj.carrierAdjustment!.docNumber).toBe('CLX-RCAN-000001');
    expect(adj.carrierAdjustment!.amountExGstCents).toBe(-70_000);
    expect(adj.carrierAdjustment!.gstCents).toBe(-7_000);
    expect(adj.carrierAdjustment!.amountIncGstCents).toBe(-77_000);
  });

  it('formats zero-padded 6-digit sequential numbers with no gaps', () => {
    expect(formatSequentialDocNumber('SENDER_TAX_INVOICE', 1)).toBe('CLX-INV-000001');
    expect(formatSequentialDocNumber('CARRIER_RCTI', 42)).toBe('CLX-RCTI-000042');
    expect(formatSequentialDocNumber('CARRIER_PAYMENT_STATEMENT', 7)).toBe('CLX-PAY-000007');
  });
});
