import {
  applyGstCents,
  applyMarketModifiersIncGstCents,
  buildEstimateBreakdown,
  estimateRangeIncGstCents,
  isEstimateBreakdown,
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

  it('buildEstimateBreakdown matches PER_KM quote + modifiers + rate floor clamp', () => {
    const ute = resolveClassRates(
      'UTE',
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'UTE'),
      legacy,
    );
    // 100 km × $2.50 = $250 ex GST, +10% body loading = $275 ex GST -> $302.50 inc GST
    const bd = buildEstimateBreakdown({
      pricingModel: 'PER_KM',
      rates: ute,
      distanceKm: 100,
      billableHours: null,
      hourlyMinFloorHours: 4,
      globalHardFloorCents: legacy.perKmMinBaseCents,
      gstPercent: 10,
      bodyLoadingPct: 10,
      labourAddExGstCents: 0,
      rateFloorIncGstCents: 28_000,
    });
    expect(isEstimateBreakdown(bd)).toBe(true);
    expect(bd.baseSource).toBe('RATE');
    expect(bd.rawLineExGstCents).toBe(25_000);
    expect(bd.baseExGstCents).toBe(25_000);
    expect(bd.bodyLoadingExGstCents).toBe(2_500);
    expect(bd.modifiedMarketExGstCents).toBe(27_500);
    expect(bd.modifiedMarketIncGstCents).toBe(30_250);
    expect(bd.floorApplied).toBe(false);
    expect(bd.finalIncGstCents).toBe(30_250);
    expect(bd.finalExGstCents + bd.finalGstCents).toBe(bd.finalIncGstCents);
  });

  it('buildEstimateBreakdown captures class min base and hard floor lift on short trips', () => {
    const ute = resolveClassRates(
      'UTE',
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'UTE'),
      legacy,
    );
    const bd = buildEstimateBreakdown({
      pricingModel: 'PER_KM',
      rates: ute,
      distanceKm: 5,
      billableHours: null,
      hourlyMinFloorHours: 4,
      globalHardFloorCents: legacy.perKmMinBaseCents,
      gstPercent: 10,
      rateFloorIncGstCents: 9_900,
    });
    expect(bd.rawLineExGstCents).toBe(1_250);
    expect(bd.baseSource).toBe('CLASS_MIN_BASE');
    expect(bd.baseExGstCents).toBe(6_250); // 25 km × $2.50
    expect(bd.modifiedMarketIncGstCents).toBe(6_875);
    expect(bd.floorApplied).toBe(true);
    expect(bd.finalIncGstCents).toBe(9_900);
    expect(bd.finalExGstCents).toBe(9_000);
    expect(bd.finalGstCents).toBe(900);
  });

  it('buildEstimateBreakdown matches HOURLY with labour uplift + body loading', () => {
    const ute = resolveClassRates(
      'UTE',
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'UTE'),
      legacy,
    );
    const baseInc = quoteForModel({
      pricingModel: 'HOURLY',
      rates: ute,
      distanceKm: 20,
      billableHours: 5.5,
      hourlyMinFloorHours: 4,
      globalHardFloorCents: legacy.hourlyMinBaseCents,
      gstPercent: 10,
    });
    const expectedInc = applyMarketModifiersIncGstCents({
      baseIncGstCents: baseInc,
      gstPercent: 10,
      pricingModel: 'HOURLY',
      bodyLoadingPct: 15,
      labourAddExGstCents: 8_000,
    });
    const bd = buildEstimateBreakdown({
      pricingModel: 'HOURLY',
      rates: ute,
      distanceKm: 20,
      billableHours: 5.5,
      hourlyMinFloorHours: 4,
      globalHardFloorCents: legacy.hourlyMinBaseCents,
      gstPercent: 10,
      bodyLoadingPct: 15,
      labourAddExGstCents: 8_000,
      rateFloorIncGstCents: 40_000,
      routeDurationMinutes: 330,
      routeFatigueBreakMinutes: 15,
    });
    expect(bd.unit).toBe('hr');
    expect(bd.quantity).toBe(5.5);
    expect(bd.labourAddExGstCents).toBe(8_000);
    expect(bd.bodyLoadingPct).toBe(15);
    expect(bd.modifiedMarketIncGstCents).toBe(expectedInc);
    expect(bd.finalIncGstCents).toBe(expectedInc);
    expect(bd.routeFatigueBreakMinutes).toBe(15);
  });

  it('buildEstimateBreakdown handles GLOBAL_MIN_BASE, 0% GST, floor tie, null floor, and invalid inputs', () => {
    const ute = resolveClassRates(
      'UTE',
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'UTE'),
      legacy,
    );

    // GLOBAL_MIN_BASE > CLASS_MIN_BASE > RATE, with 0% GST and null floor
    const globalWins = buildEstimateBreakdown({
      pricingModel: 'PER_KM',
      rates: ute,
      distanceKm: 5,
      billableHours: null,
      hourlyMinFloorHours: 4,
      globalHardFloorCents: 10_000, // $100 > $62.50 class min > $12.50 rate
      gstPercent: 0,
      rateFloorIncGstCents: null,
    });
    expect(globalWins.baseSource).toBe('GLOBAL_MIN_BASE');
    expect(globalWins.baseExGstCents).toBe(10_000);
    expect(globalWins.finalGstCents).toBe(0);
    expect(globalWins.finalIncGstCents).toBe(10_000);
    expect(globalWins.floorApplied).toBe(false);
    expect(globalWins.rateFloorIncGstCents).toBeNull();

    // Exact tie between market estimate and hard rate floor -> floorApplied is false
    const tie = buildEstimateBreakdown({
      pricingModel: 'PER_KM',
      rates: ute,
      distanceKm: 100,
      billableHours: null,
      hourlyMinFloorHours: 4,
      globalHardFloorCents: legacy.perKmMinBaseCents,
      gstPercent: 10,
      rateFloorIncGstCents: 27_500,
    });
    expect(tie.modifiedMarketIncGstCents).toBe(27_500);
    expect(tie.floorApplied).toBe(false);
    expect(tie.finalIncGstCents).toBe(27_500);

    // Negative / NaN inputs safely clamped
    const safe = buildEstimateBreakdown({
      pricingModel: 'PER_KM',
      rates: ute,
      distanceKm: Number.NaN,
      billableHours: null,
      hourlyMinFloorHours: 4,
      globalHardFloorCents: legacy.perKmMinBaseCents,
      gstPercent: 10,
      bodyLoadingPct: -5,
      labourAddExGstCents: Number.NaN,
    });
    expect(safe.quantity).toBe(0);
    expect(safe.rawLineExGstCents).toBe(0);
    expect(safe.baseSource).toBe('CLASS_MIN_BASE');
    expect(safe.bodyLoadingPct).toBe(0);
    expect(safe.labourAddExGstCents).toBe(0);
    expect(Number.isFinite(safe.finalIncGstCents)).toBe(true);

    // Type guard rejects malformed values
    expect(isEstimateBreakdown(null)).toBe(false);
    expect(isEstimateBreakdown({})).toBe(false);
    expect(isEstimateBreakdown({ version: 2, pricingModel: 'PER_KM' })).toBe(false);
  });

  it('general freight per-km defaults progress monotonically without Rigid > Semi inversion', () => {
    const orderedCodes = [
      'UTE',
      'VAN_SWB',
      'VAN_MWB',
      'VAN',
      'RIGID_1_2T',
      'RIGID_3T',
      'RIGID_3_4T',
      'RIGID_4_6T',
      'RIGID_8_10T',
      'RIGID_12_14',
      'FLATBED',
      'SEMI',
      'BDOUBLE',
      'ROAD_TRAIN',
    ];
    const rates = orderedCodes.map((code) => {
      const row = DEFAULT_VEHICLE_CLASSES.find((c) => c.code === code);
      expect(row?.perKmRateCents).toBeDefined();
      return row!.perKmRateCents!;
    });
    for (let i = 1; i < rates.length; i += 1) {
      expect(rates[i]).toBeGreaterThanOrEqual(rates[i - 1]!);
    }
  });
});
