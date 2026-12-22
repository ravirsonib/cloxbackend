import { resolveProposalMinBaseCents } from './proposal-min-base.util';

describe('resolveProposalMinBaseCents', () => {
  it('uses published hard floor directly and does not inflate to market midpoint classQuote', () => {
    expect(
      resolveProposalMinBaseCents({
        globalFloorCents: 20_000,
        classQuoteIncGstCents: 1_894_320,
        hardFloorIncGstCents: 442_008,
        estimateIncGstCents: 1_894_320,
        rescueDiscountPercent: null,
      }),
    ).toBe(442_008);
  });

  it('keeps published hard floor even when legacy global floor is higher (e.g. override/backhaul)', () => {
    expect(
      resolveProposalMinBaseCents({
        globalFloorCents: 20_000,
        classQuoteIncGstCents: 50_000,
        hardFloorIncGstCents: 12_000,
        estimateIncGstCents: 10_000,
        rescueDiscountPercent: 10,
      }),
    ).toBe(12_000);
  });

  it('raises to hard floor when market estimate is below floor', () => {
    expect(
      resolveProposalMinBaseCents({
        globalFloorCents: 20_000,
        classQuoteIncGstCents: 50_000,
        hardFloorIncGstCents: 80_000,
        estimateIncGstCents: 50_000,
        rescueDiscountPercent: 0,
      }),
    ).toBe(80_000);
  });

  it('falls back to discounted estimate on rescue when no published hard floor exists', () => {
    expect(
      resolveProposalMinBaseCents({
        globalFloorCents: 20_000,
        classQuoteIncGstCents: 100_000,
        hardFloorIncGstCents: null,
        estimateIncGstCents: 10_000,
        rescueDiscountPercent: 10,
      }),
    ).toBe(9_000);
  });

  it('falls back to global floor (not market midpoint) when no published hard floor exists', () => {
    expect(
      resolveProposalMinBaseCents({
        globalFloorCents: 20_000,
        classQuoteIncGstCents: 100_000,
        hardFloorIncGstCents: null,
        estimateIncGstCents: 100_000,
        rescueDiscountPercent: null,
      }),
    ).toBe(20_000);
  });
});
