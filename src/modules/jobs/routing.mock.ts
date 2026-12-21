/**
 * Mock Valhalla / routing for M6 local QA.
 * Replace with real Valhalla client when docker service is available.
 */

export type LatLng = { lat: number; lng: number };

function toRad(deg: number) {
  return (deg * Math.PI) / 180;
}

/** Haversine km. */
export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const ROAD_FACTOR = 1.3;
const AVG_SPEED_KMH = 60;
const FATIGUE_THRESHOLD_HOURS = 5.25;
const FATIGUE_BREAK_MINUTES = 15;
const HOURLY_FLOOR_HOURS = 4;

export type RouteSource = 'valhalla' | 'mock';
export type PricingRecommendationReason =
  | 'MULTI_STOP'
  | 'METRO_UNDER_100KM'
  | 'REGIONAL_OVER_100KM';

/** Australian metro/regional recommendation threshold (km): <= 100 km -> HOURLY, > 100 km -> PER_KM. */
export const RECOMMEND_HOURLY_MAX_KM = 100;

/** Single-stop routes strictly over this distance (km) must use PER_KM (AU linehaul lock). */
export const LINEHAUL_LOCK_KM = 250;

export function isSingleStopLinehaulLockedPerKm(params: {
  distanceKm: number;
  stopCount: number;
}): boolean {
  return (
    params.stopCount <= 2 &&
    Number.isFinite(params.distanceKm) &&
    params.distanceKm > LINEHAUL_LOCK_KM
  );
}

export function recommendPricingModel(params: {
  distanceKm: number;
  stopCount: number;
}): {
  recommendedPricingModel: 'HOURLY' | 'PER_KM';
  recommendationReason: PricingRecommendationReason;
} {
  if (params.stopCount > 2) {
    return {
      recommendedPricingModel: 'HOURLY',
      recommendationReason: 'MULTI_STOP',
    };
  }
  if (params.distanceKm <= RECOMMEND_HOURLY_MAX_KM) {
    return {
      recommendedPricingModel: 'HOURLY',
      recommendationReason: 'METRO_UNDER_100KM',
    };
  }
  return {
    recommendedPricingModel: 'PER_KM',
    recommendationReason: 'REGIONAL_OVER_100KM',
  };
}

export type RouteEstimate = {
  distanceKm: number;
  drivingMinutes: number;
  fatigueBreakMinutes: number;
  totalDurationMinutes: number;
  billableHours: number | null;
  mock: boolean;
  encodedPolyline?: string | null;
  routeSource?: RouteSource;
  hasToll?: boolean | null;
};

/**
 * Derive fatigue / billable hours from a real Valhalla road route result.
 * Preserves identical NHVR rest (>5.25 h → +15 min) and hourly floor/quarter-hour rules.
 */
export function routeFromValhalla(params: {
  distanceKm: number;
  drivingMinutes: number;
  encodedPolyline: string;
  pricingModel: 'PER_KM' | 'HOURLY';
  hourlyFloorHours?: number;
  hasToll?: boolean | null;
  extraHandlingMinutes?: number;
}): RouteEstimate {
  const { pricingModel, hourlyFloorHours = HOURLY_FLOOR_HOURS } = params;
  const km = Math.round(Math.max(0, params.distanceKm) * 10) / 10;
  const drivingMinutes = Math.max(0, Math.round(params.drivingMinutes));
  const handlingMinutes = Math.max(0, Math.round(params.extraHandlingMinutes ?? 0));
  const drivingHours = drivingMinutes / 60;
  const fatigueBreakMinutes =
    drivingHours > FATIGUE_THRESHOLD_HOURS ? FATIGUE_BREAK_MINUTES : 0;
  const totalDurationMinutes = drivingMinutes + fatigueBreakMinutes + handlingMinutes;
  const billableHours =
    pricingModel === 'HOURLY'
      ? Math.max(hourlyFloorHours, Math.ceil((totalDurationMinutes / 60) * 4) / 4)
      : null;

  return {
    distanceKm: km,
    drivingMinutes,
    fatigueBreakMinutes,
    totalDurationMinutes,
    billableHours,
    mock: false,
    encodedPolyline: params.encodedPolyline || null,
    routeSource: 'valhalla',
    hasToll: params.hasToll ?? null,
  };
}

/**
 * Derive duration / fatigue / billable from an effective distance (sender km or suggested).
 * Hourly jobs: billable hours = max(4, ceil(totalHours*4)/4).
 */
