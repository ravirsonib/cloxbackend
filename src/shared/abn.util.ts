/**
 * Australian Business Number (ABN) validation & GST-on-job-date helpers (Spec §7.3, §7.4).
 */

const ABN_WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19] as const;

/** Strip spaces and hyphens from an ABN input. */
export function normalizeAbn(abn: string): string {
  return abn.replace(/[\s-]+/g, '').trim();
}

/**
 * Official ATO 11-digit ABN modulus-89 checksum validation.
 * 1. Must be 11 digits.
 * 2. Subtract 1 from the first digit.
 * 3. Multiply each digit by its weight and sum.
 * 4. Valid iff sum % 89 === 0.
 */
export function isValidAbnChecksum(rawAbn: string): boolean {
  const digits = normalizeAbn(rawAbn);
  if (!/^\d{11}$/.test(digits)) return false;

  let sum = 0;
  for (let i = 0; i < 11; i++) {
    const d = Number(digits[i]) - (i === 0 ? 1 : 0);
    sum += d * ABN_WEIGHTS[i];
  }
  return sum % 89 === 0;
}

/** Normalize a Date or YYYY-MM-DD string to YYYY-MM-DD (UTC date portion), or null if sentinel/empty. */
export function toIsoDateOnly(value?: Date | string | null): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const iso = value.toISOString().slice(0, 10);
    return iso === '0001-01-01' ? null : iso;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('0001-01-01')) return null;
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  const iso = parsed.toISOString().slice(0, 10);
  return iso === '0001-01-01' ? null : iso;
}

/**
 * Spec §7.4: Treat "GST registered on the job date" as the test, not just "registered today".
 * Compares `onDate` (default today) against GST effective-from and effective-to dates.
 */
export function isGstRegisteredOnDate(params: {
  gstEffectiveFrom?: Date | string | null;
  gstEffectiveTo?: Date | string | null;
  onDate?: Date | string;
}): boolean {
  const from = toIsoDateOnly(params.gstEffectiveFrom);
  if (!from) return false;

  const target = toIsoDateOnly(params.onDate ?? new Date());
  if (!target) return false;

  if (target < from) return false;

  const to = toIsoDateOnly(params.gstEffectiveTo);
  if (to && target > to) return false;

  return true;
}
