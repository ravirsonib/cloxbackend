/**
 * Multi-unit RWC / COI — shared choke-point for required combination units.
 * Docs: docs/product/multi-unit-rwc-coi-implementation-plan.md
 */

export type VehicleUnitRoleCode = 'POWERED' | 'TRAILER_1' | 'TRAILER_2' | 'TRAILER_3';

export type CombinationConfigCode =
  | 'NONE'
  | 'SEMI'
  | 'BDOUBLE'
  | 'RT_DOUBLE'
  | 'RT_TRIPLE';

export const VEHICLE_UNIT_ROLE_LABELS: Record<VehicleUnitRoleCode, string> = {
  POWERED: 'Powered unit (prime mover / truck)',
  TRAILER_1: 'Trailer 1',
  TRAILER_2: 'Trailer 2',
  TRAILER_3: 'Trailer 3',
};

/** Classes that always require two registered units (powered + trailer). */
const TWO_UNIT_CLASSES = new Set(['SEMI', 'CONTAINER']);

/** Eligible RWC/COI statuses for fleet readiness / completeness (docs submitted). */
export const RWC_ELIGIBLE_STATUSES = new Set(['UPLOADED', 'UNDER_REVIEW', 'APPROVED']);

/** Bid / assign only after Ops has approved every required unit certificate. */
export const RWC_BID_READY_STATUSES = new Set(['APPROVED']);

export function defaultCombinationConfigForClass(
  vehicleClass: string | null | undefined,
): CombinationConfigCode {
  const cls = (vehicleClass ?? '').trim().toUpperCase();
  if (TWO_UNIT_CLASSES.has(cls)) return 'SEMI';
  if (cls === 'BDOUBLE') return 'BDOUBLE';
  if (cls === 'ROAD_TRAIN') return 'RT_DOUBLE';
  return 'NONE';
}

/**
 * Resolve required unit roles for a vehicle class + optional combination config.
 * ROAD_TRAIN uses combinationConfig (RT_DOUBLE = 3, RT_TRIPLE = 4); others derive from class.
 */
export function requiredUnitsForVehicle(
  vehicleClass: string | null | undefined,
  combinationConfig?: CombinationConfigCode | null,
): VehicleUnitRoleCode[] {
  const cls = (vehicleClass ?? '').trim().toUpperCase();
  const config =
    combinationConfig && combinationConfig !== 'NONE'
      ? combinationConfig
      : defaultCombinationConfigForClass(cls);

  switch (config) {
    case 'SEMI':
      return ['POWERED', 'TRAILER_1'];
    case 'BDOUBLE':
      return ['POWERED', 'TRAILER_1', 'TRAILER_2'];
    case 'RT_DOUBLE':
      return ['POWERED', 'TRAILER_1', 'TRAILER_2'];
    case 'RT_TRIPLE':
      return ['POWERED', 'TRAILER_1', 'TRAILER_2', 'TRAILER_3'];
    case 'NONE':
    default:
      return ['POWERED'];
  }
}

export type UnitRwcSnapshot = {
  status: string;
  expiresAt?: Date | string | null;
};

export type UnitCompletenessInput = {
  role: VehicleUnitRoleCode;
  registration?: string | null;
  rwc?: UnitRwcSnapshot | null;
};

export type UnitCompletenessResult = {
  ok: boolean;
  missingRoles: VehicleUnitRoleCode[];
  missingRegistration: VehicleUnitRoleCode[];
  missingRwc: VehicleUnitRoleCode[];
  expiredRwc: VehicleUnitRoleCode[];
};

function isRwcValid(
  rwc: UnitRwcSnapshot | null | undefined,
  now: Date,
  eligible: Set<string> = RWC_ELIGIBLE_STATUSES,
): boolean {
  if (!rwc) return false;
  if (!eligible.has(rwc.status)) return false;
  if (rwc.expiresAt != null) {
    const exp = rwc.expiresAt instanceof Date ? rwc.expiresAt : new Date(rwc.expiresAt);
    if (!Number.isNaN(exp.getTime()) && exp.getTime() <= now.getTime()) return false;
  }
  return true;
}

/**
 * Assert every required role has registration + non-expired eligible RWC/COI.
 * Pass {@link RWC_BID_READY_STATUSES} when Ops approval is required before assign/bid.
 */
