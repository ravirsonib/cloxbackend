/**
 * Single choke-point for Principal-model ex-GST split & Australian GST calculations
 * (Clox Invoicing, GST & Reporting Spec §1, §3, §8).
 *
 * Rules enforced:
 * 1. Carrier rates are always stored ex-GST; the 70/30 (or configured %) split applies to ex-GST.
 * 2. GST is rounded to the cent PER DOCUMENT (never sum of line-level rounded GST).
 * 3. GST-registered carrier → RCTI (carrier ex-GST + 10% GST).
 *    Unregistered carrier   → Payment Statement (carrier ex-GST + $0 GST).
 * 4. Clox's cash left after paying carrier & ATO equals Clox's ex-GST margin in BOTH cases.
 */

import {
  CARRIER_PERCENT_DEFAULT,
  type CloxPoolPercents,
} from './revenue-split.types';

export type MoneyTripleCents = {
  exGstCents: number;
  gstCents: number;
  incGstCents: number;
};

export type PrincipalSettlementInput = {
  /** Base freight amount ex-GST in integer cents AUD. */
  freightExGstCents: number;
  /** Itemised surcharges total ex-GST in integer cents AUD (default 0). */
  surchargesExGstCents?: number;
  /** Carrier share % of ex-GST (default 70). */
  carrierPercent?: number;
  /** Platform GST rate % (default 10.0). */
  gstPercent?: number;
  /** Whether Clox itself is GST-registered in settings (default true). */
  cloxGstRegistered?: boolean;
  /** Whether carrier was GST-registered on the job completion date (ABR check). */
  carrierGstRegistered: boolean;
  /**
   * Spec §3: Surcharges are added to the ex-GST base before the split (default true).
   * Configurable via PlatformSettings so 100%-carrier surcharges remain selectable if needed.
   */
  includeSurchargesInSplit?: boolean;
};

export type PrincipalSettlementBreakdown = {
  senderInvoice: MoneyTripleCents;
  carrierPayout: MoneyTripleCents;
  carrierDocumentType: 'RCTI' | 'PAYMENT_STATEMENT';
  /** Separate ledger buckets (Spec §8) */
  ledger: {
    protectedPaymentHoldCents: number;
    carrierPayableCents: number;
    cloxRevenueMarginExGstCents: number;
    gstCollectedCents: number;
    gstCreditsOnRctiCents: number;
    netGstPayableToAtoCents: number;
    cloxCashRetainedBeforeAtoCents: number;
    cloxCashAfterCarrierAndAtoCents: number;
  };
};

/** Round GST to the nearest cent at document level (Spec §3). */
export function calculateDocumentGstCents(
  exGstCents: number,
  gstPercent: number,
  isTaxable: boolean,
): number {
  if (!isTaxable || exGstCents === 0 || gstPercent <= 0) return 0;
  return Math.round((exGstCents * gstPercent) / 100);
}

/**
 * Compute full Principal-model sender invoice, carrier payout (RCTI or Payment Statement),
 * and Clox double-entry ledger buckets in integer AUD cents.
 */
export function calculatePrincipalSettlement(
  input: PrincipalSettlementInput,
): PrincipalSettlementBreakdown {
  const freightEx = Math.round(input.freightExGstCents);
  const surchargesEx = Math.round(input.surchargesExGstCents ?? 0);
  const carrierPercent = input.carrierPercent ?? CARRIER_PERCENT_DEFAULT;
  const gstPercent = input.gstPercent ?? 10;
  const cloxGstRegistered = input.cloxGstRegistered ?? true;
  const includeSurchargesInSplit = input.includeSurchargesInSplit ?? true;

  if (freightEx < 0 || surchargesEx < 0) {
    throw new Error('Freight and surcharge ex-GST amounts must be non-negative');
  }
  if (carrierPercent < 0 || carrierPercent > 100) {
    throw new Error('Carrier percent must be between 0 and 100');
  }

  // 1. Sender Tax Invoice (document-level GST rounding)
  const senderExGstCents = freightEx + surchargesEx;
  const senderGstCents = calculateDocumentGstCents(
    senderExGstCents,
    gstPercent,
    cloxGstRegistered,
  );
  const senderIncGstCents = senderExGstCents + senderGstCents;

  // 2. Carrier Payout (ex-GST split; GST added only if BOTH Clox & carrier are GST-registered)
  const carrierExGstCents = includeSurchargesInSplit
    ? Math.round((senderExGstCents * carrierPercent) / 100)
    : Math.round((freightEx * carrierPercent) / 100) + surchargesEx;

  const carrierIsTaxable = cloxGstRegistered && input.carrierGstRegistered;
  const carrierGstCents = calculateDocumentGstCents(
    carrierExGstCents,
    gstPercent,
    carrierIsTaxable,
  );
  const carrierIncGstCents = carrierExGstCents + carrierGstCents;
  const carrierDocumentType: 'RCTI' | 'PAYMENT_STATEMENT' = carrierIsTaxable
    ? 'RCTI'
    : 'PAYMENT_STATEMENT';

  // 3. Clox Ledger Buckets (Spec §3 & §8)
  const cloxRevenueMarginExGstCents = senderExGstCents - carrierExGstCents;
  const gstCollectedCents = senderGstCents;
  const gstCreditsOnRctiCents = carrierGstCents;
  const netGstPayableToAtoCents = gstCollectedCents - gstCreditsOnRctiCents;
  const cloxCashRetainedBeforeAtoCents = senderIncGstCents - carrierIncGstCents;
  const cloxCashAfterCarrierAndAtoCents =
    cloxCashRetainedBeforeAtoCents - netGstPayableToAtoCents;

  return {
    senderInvoice: {
      exGstCents: senderExGstCents,
      gstCents: senderGstCents,
      incGstCents: senderIncGstCents,
    },
    carrierPayout: {
      exGstCents: carrierExGstCents,
      gstCents: carrierGstCents,
      incGstCents: carrierIncGstCents,
    },
    carrierDocumentType,
    ledger: {
      protectedPaymentHoldCents: senderIncGstCents,
      carrierPayableCents: carrierIncGstCents,
      cloxRevenueMarginExGstCents,
      gstCollectedCents,
      gstCreditsOnRctiCents,
      netGstPayableToAtoCents,
      cloxCashRetainedBeforeAtoCents,
      cloxCashAfterCarrierAndAtoCents,
    },
  };
}

/**
 * Allocate Clox's ex-GST margin across Super / State / Local admin seats.
 * Guarantees ATO GST is never distributed as admin commissions.
 */
export function allocateAdminPoolOnExGstMargin(
  cloxMarginExGstCents: number,
  pool: CloxPoolPercents,
): { superExGstCents: number; stateExGstCents: number; localExGstCents: number } {
  const superExGstCents = Math.round(
    (cloxMarginExGstCents * pool.cloxSuperPercent) / 100,
  );
  const stateExGstCents = Math.round(
    (cloxMarginExGstCents * pool.cloxStatePercent) / 100,
  );
  const localExGstCents =
    cloxMarginExGstCents - superExGstCents - stateExGstCents;
  return { superExGstCents, stateExGstCents, localExGstCents };
}
