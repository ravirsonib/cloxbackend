/**
 * Shared masking choke-point for Principal-model sender privacy (Spec §1, §2, §8).
 *
 * Senders must never see carrier legal name, trading name, ABN, phone, email, or address.
 * On active trips and shared trip documents (Tax Invoice, POD, Run Sheet, ETA alerts),
 * show "Clox verified carrier" and the driver's first name + truck registration only.
 */

export const MASKED_CARRIER_LABEL = 'Clox verified carrier';

export const DEFAULT_CLOX_ISSUER_NAME =
  'Achieve Global Enterprises Pty Ltd, trading as Clox';
export const DEFAULT_CLOX_ABN = '48 626 269 387';

/**
 * Extracts only the driver's first name for sender/receiver-facing views and PDFs.
 * Never leaks surnames, email addresses, or phone numbers.
 */
export function extractDriverFirstName(raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) return 'Assigned driver';
  // If an email address was passed as a fallback, never leak it.
  if (trimmed.includes('@')) return 'Assigned driver';
  const firstToken = trimmed.split(/\s+/)[0]?.trim();
  if (!firstToken) return 'Assigned driver';
  return firstToken;
}