export function assertUnitsComplete(
  vehicleClass: string | null | undefined,
  combinationConfig: CombinationConfigCode | null | undefined,
  units: UnitCompletenessInput[],
  now: Date = new Date(),
  eligibleStatuses: Set<string> = RWC_ELIGIBLE_STATUSES,
): UnitCompletenessResult {
  const required = requiredUnitsForVehicle(vehicleClass, combinationConfig);
  const byRole = new Map(units.map((u) => [u.role, u]));

  const missingRoles: VehicleUnitRoleCode[] = [];
  const missingRegistration: VehicleUnitRoleCode[] = [];
  const missingRwc: VehicleUnitRoleCode[] = [];
  const expiredRwc: VehicleUnitRoleCode[] = [];

  for (const role of required) {
    const unit = byRole.get(role);
    if (!unit) {
      missingRoles.push(role);
      continue;
    }
    if (!unit.registration?.trim()) {
      missingRegistration.push(role);
    }
    const rwc = unit.rwc;
    if (!rwc || !eligibleStatuses.has(rwc.status)) {
      missingRwc.push(role);
    } else if (rwc.expiresAt != null) {
      const exp = rwc.expiresAt instanceof Date ? rwc.expiresAt : new Date(rwc.expiresAt);
      if (!Number.isNaN(exp.getTime()) && exp.getTime() <= now.getTime()) {
        expiredRwc.push(role);
      }
    }
  }

  const ok =
    missingRoles.length === 0 &&
    missingRegistration.length === 0 &&
    missingRwc.length === 0 &&
    expiredRwc.length === 0;

  return { ok, missingRoles, missingRegistration, missingRwc, expiredRwc };
}

/** Aggregate pill: worst unit wins — EXPIRED > EXPIRING > PENDING > OK > MISSING. */
export type UnitRwcPill = 'OK' | 'PENDING' | 'EXPIRING' | 'EXPIRED' | 'MISSING';

export function pillForUnitRwc(
  rwc: UnitRwcSnapshot | null | undefined,
  now: Date = new Date(),
  expiringWithinMs = 30 * 24 * 60 * 60 * 1000,
): UnitRwcPill {
  if (!rwc || !RWC_ELIGIBLE_STATUSES.has(rwc.status)) return 'MISSING';
  if (rwc.expiresAt != null) {
    const exp = rwc.expiresAt instanceof Date ? rwc.expiresAt : new Date(rwc.expiresAt);
    if (!Number.isNaN(exp.getTime())) {
      if (exp.getTime() <= now.getTime()) return 'EXPIRED';
      if (exp.getTime() - now.getTime() <= expiringWithinMs) return 'EXPIRING';
    }
  }
  // Uploaded / under Ops review — not bid-ready until APPROVED.
  if (rwc.status === 'UPLOADED' || rwc.status === 'UNDER_REVIEW') return 'PENDING';
  return 'OK';
}

const PILL_RANK: Record<UnitRwcPill, number> = {
  EXPIRED: 4,
  EXPIRING: 3,
  PENDING: 2,
  MISSING: 1,
  OK: 0,
};

export function aggregateUnitPills(pills: UnitRwcPill[]): UnitRwcPill {
  if (pills.length === 0) return 'MISSING';
  return pills.reduce((worst, p) => (PILL_RANK[p] > PILL_RANK[worst] ? p : worst), 'OK' as UnitRwcPill);
}

export type RwcDocCandidate = {
  status: string;
  expiresAt?: Date | string | null;
  vehicleUnitId?: string | null;
};

/**
 * Single choke-point for picking the authoritative RWC/COI document for a vehicle unit.
 * Assumes `docs` is ordered newest-first (`updatedAt desc`).
 *
 * Priority (never lets an abandoned `UPLOAD_PENDING`, rejected doc, or early renewal
 * shadow an already-valid `APPROVED` certificate):
 *   1. Non-expired `APPROVED`
 *   2. Non-expired `UNDER_REVIEW` or `UPLOADED`
 *   3. Any other non-`UPLOAD_PENDING` / non-`REJECTED` doc (e.g. `EXPIRED`, so UI explains why)
 *   4. `null`
 */
export function pickBestRwcDocForUnit<T extends RwcDocCandidate>(
  docs: readonly T[],
  unitId: string | null | undefined,
  role: VehicleUnitRoleCode,
  now: Date = new Date(),
): T | null {
  const direct = unitId ? docs.filter((d) => d.vehicleUnitId === unitId) : [];
  const legacyPowered =
    role === 'POWERED' ? docs.filter((d) => !d.vehicleUnitId) : [];
  const candidates = direct.length > 0 ? [...direct, ...legacyPowered] : legacyPowered;
  if (candidates.length === 0) return null;

  const isNotExpired = (d: T) => {
    if (d.expiresAt == null) return true;
    const exp = d.expiresAt instanceof Date ? d.expiresAt : new Date(d.expiresAt);
    return Number.isNaN(exp.getTime()) || exp.getTime() > now.getTime();
  };

  const validApproved = candidates.find(
    (d) => String(d.status) === 'APPROVED' && isNotExpired(d),
  );
  if (validApproved) return validApproved;

  const validPending = candidates.find(
    (d) =>
      (String(d.status) === 'UNDER_REVIEW' || String(d.status) === 'UPLOADED') &&
      isNotExpired(d),
  );
  if (validPending) return validPending;

  const fallback = candidates.find(
    (d) => String(d.status) !== 'UPLOAD_PENDING' && String(d.status) !== 'REJECTED',
  );
  return fallback ?? null;
}

export function formatUnitRoles(roles: readonly VehicleUnitRoleCode[]): string {
  return [...new Set(roles)]
    .map((r) => VEHICLE_UNIT_ROLE_LABELS[r] ?? r)
    .join(', ');
}

export { isRwcValid };
