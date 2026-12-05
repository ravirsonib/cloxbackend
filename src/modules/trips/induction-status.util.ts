/**
 * Single choke-point for Site Induction deadline & 3-state status computation.
 *
 * Statuses (client spec):
 * - null          -> job has no site induction link
 * - COMPLETED     -> driverInductionConfirmedAt is set
 * - OVERDUE       -> not completed AND now > inductionDeadlineAt
 * - NOT_STARTED   -> not completed AND deadline not yet passed (or no deadline)
 */

export type SiteInductionStatus = 'NOT_STARTED' | 'COMPLETED' | 'OVERDUE';

const HOUR_MS = 60 * 60 * 1000;

export function computeInductionDeadlineAt(params: {
  pickupAt?: Date | string | null;
  deadlineHours?: number | null;
  now?: Date;
}): Date {
  const now = params.now ?? new Date();
  const hours =
    typeof params.deadlineHours === 'number' &&
    Number.isFinite(params.deadlineHours) &&
    params.deadlineHours >= 1
      ? Math.min(168, Math.round(params.deadlineHours))
      : 24;

  const pickup =
    params.pickupAt instanceof Date
      ? params.pickupAt
      : typeof params.pickupAt === 'string' && params.pickupAt
        ? new Date(params.pickupAt)
        : null;

  if (!pickup || Number.isNaN(pickup.getTime())) {
    return new Date(now.getTime() + hours * HOUR_MS);
  }

  const standardMs = pickup.getTime() - hours * HOUR_MS;
  if (standardMs > now.getTime()) {
    return new Date(standardMs);
  }

  // Last-minute / same-day booking corner case:
  // Never start immediately Overdue when pickup is within `hours` of award time.
  // Give a fair grace window of max(now + 2h, pickup - 1h), capped at pickupAt.
  if (pickup.getTime() <= now.getTime()) {
    return pickup;
  }
  const graceMs = Math.max(now.getTime() + 2 * HOUR_MS, pickup.getTime() - 1 * HOUR_MS);
  return new Date(Math.min(pickup.getTime(), graceMs));
}

export function computeInductionStatus(params: {
  hasSiteInduction: boolean;
  confirmedAt?: Date | string | null;
  deadlineAt?: Date | string | null;
  now?: Date;
}): SiteInductionStatus | null {
  if (!params.hasSiteInduction) return null;
  if (params.confirmedAt) return 'COMPLETED';
  if (params.deadlineAt) {
    const deadline =
      params.deadlineAt instanceof Date ? params.deadlineAt : new Date(params.deadlineAt);
    const now = params.now ?? new Date();
    if (!Number.isNaN(deadline.getTime()) && now.getTime() > deadline.getTime()) {
      return 'OVERDUE';
    }
  }
  return 'NOT_STARTED';
}

/**
 * Normalize an https:// induction URL for reliable repeat-site matching:
 * lowercase host/protocol, trim trailing slashes from path, drop hash fragment.
 */
export function normalizeInductionUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const u = new URL(trimmed);
    const cleanPath = u.pathname.replace(/\/+$/, '') || '';
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${cleanPath}${u.search}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

/**
 * Build a deterministic site key from a pickup stop so Senders enter a site's
 * induction URL once and auto-fill it on future jobs to the same site.
 */
export function buildSenderSiteKey(stop?: {
  addressLine?: string | null;
  suburb?: string | null;
  state?: string | null;
  postcode?: string | null;
} | null): string | null {
  if (!stop) return null;
  const parts = [stop.addressLine, stop.suburb, stop.state, stop.postcode]
    .map((p) => (p ?? '').trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(Boolean);
  if (parts.length === 0) return null;
  return parts.join('|').slice(0, 240);
}

/**
 * A saved DriverSiteInduction auto-completes a repeat job only if it has no expiry
 * or expires AFTER the job's pickup time (or now if pickupAt is null).
 */
export function isDriverInductionValidForPickup(
  expiresAt?: Date | string | null,
  pickupAt?: Date | string | null,
  now: Date = new Date(),
): boolean {
  if (!expiresAt) return true;
  const exp = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(exp.getTime())) return false;
  const checkAgainst =
    pickupAt instanceof Date
      ? pickupAt
      : typeof pickupAt === 'string' && pickupAt
        ? new Date(pickupAt)
        : now;
  const targetMs = Number.isNaN(checkAgainst.getTime()) ? now.getTime() : checkAgainst.getTime();
  return exp.getTime() > targetMs;
}
