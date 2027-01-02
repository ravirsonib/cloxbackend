export const REFRESH_COOKIE_NAME = 'clox_refresh';

/** Parse an HTTP Cookie header into key -> decoded value map. */
export function parseCookieHeader(cookieHeader?: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

/** Parse a compact JWT TTL string (e.g. "7d", "12h", "15m", "3600s", "3600") into seconds. */
export function parseTtlToSeconds(ttl: string | undefined, fallbackSec = 7 * 24 * 3600): number {
  if (!ttl) return fallbackSec;
  const trimmed = ttl.trim().toLowerCase();
  const match = /^(\d+)\s*([smhd])?$/.exec(trimmed);
  if (!match) return fallbackSec;
  const value = Number(match[1]);
  const unit = match[2] ?? 's';
  if (!Number.isFinite(value) || value <= 0) return fallbackSec;
  switch (unit) {
    case 'd':
      return value * 86_400;
    case 'h':
      return value * 3_600;
    case 'm':
      return value * 60;
    default:
      return value;
  }
}

export interface RefreshCookieOptions {
  maxAgeSec: number;
  secure: boolean;
  path?: string;
  domain?: string;
}

export function buildRefreshCookieHeader(token: string, options: RefreshCookieOptions): string {
  const parts = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    `Path=${options.path ?? '/v1/auth'}`,
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSec))}`,
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  if (options.domain?.trim()) {
    parts.push(`Domain=${options.domain.trim()}`);
  }
  return parts.join('; ');
}

export function buildClearRefreshCookieHeader(
  options: Omit<RefreshCookieOptions, 'maxAgeSec'>,
): string {
  const parts = [
    `${REFRESH_COOKIE_NAME}=`,
    'HttpOnly',
    `Path=${options.path ?? '/v1/auth'}`,
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  if (options.domain?.trim()) {
    parts.push(`Domain=${options.domain.trim()}`);
  }
  return parts.join('; ');
}
