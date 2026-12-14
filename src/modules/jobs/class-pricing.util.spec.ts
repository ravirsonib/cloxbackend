import {
  applyGstCents,
  applyMarketModifiersIncGstCents,
  estimateRangeIncGstCents,
  quoteForModel,
  quoteHourlyIncGstCents,
  quotePerKmIncGstCents,
  resolveClassRates,
} from './class-pricing.util';
import { DEFAULT_VEHICLE_CLASSES } from './job-pricing.util';

const legacy = {
  perKmRateCents: 250,
  hourlyRateCents: 8000,
  perKmMinBaseCents: 5000,
  hourlyMinBaseCents: 20000,
  hourlyMinFloorHours: 4,
  gstPercent: 10,
};

describe('class-pricing.util', () => {
  it('resolves UTE vs SEMI with different per-km rates and adds 10% GST', () => {
    const ute = resolveClassRates(
      'UTE',
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'UTE'),
      legacy,
    );
    const semi = resolveClassRates(
      'SEMI',
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'SEMI'),
      legacy,
    );
    expect(ute.perKmRateCents).toBe(250);
    expect(semi.perKmRateCents).toBe(450);
    // 100 km * $2.50 ex-GST = $250 ex-GST -> $275 inc-GST
    expect(quotePerKmIncGstCents(ute, 100, legacy.perKmMinBaseCents, 10)).toBe(27_500);
    expect(quotePerKmIncGstCents(ute, 100, legacy.perKmMinBaseCents)).toBeLessThan(
      quotePerKmIncGstCents(semi, 100, legacy.perKmMinBaseCents),
    );
  });

  it('hourly quote respects class rate, 4h floor hours, and adds 10% GST', () => {
    const ute = resolveClassRates(
      'UTE',
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'UTE'),
      legacy,
    );
    const q = quoteHourlyIncGstCents(ute, 4, legacy.hourlyMinBaseCents, 10);
    const expectedEx = Math.max(
      legacy.hourlyMinBaseCents,
      ute.hourlyMinBaseCents,
      4 * ute.hourlyRateCents,
    );
    expect(q).toBe(applyGstCents(expectedEx, 10));
  });

  it('falls back to PlatformSettings globals when class has no rates', () => {
    const rates = resolveClassRates(
      'CUSTOM',
      {
        code: 'CUSTOM',
        rank: 99,
        maxChargeableWeightKg: 1,
        maxLengthCm: 1,
        maxWidthCm: 1,
        maxHeightCm: 1,
        minLicenceClass: 'C',
      },
      legacy,
    );
    expect(rates.perKmRateCents).toBe(legacy.perKmRateCents);
    expect(rates.hourlyRateCents).toBe(legacy.hourlyRateCents);
    expect(rates.usedLegacyFallback).toBe(true);
  });

  it('estimate range uses the selected class market guidance min–max (inc GST)', () => {
    const range = estimateRangeIncGstCents({
      pricingModel: 'PER_KM',
      pricingClass: 'UTE',
      classes: DEFAULT_VEHICLE_CLASSES,
      legacy,
      distanceKm: 100,
      billableHours: null,
    });
    // UTE guidance: $2.00–$3.00/km ex-GST -> $220–$330 inc-GST for 100 km
    expect(range.maxClassCode).toBe('UTE');
    expect(range.minIncGstCents).toBe(22_000);
    expect(range.maxIncGstCents).toBe(33_000);
  });

  it('quoteForModel PER_KM uses distance × class rate + GST', () => {
    const rates = resolveClassRates(
      'VAN',
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'VAN'),
      legacy,
    );
    const q = quoteForModel({
      pricingModel: 'PER_KM',
      rates,
      distanceKm: 40,
      billableHours: null,
      hourlyMinFloorHours: 4,
      globalHardFloorCents: legacy.perKmMinBaseCents,
      gstPercent: 10,
    });
    const expectedEx = Math.max(legacy.perKmMinBaseCents, rates.perKmMinBaseCents, 40 * 340);
    expect(q).toBe(applyGstCents(expectedEx, 10));
  });

  it('uses 25 km minimum distance on short PER_KM trips (aligned with Rate Floor)', () => {
    const ute = resolveClassRates(
      'UTE',
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'UTE'),
      legacy,
    );
    expect(ute.perKmMinBaseCents).toBe(250 * 25);
    const range = estimateRangeIncGstCents({
      pricingModel: 'PER_KM',
      pricingClass: 'UTE',
      classes: DEFAULT_VEHICLE_CLASSES,
      legacy,
      distanceKm: 5,
      billableHours: null,
    });
    expect(range.minIncGstCents).toBe(applyGstCents(200 * 25, 10));
    expect(range.maxIncGstCents).toBe(applyGstCents(300 * 25, 10));
  });

  it('applyMarketModifiersIncGstCents applies body loading and HOURLY labour uplift', () => {
    // $200 ex GST ($220 inc GST) + 12.5% DG -> $225 ex GST -> $247.50 inc GST
    expect(
      applyMarketModifiersIncGstCents({
        baseIncGstCents: 22_000,
        gstPercent: 10,
        pricingModel: 'PER_KM',
        bodyLoadingPct: 12.5,
        labourAddExGstCents: 5000, // ignored for PER_KM
      }),
    ).toBe(24_750);

    // $340 ex GST ($374 inc GST) + $137.60 Sunday labour + 20% REEFER -> $573.12 ex GST -> $630.43 inc GST
    const expectedEx = Math.round((34_000 + 13_760) * 1.2);
    expect(
      applyMarketModifiersIncGstCents({
        baseIncGstCents: 37_400,
        gstPercent: 10,
        pricingModel: 'HOURLY',
        bodyLoadingPct: 20,
        labourAddExGstCents: 13_760,
      }),
    ).toBe(applyGstCents(expectedEx, 10));
  });
});
