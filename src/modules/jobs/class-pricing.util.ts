import type { VehicleClassSpec } from './job-pricing.util';
import { DEFAULT_VEHICLE_CLASSES } from './job-pricing.util';

/** Legacy PlatformSettings globals used when a class has no rate card yet. */
export type LegacyPlatformRateFallback = {
  perKmRateCents: number;
  hourlyRateCents: number;
  perKmMinBaseCents: number;
  hourlyMinBaseCents: number;
  hourlyMinFloorHours: number;
  gstPercent: number;
};

export type ResolvedClassRates = {
  classCode: string;
  perKmRateCents: number;
  hourlyRateCents: number;
  perKmMinBaseCents: number;
  hourlyMinBaseCents: number;
  perKmGuidanceMinCents: number | null;
  perKmGuidanceMaxCents: number | null;
  hourlyGuidanceMinCents: number | null;
  hourlyGuidanceMaxCents: number | null;
  usedLegacyFallback: boolean;
};

function defaultForCode(code: string): VehicleClassSpec | undefined {
  return DEFAULT_VEHICLE_CLASSES.find((c) => c.code === code);
}

/** Resolve Ops rates for a vehicle class, falling back to PlatformSettings globals. */
export function resolveClassRates(
  classCode: string | null | undefined,
  classRow: VehicleClassSpec | null | undefined,
  legacy: LegacyPlatformRateFallback,
): ResolvedClassRates {
  const code = classCode?.trim() || classRow?.code || 'UTE';
  const seeded = defaultForCode(code);
  const perKmRate =
    classRow?.perKmRateCents ?? seeded?.perKmRateCents ?? legacy.perKmRateCents;
  const hourlyRate =
    classRow?.hourlyRateCents ?? seeded?.hourlyRateCents ?? legacy.hourlyRateCents;
  const usedLegacyFallback =
    classRow?.perKmRateCents == null &&
    classRow?.hourlyRateCents == null &&
    seeded?.perKmRateCents == null;

  return {
    classCode: code,
    perKmRateCents: perKmRate,
    hourlyRateCents: hourlyRate,
    perKmMinBaseCents:
      classRow?.perKmMinBaseCents ??
      seeded?.perKmMinBaseCents ??
      legacy.perKmMinBaseCents,
    hourlyMinBaseCents:
      classRow?.hourlyMinBaseCents ??
      seeded?.hourlyMinBaseCents ??
      legacy.hourlyMinBaseCents,
    perKmGuidanceMinCents:
      classRow?.perKmGuidanceMinCents ?? seeded?.perKmGuidanceMinCents ?? null,
    perKmGuidanceMaxCents:
      classRow?.perKmGuidanceMaxCents ?? seeded?.perKmGuidanceMaxCents ?? null,
    hourlyGuidanceMinCents:
      classRow?.hourlyGuidanceMinCents ?? seeded?.hourlyGuidanceMinCents ?? null,
    hourlyGuidanceMaxCents:
      classRow?.hourlyGuidanceMaxCents ?? seeded?.hourlyGuidanceMaxCents ?? null,
    usedLegacyFallback,
  };
}

export function applyGstCents(exGstCents: number, gstPercent: number = 10): number {
  const rate = Number.isFinite(gstPercent) && gstPercent > 0 ? gstPercent : 0;
  return Math.round(Math.max(0, exGstCents) * (1 + rate / 100));
}

/**
 * Apply Rate Floor modifiers (HOURLY after-hours/weekend labour uplift + specialised body loading %)
 * to a market estimate / guidance bound so toggling DG, Reefer, Tail-lift, Tanker, Mezzanine, or
 * Sunday/night pickup visibly updates the sender's market price guide as well as the hard floor.
 */
export function applyMarketModifiersIncGstCents(params: {
  baseIncGstCents: number;
  gstPercent: number;
  pricingModel: 'PER_KM' | 'HOURLY';
  bodyLoadingPct?: number | null;
  labourAddExGstCents?: number | null;
}): number {
  const bodyPct =
    params.bodyLoadingPct != null &&
    Number.isFinite(params.bodyLoadingPct) &&
    params.bodyLoadingPct > 0
      ? params.bodyLoadingPct
      : 0;
  const labourAdd =
    params.pricingModel === 'HOURLY' &&
    params.labourAddExGstCents != null &&
    Number.isFinite(params.labourAddExGstCents) &&
    params.labourAddExGstCents > 0
      ? Math.round(params.labourAddExGstCents)
      : 0;
  if (bodyPct <= 0 && labourAdd <= 0) {
    return params.baseIncGstCents;
  }
  const gstFactor = 1 + (Number.isFinite(params.gstPercent) && params.gstPercent > 0 ? params.gstPercent / 100 : 0);
  const baseEx = Math.round(Math.max(0, params.baseIncGstCents) / gstFactor);
  let modifiedEx = baseEx + labourAdd;
  if (bodyPct > 0) {
    modifiedEx = Math.round(modifiedEx * (1 + bodyPct / 100));
  }
  return applyGstCents(modifiedEx, params.gstPercent);
}

export function quotePerKmIncGstCents(
  rates: ResolvedClassRates,
  distanceKm: number,
  globalHardFloorCents: number,
  gstPercent: number = 10,
): number {
  const fromRate = Math.round(distanceKm * rates.perKmRateCents);
  const exGst = Math.max(globalHardFloorCents, rates.perKmMinBaseCents, fromRate);
  return applyGstCents(exGst, gstPercent);
}

