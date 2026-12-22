/**
 * Effective proposal-base floor (gross inc GST) for board + bid submit.
 *
 * When a published RateFloorService hard floor exists, it is the sole reject
 * authority so carriers can bid competitively below the market estimate down
 * to the VIC/WA cost-recovery floor (never inflated by market midpoint quotes).
 * Falls back to discounted rescue estimate / global floor only when no
 * published hard floor is present.
 */
export function resolveProposalMinBaseCents(params: {
  globalFloorCents: number;
  /** @deprecated Market midpoint is guidance only — ignored for floor enforcement. */
  classQuoteIncGstCents?: number | null;
  hardFloorIncGstCents: number | null | undefined;
  estimateIncGstCents: number | null | undefined;
  rescueDiscountPercent: number | null | undefined;
}): number {
  const hardFloor = params.hardFloorIncGstCents;
  if (hardFloor != null && Number.isFinite(hardFloor) && hardFloor > 0) {
    return Math.trunc(hardFloor);
  }

  const discount = Math.max(0, Math.trunc(params.rescueDiscountPercent ?? 0) || 0);
  const estimate = params.estimateIncGstCents;
  if (
    discount > 0 &&
    estimate != null &&
    Number.isFinite(estimate) &&
    estimate > 0
  ) {
    return Math.round((Math.trunc(estimate) * (100 - discount)) / 100);
  }

  return Math.max(0, Math.trunc(params.globalFloorCents) || 0);
}