export function routeFromDistanceKm(
  distanceKm: number,
  pricingModel: 'PER_KM' | 'HOURLY',
  hourlyFloorHours: number = HOURLY_FLOOR_HOURS,
  extraHandlingMinutes: number = 0,
): RouteEstimate {
  const km = Math.round(Math.max(0, distanceKm) * 10) / 10;
  const handlingMinutes = Math.max(0, Math.round(extraHandlingMinutes));
  if (km <= 0) {
    const billable =
      pricingModel === 'HOURLY'
        ? Math.max(hourlyFloorHours, Math.ceil((handlingMinutes / 60) * 4) / 4)
        : null;
    return {
      distanceKm: 0,
      drivingMinutes: 0,
      fatigueBreakMinutes: 0,
      totalDurationMinutes: handlingMinutes,
      billableHours: billable,
      mock: true,
    };
  }

  const drivingMinutes = Math.round((km / AVG_SPEED_KMH) * 60);
  const drivingHours = drivingMinutes / 60;
  const fatigueBreakMinutes = drivingHours > FATIGUE_THRESHOLD_HOURS ? FATIGUE_BREAK_MINUTES : 0;
  const totalDurationMinutes = drivingMinutes + fatigueBreakMinutes + handlingMinutes;
  const billableHours =
    pricingModel === 'HOURLY'
      ? Math.max(hourlyFloorHours, Math.ceil((totalDurationMinutes / 60) * 4) / 4)
      : null;

  return {
    distanceKm: km,
    drivingMinutes,
    fatigueBreakMinutes,
    totalDurationMinutes,
    billableHours,
    mock: true,
  };
}

/**
 * Suggest route for ordered stops (mock Valhalla). Inserts unpaid 15 min rest when driving > 5.25 h.
 */
export function estimateRoute(params: {
  stops: LatLng[];
  pricingModel: 'PER_KM' | 'HOURLY';
  hourlyFloorHours?: number;
  extraHandlingMinutes?: number;
}): RouteEstimate {
  const { stops, pricingModel, hourlyFloorHours, extraHandlingMinutes = 0 } = params;
  if (stops.length < 2) {
    return routeFromDistanceKm(0, pricingModel, hourlyFloorHours, extraHandlingMinutes);
  }

  let distanceKm = 0;
  for (let i = 0; i < stops.length - 1; i += 1) {
    distanceKm += haversineKm(stops[i], stops[i + 1]) * ROAD_FACTOR;
  }
  distanceKm = Math.round(distanceKm * 10) / 10;
  return routeFromDistanceKm(distanceKm, pricingModel, hourlyFloorHours, extraHandlingMinutes);
}

/** Naive nearest-neighbour TSP for ≤4 stops (keeps first as start).
 * When stops have `stopType`, all PICKUPs are ordered before DROPOFFs
 * (TSP within each phase) so HOURLY runs never drop before remaining picks.
 */
export function orderStopsTspObjects<T extends LatLng & { stopType?: string }>(
  stops: T[],
): T[] {
  if (stops.length <= 2) return [...stops];

  const hasTypes = stops.some((s) => s.stopType === 'PICKUP' || s.stopType === 'DROPOFF');
  if (!hasTypes) {
    return nearestNeighbourOrder(stops);
  }

  const pickups = stops.filter((s) => s.stopType === 'PICKUP');
  const dropoffs = stops.filter((s) => s.stopType === 'DROPOFF');
  const other = stops.filter(
    (s) => s.stopType !== 'PICKUP' && s.stopType !== 'DROPOFF',
  );

  // Preserve first stop as start when it is a PICKUP (typical job start).
  let orderedPickups: T[];
  if (pickups.length > 0 && stops[0].stopType === 'PICKUP') {
    orderedPickups = nearestNeighbourOrder(pickups);
  } else if (pickups.length > 0) {
    orderedPickups = nearestNeighbourOrder(pickups);
  } else {
    orderedPickups = [];
  }

  // When pickups exist, NN-from last pickup (empty dropoffs → []).
  // Otherwise NN the dropoff list (also [] when empty).
  const orderedDropoffs =
    orderedPickups.length > 0
      ? nearestNeighbourOrderFrom(orderedPickups[orderedPickups.length - 1], dropoffs)
      : nearestNeighbourOrder(dropoffs);

  return [...orderedPickups, ...other, ...orderedDropoffs];
}

function nearestNeighbourOrder<T extends LatLng>(stops: T[]): T[] {
  if (stops.length <= 1) return [...stops];
  const remaining = stops.slice(1);
  const ordered: T[] = [stops[0]];
  while (remaining.length > 0) {
    const last = ordered[ordered.length - 1];
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const d = haversineKm(last, remaining[i]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    ordered.push(remaining.splice(bestIdx, 1)[0]);
  }
  return ordered;
}

function nearestNeighbourOrderFrom<T extends LatLng>(start: LatLng, stops: T[]): T[] {
  if (stops.length === 0) return [];
  const remaining = [...stops];
  const ordered: T[] = [];
  let cursor = start;
  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const d = haversineKm(cursor, remaining[i]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const next = remaining.splice(bestIdx, 1)[0];
    ordered.push(next);
    cursor = next;
  }
  return ordered;
}

/** @deprecated Prefer orderStopsTspObjects when stop identity matters. */
export function orderStopsTsp(stops: LatLng[]): LatLng[] {
  return orderStopsTspObjects(stops);
}
