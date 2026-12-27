import { Injectable } from '@nestjs/common';
import rawLocalities from './data/au-localities.json';

export type AuLocalityRecord = {
  postcode: string;
  suburb: string;
  state: string;
  lat: number;
  lng: number;
};

export type LocalityMatchType =
  | 'exact'
  | 'suburb_postcode'
  | 'suburb_state'
  | 'postcode_centroid'
  | 'state_fallback';

export type ResolvedLocality = AuLocalityRecord & {
  matchType: LocalityMatchType;
};

const STATE_CAPITAL_COORDS: Record<string, { suburb: string; postcode: string; lat: number; lng: number }> = {
  VIC: { suburb: 'Melbourne', postcode: '3000', lat: -37.8136, lng: 144.9631 },
  NSW: { suburb: 'Sydney', postcode: '2000', lat: -33.8688, lng: 151.2093 },
  QLD: { suburb: 'Brisbane City', postcode: '4000', lat: -27.4705, lng: 153.026 },
  WA: { suburb: 'Perth', postcode: '6000', lat: -31.9523, lng: 115.8613 },
  SA: { suburb: 'Adelaide', postcode: '5000', lat: -34.9285, lng: 138.6007 },
  TAS: { suburb: 'Hobart', postcode: '7000', lat: -42.8821, lng: 147.3272 },
  ACT: { suburb: 'Canberra', postcode: '2601', lat: -35.2809, lng: 149.13 },
  NT: { suburb: 'Darwin City', postcode: '0800', lat: -12.4634, lng: 130.8456 },
};

const STATE_CAPITAL_ALIASES: Record<string, { suburbs: string[]; postcodes: string[] }> = {
  VIC: { suburbs: ['MELBOURNE'], postcodes: ['3000'] },
  NSW: { suburbs: ['SYDNEY'], postcodes: ['2000'] },
  QLD: { suburbs: ['BRISBANE', 'BRISBANE CITY'], postcodes: ['4000'] },
  WA: { suburbs: ['PERTH'], postcodes: ['6000'] },
  SA: { suburbs: ['ADELAIDE'], postcodes: ['5000'] },
  TAS: { suburbs: ['HOBART'], postcodes: ['7000'] },
  ACT: { suburbs: ['CANBERRA', 'CITY'], postcodes: ['2600', '2601'] },
  NT: { suburbs: ['DARWIN', 'DARWIN CITY'], postcodes: ['0800'] },
};

/**
 * Detect whether a coordinate pair is merely a generic state-capital fallback
 * (e.g. Melbourne CBD -37.8136, 144.9631) attached to a different suburb/postcode
 * (such as Fieldstone 3024 or Aintree 3336). Used by JobsService to self-heal
 * corrupted or premature fallback coordinates before routing & persistence.
 */
export function isStateCapitalFallbackCoord(params: {
  lat?: number | null;
  lng?: number | null;
  suburb?: string | null;
  state?: string | null;
  postcode?: string | null;
}): boolean {
  const lat = params.lat;
  const lng = params.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return false;
  }
  const suburb = normalizeText(params.suburb);
  const postcode = normalizePostcode(params.postcode);
  if (!suburb && !postcode) return false;

  for (const [st, cap] of Object.entries(STATE_CAPITAL_COORDS)) {
    if (Math.abs(lat - cap.lat) <= 0.0005 && Math.abs(lng - cap.lng) <= 0.0005) {
      const alias = STATE_CAPITAL_ALIASES[st];
      const matchesCapitalSuburb = Boolean(suburb && alias?.suburbs.includes(suburb));
      const matchesCapitalPostcode = Boolean(postcode && alias?.postcodes.includes(postcode));
      if (!matchesCapitalSuburb && !matchesCapitalPostcode) {
        return true;
      }
    }
  }
  return false;
}

type RawTuple = [string, string, string, number, number];

function normalizeText(value: string | null | undefined): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

function normalizePostcode(value: string | null | undefined): string {
  const digits = String(value ?? '').replace(/\D/g, '');
  return digits.length === 4 ? digits : '';
}

/**
 * In-memory Australian Suburb + Postcode locality & centroid lookup service.
 *
 * Uses the open CC BY 4.0 Australian postcodes/localities dataset (~18,500 rows)
 * so geocoding and suburb/postcode autocomplete work with zero external API cost
 * or extra hosting infrastructure. Designed as a single choke-point that can later
 * be fronted by self-hosted Pelias (G-NAF) without changing callers.
 */
@Injectable()
export class AuLocalityService {
  private readonly records: AuLocalityRecord[];
  private readonly byPostcode = new Map<string, AuLocalityRecord[]>();
  private readonly bySuburbState = new Map<string, AuLocalityRecord>();

  constructor() {
    const tuples = rawLocalities as unknown as RawTuple[];
    this.records = tuples.map(([postcode, suburb, state, lat, lng]) => ({
      postcode,
      suburb,
      state,
      lat,
      lng,
    }));

    for (const rec of this.records) {
      const list = this.byPostcode.get(rec.postcode);
      if (list) {
        list.push(rec);
      } else {
        this.byPostcode.set(rec.postcode, [rec]);
      }
      const key = `${normalizeText(rec.suburb)}|${rec.state}`;
      if (!this.bySuburbState.has(key)) {
        this.bySuburbState.set(key, rec);
      }
    }
  }

