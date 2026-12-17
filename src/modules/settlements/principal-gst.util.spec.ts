import {
  allocateAdminPoolOnExGstMargin,
  calculatePrincipalSettlement,
} from './principal-gst.util';

describe('principal-gst.util (Spec §3 & Acceptance Tests #2, #3, #6)', () => {
  it('Worked Example 1: GST-registered carrier gets RCTI of $770 on $1,000 ex-GST at 70% (Acceptance Tests #2 & #6)', () => {
    const res = calculatePrincipalSettlement({
      freightExGstCents: 100_000, // $1,000.00
      carrierPercent: 70,
      gstPercent: 10,
      cloxGstRegistered: true,
      carrierGstRegistered: true,
    });

    expect(res.carrierDocumentType).toBe('RCTI');
    expect(res.senderInvoice).toEqual({
      exGstCents: 100_000,
      gstCents: 10_000,
      incGstCents: 110_000,
    });
    expect(res.carrierPayout).toEqual({
      exGstCents: 70_000,
      gstCents: 7_000,
      incGstCents: 77_000, // $770.00
    });
    expect(res.ledger).toEqual({
      protectedPaymentHoldCents: 110_000,
      carrierPayableCents: 77_000,
      cloxRevenueMarginExGstCents: 30_000, // $300.00
      gstCollectedCents: 10_000,
      gstCreditsOnRctiCents: 7_000,
      netGstPayableToAtoCents: 3_000, // $30.00
      cloxCashRetainedBeforeAtoCents: 33_000, // $330.00
      cloxCashAfterCarrierAndAtoCents: 30_000, // $300.00
    });
  });

  it('Worked Example 2: Unregistered carrier gets Payment Statement of $700 with $0 GST; Clox nets $300 after $100 ATO GST (Acceptance Tests #3 & #6)', () => {
    const res = calculatePrincipalSettlement({
      freightExGstCents: 100_000, // $1,000.00
      carrierPercent: 70,
      gstPercent: 10,
      cloxGstRegistered: true,
      carrierGstRegistered: false,
    });

    expect(res.carrierDocumentType).toBe('PAYMENT_STATEMENT');
    expect(res.senderInvoice).toEqual({
      exGstCents: 100_000,
      gstCents: 10_000,
      incGstCents: 110_000,
    });
    expect(res.carrierPayout).toEqual({
      exGstCents: 70_000,
      gstCents: 0,
      incGstCents: 70_000, // $700.00
    });
    expect(res.ledger).toEqual({
      protectedPaymentHoldCents: 110_000,
      carrierPayableCents: 70_000,
      cloxRevenueMarginExGstCents: 30_000, // $300.00
      gstCollectedCents: 10_000,
      gstCreditsOnRctiCents: 0,
      netGstPayableToAtoCents: 10_000, // $100.00
      cloxCashRetainedBeforeAtoCents: 40_000, // $400.00
      cloxCashAfterCarrierAndAtoCents: 30_000, // $300.00
    });
  });

  it('adds surcharges to ex-GST base before split by default (Spec §3)', () => {
    const res = calculatePrincipalSettlement({
      freightExGstCents: 100_000,
      surchargesExGstCents: 20_000, // $200.00 tail-lift/waiting
      carrierPercent: 70,
      carrierGstRegistered: true,
    });

    expect(res.senderInvoice).toEqual({
      exGstCents: 120_000,
      gstCents: 12_000,
      incGstCents: 132_000,
    });
    expect(res.carrierPayout).toEqual({
      exGstCents: 84_000, // 70% of $1,200
      gstCents: 8_400,
      incGstCents: 92_400,
    });
    expect(res.ledger.cloxCashAfterCarrierAndAtoCents).toBe(36_000);
  });

  it('supports 100%-carrier surcharges when includeSurchargesInSplit=false', () => {
    const res = calculatePrincipalSettlement({
      freightExGstCents: 100_000,
      surchargesExGstCents: 20_000,
      carrierPercent: 70,
      carrierGstRegistered: true,
      includeSurchargesInSplit: false,
    });

    expect(res.carrierPayout.exGstCents).toBe(90_000); // $700 + $200
    expect(res.ledger.cloxRevenueMarginExGstCents).toBe(30_000);
    expect(res.ledger.cloxCashAfterCarrierAndAtoCents).toBe(30_000);
  });

  it('rounds GST per document (not sum of line-rounded GST) on awkward cent amounts', () => {
    // 3333 + 3333 = 6666 ex-GST → 10% = 666.6 → rounds to 667 (vs 333+333=666 line-level)
    const res = calculatePrincipalSettlement({
      freightExGstCents: 3_333,
      surchargesExGstCents: 3_333,
      carrierPercent: 70,
      carrierGstRegistered: true,
    });

    expect(res.senderInvoice.exGstCents).toBe(6_666);
    expect(res.senderInvoice.gstCents).toBe(667);
    expect(res.senderInvoice.incGstCents).toBe(7_333);
    expect(res.ledger.cloxCashAfterCarrierAndAtoCents).toBe(
      res.ledger.cloxRevenueMarginExGstCents,
    );
  });

  it('allocates admin pool strictly on Clox ex-GST margin (never touching ATO GST)', () => {
    const alloc = allocateAdminPoolOnExGstMargin(30_000, {
      cloxSuperPercent: 50,
      cloxStatePercent: 30,
      cloxLocalPercent: 20,
    });
    expect(alloc).toEqual({
      superExGstCents: 15_000,
      stateExGstCents: 9_000,
      localExGstCents: 6_000,
    });
    expect(
      alloc.superExGstCents + alloc.stateExGstCents + alloc.localExGstCents,
    ).toBe(30_000);
  });
});
