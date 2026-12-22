/**
 * Default RCTI Agreement Template (Clox Invoicing, GST & Reporting Spec §5).
 * Editable by Super Admin and versioned in `RctiAgreementTemplate`.
 */

export const DEFAULT_RCTI_AGREEMENT_TITLE =
  'RECIPIENT CREATED TAX INVOICE (RCTI) AGREEMENT';

export const DEFAULT_RCTI_AGREEMENT_BODY = `Parties
Recipient: Achieve Global Enterprises Pty Ltd (ABN [Clox ABN]) trading as Clox (Clox)
Supplier: [Carrier legal name] (ABN [Carrier ABN]) (Carrier)

1. Background
1.1 Clox operates an online platform through which senders book freight services.
1.2 The Carrier supplies freight services to Clox through the platform (the Supplies).
1.3 The parties wish to agree that Clox may issue recipient created tax invoices for the Supplies.

2. Definitions
GST, tax invoice, taxable supply and adjustment note have the meanings given in the A New Tax System (Goods and Services Tax) Act 1999 (Cth). RCTI means a recipient created tax invoice. Determination means the Commissioner of Taxation's determination about classes of recipient created tax invoices in force from time to time.

3. Issue of RCTIs
3.1 This agreement applies to the Supplies, being freight services the Carrier performs for Clox through the platform.
3.2 Clox may issue RCTIs for the Supplies.
3.3 The Carrier will not issue tax invoices for the Supplies.
3.4 This agreement is current and effective when each RCTI is issued.

4. GST registration
4.1 The Carrier confirms it is registered for GST when it enters into this agreement. The Carrier will tell Clox immediately if it stops being registered.
4.2 Clox confirms it is registered for GST when it enters into this agreement. Clox will tell the Carrier if it stops being registered.
4.3 Clox may stop issuing RCTIs if the Carrier is not registered for GST or Clox cannot confirm its registration. In that case Clox will issue a payment statement without GST instead.

5. Contents and timing of RCTIs
5.1 Each RCTI will: be clearly marked "Recipient Created Tax Invoice"; show the Carrier's name and ABN; show Clox's name and ABN; identify the job and describe the Supplies; show the date of issue; and show the amount payable ex-GST, the GST and the total inc-GST.
5.2 Clox will issue each RCTI, or a copy, to the Carrier within 28 days of the date the job is completed or the date the value of the Supply is determined, whichever is later. Clox will keep the original or a copy.
5.3 The Carrier's rates are agreed ex-GST. GST is added at the rate that applies at the time of the Supply.

6. Adjustments
6.1 If there is an adjustment to a Supply (for example a cancellation, price change or credit), Clox will issue an adjustment note, or a copy, to the Carrier within 28 days of the adjustment, and will keep the original or a copy.

7. Payment
7.1 Clox will pay the amount shown on each RCTI to the Carrier in line with the Clox carrier terms, including any Protected Payment Hold that applies.
7.2 Clox may deduct amounts the Carrier owes Clox under the Clox carrier terms, and will show any deduction on the statement.

8. Errors and disputes
8.1 The Carrier must tell Clox within 14 days of receiving an RCTI if it believes the RCTI is wrong. Clox will review it and issue a corrected RCTI or adjustment note where appropriate.
8.2 Each party will reasonably comply with its obligations under the taxation laws and will give the other any information needed to do so.

9. Term and ending this agreement
9.1 This agreement starts when the Carrier accepts it and continues until ended by either party.
9.2 Either party may end this agreement by giving 14 days' written notice. It ends automatically if the Carrier stops being registered for GST.
9.3 Ending this agreement does not affect RCTIs already issued or Supplies already made.

10. General
10.1 Notices may be given through the platform or by email to the address on the Carrier's account.
10.2 Clox may update this agreement to comply with the Determination or other law. It will give the Carrier notice, and the updated agreement applies from the date the Carrier accepts it.
10.3 This agreement is governed by the laws of [State], Australia.`;

export function renderRctiAgreementText(
  templateBody: string,
  vars: {
    cloxAbn: string;
    carrierLegalName: string;
    carrierAbn: string;
    governingState: string;
  },
): string {
  return templateBody
    .replace(/\[Clox ABN\]/g, vars.cloxAbn)
    .replace(/\[Carrier legal name\]/g, vars.carrierLegalName)
    .replace(/\[Carrier ABN\]/g, vars.carrierAbn)
    .replace(/\[State\]/g, vars.governingState);
}

/** Spec §4: All dates on financial documents shown as DD/MM/YYYY. */
export function formatAuDate(date: Date | string): string {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '-';
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

/** Format integer AUD cents as `A$1,000.00` (handles negative adjustment amounts cleanly). */
export function formatAudAmount(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents) / 100;
  return `${sign}A$${abs.toLocaleString('en-AU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
