export type BodyCode =
  | 'DRY'
  | 'TAILLIFT'
  | 'REEFER'
  | 'TIPPER'
  | 'CRANE'
  | 'TANKER'
  | 'DG'
  | 'LIVESTOCK'
  | 'MEZZANINE';

export type DefaultBodyLoading = {
  bodyCode: BodyCode;
  loadingPct: number;
  /** When set, raises hourly min engagement (e.g. crane = 4). */
  minHours: number | null;
};

/** PDF §4.4 DERIVED loadings + Mezzanine Floor (+10%) — editable per floor version. */
export const DEFAULT_BODY_LOADINGS: DefaultBodyLoading[] = [
  { bodyCode: 'DRY', loadingPct: 0, minHours: null },
  { bodyCode: 'TAILLIFT', loadingPct: 5, minHours: null },
  { bodyCode: 'REEFER', loadingPct: 20, minHours: null },
  { bodyCode: 'TIPPER', loadingPct: 5, minHours: null },
  { bodyCode: 'CRANE', loadingPct: 60, minHours: 4 },
  { bodyCode: 'TANKER', loadingPct: 10, minHours: null },
  { bodyCode: 'DG', loadingPct: 12.5, minHours: null },
  { bodyCode: 'LIVESTOCK', loadingPct: 10, minHours: null },
  { bodyCode: 'MEZZANINE', loadingPct: 10, minHours: null },
];

/** Classes whose Section 4 floors already embed specialised body — skip stacking. */
const SPECIALISED_CLASS_CODES = new Set(['REEFER', 'CRANE']);

export function inferBodyCode(input: {
  bodyCode?: string | null;
  vehicleClassCode?: string | null;
  requiresReefer?: boolean | null;
  requiresDg?: boolean | null;
  requiresMezzanineFloor?: boolean | null;
}): BodyCode {
  const explicit = input.bodyCode?.trim().toUpperCase();
  if (explicit) {
    const known = DEFAULT_BODY_LOADINGS.find((b) => b.bodyCode === explicit);
    if (known) return known.bodyCode;
  }

  const klass = input.vehicleClassCode?.trim().toUpperCase() ?? '';

  if (input.requiresReefer && klass !== 'REEFER') return 'REEFER';
  if (input.requiresDg) return 'DG';
  if (input.requiresMezzanineFloor) return 'MEZZANINE';
  return 'DRY';
}

export type BodyLoadingRowLike = {
  bodyCode: string;
  loadingPct: number;
  minHours: number | null;
};

/**
 * Resolve additive body loadings when a job carries multiple equipment loadings
 * (e.g. Reefer +20% + Mezzanine +10% = +30%, or DG +12.5% + Mezzanine +10% = +22.5%).
 */
export function resolveAdditiveBodyLoadings(
  input: {
    bodyCode?: string | null;
    vehicleClassCode?: string | null;
    requiresReefer?: boolean | null;
    requiresDg?: boolean | null;
    requiresMezzanineFloor?: boolean | null;
  },
  versionLoadings: BodyLoadingRowLike[],
): {
  bodyCode: string;
  loadingPct: number;
  minHours: number | null;
  appliedBodyCodes: string[];
} {
  const codes = new Set<BodyCode>();
  const primary = inferBodyCode(input);
  if (primary !== 'DRY') {
    codes.add(primary);
  }

  const klass = input.vehicleClassCode?.trim().toUpperCase() ?? '';
  if (input.requiresReefer && klass !== 'REEFER') codes.add('REEFER');
  if (input.requiresDg) codes.add('DG');
  if (input.requiresMezzanineFloor) {
    codes.add('MEZZANINE');
  }
  if (SPECIALISED_CLASS_CODES.has(klass)) {
    codes.delete(klass as BodyCode);
  }

  if (codes.size === 0) {
    return { bodyCode: 'DRY', loadingPct: 0, minHours: null, appliedBodyCodes: ['DRY'] };
  }

  const lookup = (code: BodyCode): BodyLoadingRowLike | undefined =>
    versionLoadings.find((b) => b.bodyCode.toUpperCase() === code) ??
    DEFAULT_BODY_LOADINGS.find((b) => b.bodyCode === code);

  let totalPct = 0;
  let maxMinHours: number | null = null;
  const applied: string[] = [];

  for (const code of codes) {
    const row = lookup(code);
    const pct = row && Number.isFinite(row.loadingPct) && row.loadingPct > 0 ? row.loadingPct : 0;
    const mh = row?.minHours != null && row.minHours > 0 ? row.minHours : null;
    totalPct += pct;
    if (mh != null && (maxMinHours == null || mh > maxMinHours)) {
      maxMinHours = mh;
    }
    if (pct > 0 || mh != null) {
      applied.push(code);
    }
  }

  const label = applied.length > 0 ? applied.join('+') : primary;
  return {
    bodyCode: label,
    loadingPct: Math.round(totalPct * 1000) / 1000,
    minHours: maxMinHours,
    appliedBodyCodes: applied.length > 0 ? applied : ['DRY'],
  };
}

const TAILLIFT_RIGID_CLASSES = new Set([
  'RIGID_1_2T',
  'RIGID_3T',
  'RIGID_3_4T',
  'RIGID_4_6T',
  'RIGID_8_10T',
  'RIGID_12_14',
  'REEFER',
]);

/**
 * Selectively infer specialised body loading from job attributes (AU freight rules):
 * - LIQUID:TANKER subtype → TANKER (+10%), never triggered for 200L drums / IBC pods
 * - TIPPER trailer body → TIPPER (+5%)
 * - GROUND_LEVEL + rigid truck + palletised or >50 kg load → TAILLIFT (+5%)
 */
export function inferJobBodyCode(input: {
  explicitBodyCode?: string | null;
  vehicleClassCode?: string | null;
  loadTypeSubtypes?: readonly string[] | null;
  siteFacility?: string | null;
  deadWeightKg?: number | null;
  requiredTrailerBodyType?: string | null;
}): BodyCode | undefined {
  const explicit = input.explicitBodyCode?.trim().toUpperCase();
  if (explicit && explicit !== 'DRY') {
    const known = DEFAULT_BODY_LOADINGS.find((b) => b.bodyCode === explicit);
    if (known) return known.bodyCode;
  }
  const subtypes = new Set((input.loadTypeSubtypes ?? []).map((s) => s.trim().toUpperCase()));
  if (subtypes.has('LIQUID:TANKER')) {
    return 'TANKER';
  }
  if (input.requiredTrailerBodyType?.trim().toUpperCase() === 'TIPPER') {
    return 'TIPPER';
  }
  const klass = input.vehicleClassCode?.trim().toUpperCase() ?? '';
  const facility = input.siteFacility?.trim().toUpperCase() ?? '';
  const isGroundLevel = facility === 'GROUND_LEVEL' || facility === 'GROUND';
  const isHeavyOrPalletised =
    subtypes.has('GENERAL:PALLETISED') || (input.deadWeightKg ?? 0) > 50;
  if (isGroundLevel && TAILLIFT_RIGID_CLASSES.has(klass) && isHeavyOrPalletised) {
    return 'TAILLIFT';
  }
  return undefined;
}
