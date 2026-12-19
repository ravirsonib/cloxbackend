export interface ReceiverEmailSource {
  receiverEmail?: string | null;
  receiverAltEmail?: string | null;
  stops?: Array<{
    id?: string | null;
    stopType?: string | null;
    receiverEmail?: string | null;
  }> | null;
}

export interface CollectReceiverEmailOptions {
  /** Stop IDs already delivered (e.g. POD FINALIZED) — excluded from delay/exception emails. */
  completedStopIds?: ReadonlySet<string>;
}

function normalizeEmail(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || !trimmed.includes('@')) return null;
  return trimmed;
}

/**
 * Collect deduplicated receiver email addresses from job-level fields
 * (`receiverEmail`, `receiverAltEmail`) and DROPOFF stop rows.
 * - Pickup stops are ignored when `stopType` is present and not `DROPOFF`.
 * - When `completedStopIds` is provided on a multi-drop job, already-delivered
 *   dropoff stops are excluded (and job-level `receiverEmail` / `receiverAltEmail`
 *   are only included if at least one remaining dropoff stop uses them).
 */
export function collectReceiverEmails(
  source: ReceiverEmailSource | null | undefined,
  extra?: Array<string | null | undefined>,
  options?: CollectReceiverEmailOptions,
): string[] {
  if (!source && (!extra || extra.length === 0)) return [];

  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    const email = normalizeEmail(raw);
    if (!email) return;
    const key = email.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(email);
  };

  if (source) {
    const dropStops = (source.stops ?? []).filter(
      (s) => !s.stopType || s.stopType === 'DROPOFF',
    );
    const completed = options?.completedStopIds;

    if (dropStops.length > 0 && completed && completed.size > 0) {
      const remaining = dropStops.filter((s) => !s.id || !completed.has(s.id));
      const jobEmailNorm = normalizeEmail(source.receiverEmail)?.toLowerCase() ?? null;
      let includeJobAlt = false;

      for (const stop of remaining) {
        const stopEmail = normalizeEmail(stop.receiverEmail);
        if (stopEmail) {
          push(stopEmail);
          if (jobEmailNorm && stopEmail.toLowerCase() === jobEmailNorm) {
            includeJobAlt = true;
          }
        } else {
          push(source.receiverEmail);
          includeJobAlt = true;
        }
      }
      if (includeJobAlt) {
        push(source.receiverAltEmail);
      }
    } else {
      push(source.receiverEmail);
      push(source.receiverAltEmail);
      for (const stop of dropStops) {
        push(stop.receiverEmail);
      }
    }
  }

  for (const raw of extra ?? []) {
    push(raw);
  }

  return out;
}

/**
 * Collect receiver email(s) for a single dropoff stop (approaching / AT_DROPOFF / POD).
 * Only includes `jobReceiverAltEmail` when the stop uses the job-level receiver
 * (prevents cross-customer email leaks on multi-drop jobs with distinct stop receivers).
 */
export function collectStopReceiverEmails(params: {
  stopReceiverEmail?: string | null;
  jobReceiverEmail?: string | null;
  jobReceiverAltEmail?: string | null;
}): string[] {
  const stopEmail = normalizeEmail(params.stopReceiverEmail);
  const jobEmail = normalizeEmail(params.jobReceiverEmail);
  const primary = stopEmail ?? jobEmail;
  const usesJobReceiver =
    !stopEmail ||
    (jobEmail !== null && stopEmail.toLowerCase() === jobEmail.toLowerCase());

  return collectReceiverEmails({
    receiverEmail: primary,
    receiverAltEmail: usesJobReceiver ? params.jobReceiverAltEmail : null,
  });
}

export interface PickupContactEmailSource {
  stops?: Array<{
    id?: string | null;
    stopType?: string | null;
    pickupContactEmail?: string | null;
  }> | null;
}

/**
 * Collect deduplicated pickup-site contact email addresses from PICKUP stop rows only.
 * - Strictly ignores DROPOFF / WAYPOINT stops (commercial isolation from receivers).
 * - When `completedStopIds` is provided (e.g. pickup stops already departed / `exitedAt`),
 *   those completed pickups are excluded from delay / reassignment emails.
 */
export function collectPickupContactEmails(
  source: PickupContactEmailSource | null | undefined,
  options?: CollectReceiverEmailOptions,
): string[] {
  if (!source?.stops?.length) return [];
  const completed = options?.completedStopIds;
  const seen = new Set<string>();
  const out: string[] = [];

  for (const stop of source.stops) {
    if (stop.stopType !== 'PICKUP') continue;
    if (completed && stop.id && completed.has(stop.id)) continue;
    const email = normalizeEmail(stop.pickupContactEmail);
    if (!email) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(email);
  }
  return out;
}

/** Collect pickup contact email(s) for a single PICKUP stop. */
export function collectStopPickupContactEmails(params: {
  pickupContactEmail?: string | null;
}): string[] {
  const email = normalizeEmail(params.pickupContactEmail);
  return email ? [email] : [];
}

/**
 * Return deduplicated receiver emails that are NOT already present in `platformEmails`
 * (case-insensitive), so a user never receives duplicate platform + receiver emails.
 */
export function filterReceiverOnlyEmails(
  receiverEmails: Array<string | null | undefined>,
  platformEmails: Array<string | null | undefined>,
): string[] {
  const excluded = new Set<string>();
  for (const raw of platformEmails) {
    const email = normalizeEmail(raw);
    if (email) excluded.add(email.toLowerCase());
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of receiverEmails) {
    const email = normalizeEmail(raw);
    if (!email) continue;
    const key = email.toLowerCase();
    if (excluded.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(email);
  }
  return out;
}

/**
 * High-level, receiver-safe reason label for freight delay emails.
 * Never exposes internal driver notes or raw enum identifiers.
 */
export function receiverExceptionKindLabel(kind: string): string {
  switch (kind) {
    case 'VEHICLE_BREAKDOWN':
      return 'Vehicle issue';
    case 'ACCIDENT':
      return 'Road incident';
    case 'TRAFFIC':
      return 'Traffic delay';
    case 'DRIVER_UNAVAILABLE':
      return 'Crew delay';
    default:
      return 'Transit delay';
  }
}
