import type { ValhallaCostingType, ValhallaRouteRequest } from './valhalla.types';

export type ValhallaRoutingProfile = {
  costing: ValhallaCostingType;
  costingOptions?: ValhallaRouteRequest['costing_options'];
};

const LIGHT_COMMERCIAL_CLASSES = new Set([
  'MOTORBIKE',
  'CAR',
  'UTE',
  'VAN_SWB',
  'VAN_MWB',
  'VAN',
]);

type TruckSpec = {
  height: number; // metres
  width: number; // metres
  length: number; // metres
  weight: number; // metric tons (GVM/GCM)
};

const AU_TRUCK_SPECS: Record<string, TruckSpec> = {
  RIGID_1_2T: { height: 3.0, width: 2.3, length: 6.5, weight: 8.0 },
  RIGID_3T: { height: 3.2, width: 2.4, length: 7.0, weight: 10.0 },
  RIGID_3_4T: { height: 3.4, width: 2.45, length: 8.0, weight: 15.0 },
  RIGID_4_6T: { height: 3.5, width: 2.45, length: 8.5, weight: 16.0 },
  RIGID_8_10T: { height: 3.8, width: 2.5, length: 10.5, weight: 22.0 },
  RIGID_12_14: { height: 4.0, width: 2.5, length: 12.5, weight: 26.0 },
  FLATBED: { height: 4.0, width: 2.5, length: 12.5, weight: 26.0 },
  REEFER: { height: 4.1, width: 2.5, length: 12.5, weight: 26.0 },
  CRANE: { height: 4.1, width: 2.5, length: 12.5, weight: 28.0 },
  SEMI: { height: 4.3, width: 2.5, length: 19.0, weight: 42.5 },
  CONTAINER: { height: 4.3, width: 2.5, length: 19.0, weight: 45.0 },
  BDOUBLE: { height: 4.3, width: 2.5, length: 26.0, weight: 62.5 },
  ROAD_TRAIN: { height: 4.3, width: 2.5, length: 36.5, weight: 85.0 },
};

/**
 * Resolve Australian heavy-vehicle Valhalla costing profile from vehicle class and DG flag.
 * - Utes & vans (<= 4.5t GVM) route as `auto` so they aren't detoured by heavy-vehicle bans.
 * - Rigids, semis, B-doubles & road trains route as `truck` with AU HVNL dimensions/mass
 *   and `hazmat` when Dangerous Goods are carried (avoids DG-restricted AU tunnels).
 */
export function resolveValhallaProfile(params: {
  vehicleClass?: string | null;
  requiresDg?: boolean;
}): ValhallaRoutingProfile {
  const code = params.vehicleClass?.trim().toUpperCase() ?? '';
  const hazmat = Boolean(params.requiresDg);

  if (code && LIGHT_COMMERCIAL_CLASSES.has(code)) {
    // Placarded DG loads still use truck costing with hazmat=true to avoid restricted tunnels.
    if (hazmat) {
      return {
        costing: 'truck',
        costingOptions: {
          truck: { height: 2.4, width: 2.0, length: 5.5, weight: 4.5, hazmat: true },
        },
      };
    }
    return { costing: 'auto' };
  }

  const spec = AU_TRUCK_SPECS[code];
  if (spec) {
    return {
      costing: 'truck',
      costingOptions: {
        truck: {
          height: spec.height,
          width: spec.width,
          length: spec.length,
          weight: spec.weight,
          ...(hazmat ? { hazmat: true } : {}),
        },
      },
    };
  }

  return {
    costing: 'truck',
    ...(hazmat ? { costingOptions: { truck: { hazmat: true } } } : {}),
  };
}