  /**
   * Resolve coordinates for an Australian address using suburb, state, and postcode.
   */
  resolveCoordinates(input: {
    suburb?: string | null;
    state?: string | null;
    postcode?: string | null;
  }): ResolvedLocality {
    const state = normalizeText(input.state);
    const suburb = normalizeText(input.suburb);
    const postcode = normalizePostcode(input.postcode);

    const pcMatches = postcode ? (this.byPostcode.get(postcode) ?? []) : [];
    const stateScopedPc = state
      ? pcMatches.filter((r) => r.state === state)
      : pcMatches;
    const candidates = stateScopedPc.length > 0 ? stateScopedPc : pcMatches;

    if (candidates.length > 0 && suburb) {
      const exact = candidates.find((r) => normalizeText(r.suburb) === suburb);
      if (exact) {
        return { ...exact, matchType: 'exact' };
      }
      const partial = candidates.find((r) => {
        const norm = normalizeText(r.suburb);
        return norm.startsWith(suburb) || suburb.startsWith(norm) || norm.includes(suburb);
      });
      if (partial) {
        return { ...partial, matchType: 'suburb_postcode' };
      }
    }

    if (suburb && state) {
      const bySuburb = this.bySuburbState.get(`${suburb}|${state}`);
      if (bySuburb) {
        return { ...bySuburb, matchType: 'suburb_state' };
      }
    }

    if (candidates.length > 0) {
      // Average centroid of all localities sharing this postcode
      let sumLat = 0;
      let sumLng = 0;
      for (const c of candidates) {
        sumLat += c.lat;
        sumLng += c.lng;
      }
      const first = candidates[0]!;
      return {
        postcode: first.postcode,
        suburb: first.suburb,
        state: first.state,
        lat: Number((sumLat / candidates.length).toFixed(5)),
        lng: Number((sumLng / candidates.length).toFixed(5)),
        matchType: 'postcode_centroid',
      };
    }

    const fallbackState = STATE_CAPITAL_COORDS[state] ? state : 'VIC';
    const cap = STATE_CAPITAL_COORDS[fallbackState]!;
    return {
      postcode: postcode || cap.postcode,
      suburb: input.suburb?.trim() || cap.suburb,
      state: fallbackState,
      lat: cap.lat,
      lng: cap.lng,
      matchType: 'state_fallback',
    };
  }

  /**
   * Autocomplete Australian suburbs/postcodes by query text (suburb name, postcode, or both).
   * - `state`: hard filter to a single state (optional).
   * - `preferState`: search all Australian states, ranking matches in `preferState` first.
   */
  searchLocalities(params: {
    q: string;
    state?: string | null;
    preferState?: string | null;
    limit?: number;
  }): AuLocalityRecord[] {
    const raw = params.q.trim();
    if (raw.length < 1) return [];

    const stateFilter = normalizeText(params.state);
    const preferState = stateFilter ? '' : normalizeText(params.preferState);
    const limit = Math.min(Math.max(1, params.limit ?? 10), 25);
    const tokens = normalizeText(raw).split(' ').filter(Boolean);
    const postcodeToken = tokens.find((t) => /^\d{1,4}$/.test(t)) ?? '';
    const textTokens = tokens.filter((t) => !/^\d{1,4}$/.test(t));
    const textQuery = textTokens.join(' ');

    const preferredPrefix: AuLocalityRecord[] = [];
    const otherPrefix: AuLocalityRecord[] = [];
    const preferredPartial: AuLocalityRecord[] = [];
    const otherPartial: AuLocalityRecord[] = [];

    for (const rec of this.records) {
      if (stateFilter && rec.state !== stateFilter) continue;

      if (postcodeToken && !rec.postcode.startsWith(postcodeToken)) {
        continue;
      }

      const isPreferred = Boolean(preferState && rec.state === preferState);
      let isPrefix = false;
      let isMatch = false;

      if (textQuery) {
        const normSuburb = normalizeText(rec.suburb);
        if (normSuburb.startsWith(textQuery)) {
          isMatch = true;
          isPrefix = true;
        } else if (normSuburb.includes(textQuery)) {
          isMatch = true;
        }
      } else {
        isMatch = true;
        isPrefix = rec.postcode === postcodeToken;
      }

      if (!isMatch) continue;

      if (isPrefix) {
        if (isPreferred) {
          if (preferredPrefix.length < limit) preferredPrefix.push(rec);
        } else if (otherPrefix.length < limit) {
          otherPrefix.push(rec);
        }
      } else if (isPreferred) {
        if (preferredPartial.length < limit) preferredPartial.push(rec);
      } else if (otherPartial.length < limit) {
        otherPartial.push(rec);
      }
    }

    return [
      ...preferredPrefix,
      ...otherPrefix,
      ...preferredPartial,
      ...otherPartial,
    ].slice(0, limit);
  }
}