export function quoteHourlyIncGstCents(
  rates: ResolvedClassRates,
  billableHours: number,
  globalHardFloorCents: number,
  gstPercent: number = 10,
): number {
  const fromRate = Math.round(billableHours * rates.hourlyRateCents);
  const exGst = Math.max(globalHardFloorCents, rates.hourlyMinBaseCents, fromRate);
  return applyGstCents(exGst, gstPercent);
}

export function quoteForModel(params: {
  pricingModel: 'PER_KM' | 'HOURLY';
  rates: ResolvedClassRates;
  distanceKm: number;
  billableHours: number | null | undefined;
  hourlyMinFloorHours: number;
  globalHardFloorCents: number;
  gstPercent?: number;
}): number {
  const gstPercent = params.gstPercent ?? 10;
  if (params.pricingModel === 'PER_KM') {
    return quotePerKmIncGstCents(
      params.rates,
      params.distanceKm,
      params.globalHardFloorCents,
      gstPercent,
    );
  }
  const hours = params.billableHours ?? params.hourlyMinFloorHours;
  return quoteHourlyIncGstCents(
    params.rates,
    hours,
    params.globalHardFloorCents,
    gstPercent,
  );
}

/** Next larger active class by rank (fallback when custom class lacks guidance bounds). */
export function nextLargerClass(
  classes: readonly VehicleClassSpec[],
  classCode: string,
): VehicleClassSpec | null {
  const current = classes.find((c) => c.code === classCode);
  if (!current) return null;
  const larger = classes
    .filter((c) => c.isActive !== false && c.rank > current.rank)
    .sort((a, b) => a.rank - b.rank);
  return larger[0] ?? null;
}

export function estimateRangeIncGstCents(params: {
  pricingModel: 'PER_KM' | 'HOURLY';
  pricingClass: string;
  classes: readonly VehicleClassSpec[];
  legacy: LegacyPlatformRateFallback;
  distanceKm: number;
  billableHours: number | null | undefined;
}): { minIncGstCents: number; maxIncGstCents: number; maxClassCode: string | null } {
  const row = params.classes.find((c) => c.code === params.pricingClass);
  const rates = resolveClassRates(params.pricingClass, row, params.legacy);
  const gstPercent = params.legacy.gstPercent;
  const globalFloor =
    params.pricingModel === 'HOURLY'
      ? params.legacy.hourlyMinBaseCents
      : params.legacy.perKmMinBaseCents;

  // Prefer the selected vehicle class's own market guidance min–max (from docs/product/vehicle-type-average-pricing.md).
  if (
    params.pricingModel === 'PER_KM' &&
    rates.perKmGuidanceMinCents != null &&
    rates.perKmGuidanceMaxCents != null &&
    rates.perKmGuidanceMaxCents >= rates.perKmGuidanceMinCents
  ) {
    const minEx = Math.max(
      globalFloor,
      rates.perKmGuidanceMinCents * 25,
      Math.round(params.distanceKm * rates.perKmGuidanceMinCents),
    );
    const maxEx = Math.max(
      globalFloor,
      rates.perKmGuidanceMaxCents * 25,
      Math.round(params.distanceKm * rates.perKmGuidanceMaxCents),
    );
    return {
      minIncGstCents: applyGstCents(minEx, gstPercent),
      maxIncGstCents: applyGstCents(maxEx, gstPercent),
      maxClassCode: rates.classCode,
    };
  }

  if (
    params.pricingModel === 'HOURLY' &&
    rates.hourlyGuidanceMinCents != null &&
    rates.hourlyGuidanceMaxCents != null &&
    rates.hourlyGuidanceMaxCents >= rates.hourlyGuidanceMinCents
  ) {
    const hours = params.billableHours ?? params.legacy.hourlyMinFloorHours;
    const minEx = Math.max(
      globalFloor,
      rates.hourlyGuidanceMinCents * params.legacy.hourlyMinFloorHours,
      Math.round(hours * rates.hourlyGuidanceMinCents),
    );
    const maxEx = Math.max(
      globalFloor,
      rates.hourlyGuidanceMaxCents * params.legacy.hourlyMinFloorHours,
      Math.round(hours * rates.hourlyGuidanceMaxCents),
    );
    return {
      minIncGstCents: applyGstCents(minEx, gstPercent),
      maxIncGstCents: applyGstCents(maxEx, gstPercent),
      maxClassCode: rates.classCode,
    };
  }

  // Fallback for custom classes without configured guidance bounds.
  const minInc = quoteForModel({
    pricingModel: params.pricingModel,
    rates,
    distanceKm: params.distanceKm,
    billableHours: params.billableHours,
    hourlyMinFloorHours: params.legacy.hourlyMinFloorHours,
    globalHardFloorCents: globalFloor,
    gstPercent,
  });

  const larger = nextLargerClass(params.classes, params.pricingClass);
  if (!larger) {
    return { minIncGstCents: minInc, maxIncGstCents: minInc, maxClassCode: null };
  }
  const largerRates = resolveClassRates(larger.code, larger, params.legacy);
  const maxInc = quoteForModel({
    pricingModel: params.pricingModel,
    rates: largerRates,
    distanceKm: params.distanceKm,
    billableHours: params.billableHours,
    hourlyMinFloorHours: params.legacy.hourlyMinFloorHours,
    globalHardFloorCents: globalFloor,
    gstPercent,
  });
  return {
    minIncGstCents: Math.min(minInc, maxInc),
    maxIncGstCents: Math.max(minInc, maxInc),
    maxClassCode: larger.code,
  };
}
