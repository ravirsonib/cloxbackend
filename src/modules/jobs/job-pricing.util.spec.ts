import {
  DEFAULT_VEHICLE_CLASSES,
  MAX_JOB_CHARGEABLE_WEIGHT_KG,
  chargeableWeightKg,
  isJobCargoOverLimit,
  isVehicleAdequateForJob,
  isVehicleClassAdequate,
  isVehicleClassCompatibleWithLoadTypes,
  licenceCoversVehicleClass,
  recommendVehicleClass,
  vehicleClassFitsCargo,
} from './job-pricing.util';
import { estimateRoute } from './routing.mock';

describe('job-pricing.util', () => {
  it('chargeable uses volumetric when larger', () => {
    expect(
      chargeableWeightKg({ deadWeightKg: 100, lengthCm: 200, widthCm: 100, heightCm: 100 }),
    ).toBe(500);
  });

  it('flags cargo over the 50 t chargeable cap', () => {
    expect(
      isJobCargoOverLimit({
        deadWeightKg: MAX_JOB_CHARGEABLE_WEIGHT_KG + 1,
        lengthCm: 120,
        widthCm: 80,
        heightCm: 80,
      }),
    ).toBe(true);
    expect(
      isJobCargoOverLimit({
        deadWeightKg: 100,
        lengthCm: 2000,
        widthCm: 500,
        heightCm: 500,
      }),
    ).toBe(true);
    expect(
      isJobCargoOverLimit({
        deadWeightKg: 800,
        lengthCm: 120,
        widthCm: 80,
        heightCm: 80,
      }),
    ).toBe(false);
  });

  it('recommends class from weight', () => {
    expect(recommendVehicleClass(400)).toBe('UTE');
    expect(recommendVehicleClass(800)).toBe('UTE');
    expect(recommendVehicleClass(1000)).toBe('UTE');
    expect(recommendVehicleClass(1001)).toBe('VAN_MWB');
    expect(recommendVehicleClass(2000)).toBe('RIGID_1_2T');
  });

  it('excludes incapable vehicle classes for REEFER, CONTAINERS, OVERSIZE, and HEAVY_MACHINERY', () => {
    expect(recommendVehicleClass(500, undefined, DEFAULT_VEHICLE_CLASSES, { loadTypes: ['REEFER'] })).toBe('REEFER');
    expect(recommendVehicleClass(15000, undefined, DEFAULT_VEHICLE_CLASSES, { loadTypes: ['REEFER'] })).toBe('SEMI');
    expect(
      recommendVehicleClass(
        12000,
        { lengthCm: 606, widthCm: 244, heightCm: 259 },
        DEFAULT_VEHICLE_CLASSES,
        { loadTypes: ['CONTAINERS'] },
      ),
    ).toBe('SEMI');
    expect(recommendVehicleClass(1200, undefined, DEFAULT_VEHICLE_CLASSES, { loadTypes: ['OVERSIZE'] })).toBe('FLATBED');
    expect(recommendVehicleClass(1200, undefined, DEFAULT_VEHICLE_CLASSES, { loadTypes: ['HEAVY_MACHINERY'] })).toBe('FLATBED');
    expect(isVehicleClassCompatibleWithLoadTypes('UTE', ['REEFER'])).toBe(false);
    expect(isVehicleClassCompatibleWithLoadTypes('RIGID_12_14', ['CONTAINERS'])).toBe(false);
    expect(isVehicleClassCompatibleWithLoadTypes('SEMI', ['CONTAINERS'])).toBe(true);
  });

  it('checks physical dimensions in vehicleClassFitsCargo', () => {
    const semi = DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'SEMI')!;
    const reefer = DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'REEFER')!;
    expect(vehicleClassFitsCargo(semi, 10000, { lengthCm: 1000, widthCm: 240, heightCm: 290 })).toBe(true);
    expect(vehicleClassFitsCargo(semi, 10000, { lengthCm: 1000, widthCm: 240, heightCm: 310 })).toBe(false);
    expect(vehicleClassFitsCargo(reefer, 10000, { lengthCm: 1100, widthCm: 240, heightCm: 250 })).toBe(false);
  });

  it('never recommends BDOUBLE for 5,000 kg loads when Rigid, Flatbed, or Semi can carry them', () => {
    // Standard 5,000 kg palletised load -> RIGID_3_4T
    expect(
      recommendVehicleClass(5000, { lengthCm: 582.5, widthCm: 233, heightCm: 120 }),
    ).toBe('RIGID_3_4T');
    // Tall 5,000 kg load (290 cm) -> FLATBED (not BDOUBLE)
    expect(
      recommendVehicleClass(5000, { lengthCm: 400, widthCm: 200, heightCm: 290 }),
    ).toBe('FLATBED');
    // Over-height 5,000 kg load (320 cm) -> FLATBED (not BDOUBLE / ROAD_TRAIN)
    expect(
      recommendVehicleClass(5000, { lengthCm: 400, widthCm: 200, heightCm: 320 }),
    ).toBe('FLATBED');
    // Over-width 5,000 kg load (260 cm) -> FLATBED (not BDOUBLE / ROAD_TRAIN)
    expect(
      recommendVehicleClass(5000, { lengthCm: 400, widthCm: 260, heightCm: 200 }),
    ).toBe('FLATBED');
    // High-cube 20ft container (5,000 kg, 289 cm tall) -> SEMI (not BDOUBLE)
    expect(
      recommendVehicleClass(
        5000,
        { lengthCm: 606, widthCm: 244, heightCm: 289 },
        DEFAULT_VEHICLE_CLASSES,
        { loadTypes: ['CONTAINERS'] },
      ),
    ).toBe('SEMI');
    // Genuine heavy / long load -> still BDOUBLE
    expect(recommendVehicleClass(26000)).toBe('BDOUBLE');
    expect(
      recommendVehicleClass(5000, { lengthCm: 1500, widthCm: 233, heightCm: 120 }),
    ).toBe('BDOUBLE');
  });

  it('blocks undersize', () => {
    expect(isVehicleClassAdequate('UTE', 'RIGID_1_2T')).toBe(false);
    expect(isVehicleClassAdequate('SEMI', 'RIGID_1_2T')).toBe(true);
  });

  it('allows UTE for 800 kg even when stored minClass is VAN (legacy ladder)', () => {
    expect(isVehicleAdequateForJob('UTE', 'VAN', 800)).toBe(true);
    expect(isVehicleAdequateForJob('UTE', 'SEMI', 800)).toBe(false);
    expect(isVehicleAdequateForJob('UTE', 'VAN', 1200)).toBe(false);
  });

  it('licence must cover vehicle class', () => {
    expect(licenceCoversVehicleClass('C', 'UTE')).toBe(true);
    expect(licenceCoversVehicleClass('C', 'SEMI')).toBe(false);
    expect(licenceCoversVehicleClass('HC', 'SEMI')).toBe(true);
    expect(licenceCoversVehicleClass('HC', 'BDOUBLE')).toBe(false);
    expect(licenceCoversVehicleClass('MC', 'BDOUBLE')).toBe(true);
    expect(licenceCoversVehicleClass('HR', 'RIGID_3_4T')).toBe(true);
    expect(licenceCoversVehicleClass('MR', 'RIGID_1_2T')).toBe(true);
  });
});

describe('routing.mock', () => {
  it('inserts fatigue break when long distance', () => {
    // ~400 km road ≈ > 5.25h at 60km/h with factor
    const a = { lat: -37.81, lng: 144.96 };
    const b = { lat: -33.86, lng: 151.21 }; // Melbourne → Sydney ~700+ km road
    const route = estimateRoute({ stops: [a, b], pricingModel: 'PER_KM' });
    expect(route.fatigueBreakMinutes).toBe(15);
    expect(route.mock).toBe(true);
  });

  it('hourly floors at 4 hours', () => {
    const a = { lat: -37.81, lng: 144.96 };
    const b = { lat: -37.82, lng: 144.97 };
    const route = estimateRoute({ stops: [a, b], pricingModel: 'HOURLY' });
    expect(route.billableHours).toBeGreaterThanOrEqual(4);
  });
});
