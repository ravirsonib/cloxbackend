import type { JobRouteEstimateInput } from '../../shared/types';
import { AuLocalityService } from '../geolocation/au-locality.service';
import { JobsService } from './jobs.service';

const stops: JobRouteEstimateInput['stops'] = [
  {
    sequence: 0,
    stopType: 'PICKUP',
    addressLine: '1 Collins St',
    suburb: 'Melbourne',
    state: 'VIC',
    postcode: '3000',
    lat: -37.8136,
    lng: 144.9631,
  },
  {
    sequence: 1,
    stopType: 'DROPOFF',
    addressLine: '100 Airport Dr',
    suburb: 'Tullamarine',
    state: 'VIC',
    postcode: '3045',
    lat: -37.669,
    lng: 144.841,
  },
];

describe('JobsService previewRoute', () => {
  function makeService() {
    return new JobsService(
      { isConnected: () => true } as never,
      { recordPlatform: jest.fn() } as never,
      { getBookingEligibility: jest.fn() } as never,
      { acceptProposal: jest.fn() } as never,
    );
  }

  it('suggests positive distance from pickup + drop', async () => {
    const service = makeService();
    const route = await service.previewRoute({ pricingModel: 'PER_KM', stops });
    expect(route.distanceKm).toBeGreaterThan(0);
    expect(route.durationMinutes).toBeGreaterThan(0);
    expect(route.billableHours).toBeNull();
    expect(route.mock).toBe(true);
  });

  it('suggests hourly billable floor for short hops', async () => {
    const service = makeService();
    const route = await service.previewRoute({
      pricingModel: 'HOURLY',
      stops: [
        stops[0],
        {
          ...stops[1],
          lat: -37.82,
          lng: 144.97,
          suburb: 'Richmond',
          postcode: '3121',
          addressLine: '50 Swan St',
        },
      ],
    });
    expect(route.billableHours).toBe(4);
  });

  it('uses Valhalla route when available and returns encodedPolyline, hasToll, and recommendation', async () => {
    const valhalla = {
      isEnabled: true,
      getRoute: jest.fn().mockResolvedValue({
        encodedPolyline: 'abc_polyline6',
        distanceKm: 23.45,
        durationMin: 28,
        hasToll: true,
      }),
    };
    const service = new JobsService(
      { isConnected: () => true } as never,
      { recordPlatform: jest.fn() } as never,
      { getBookingEligibility: jest.fn() } as never,
      { acceptProposal: jest.fn() } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      valhalla as never,
    );
    const route = await service.previewRoute({ pricingModel: 'PER_KM', stops });
    expect(valhalla.getRoute).toHaveBeenCalledTimes(1);
    expect(route.mock).toBe(false);
    expect(route.routeSource).toBe('valhalla');
    expect(route.encodedPolyline).toBe('abc_polyline6');
    expect(route.distanceKm).toBe(23.5);
    expect(route.drivingMinutes).toBe(28);
    expect(route.hasToll).toBe(true);
    expect(route.recommendedPricingModel).toBe('HOURLY');
    expect(route.recommendationReason).toBe('METRO_UNDER_100KM');
    expect(route.estimateExGstCents).toBeGreaterThan(0);
    expect(route.estimateExGstCents).toBeLessThanOrEqual(route.estimateIncGstCents);
  });

  it('recommends PER_KM for single A->B over 100 km, and HOURLY for multi-stop over 100 km', async () => {
    const valhalla = {
      isEnabled: true,
      getRoute: jest.fn().mockResolvedValue({
        encodedPolyline: 'regional_poly6',
        distanceKm: 150,
        durationMin: 115,
        hasToll: false,
      }),
    };
    const service = new JobsService(
      { isConnected: () => true } as never,
      { recordPlatform: jest.fn() } as never,
      { getBookingEligibility: jest.fn() } as never,
      { acceptProposal: jest.fn() } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      valhalla as never,
    );
    const regional = await service.previewRoute({ pricingModel: 'PER_KM', stops });
    expect(regional.recommendedPricingModel).toBe('PER_KM');
    expect(regional.recommendationReason).toBe('REGIONAL_OVER_100KM');
    expect(regional.hasToll).toBe(false);

    const multiStop = await service.previewRoute({
      pricingModel: 'PER_KM',
      stops: [
        stops[0],
        stops[1],
        {
          ...stops[1],
          sequence: 2,
          addressLine: '200 High St',
          suburb: 'Bendigo',
          postcode: '3550',
          lat: -36.757,
          lng: 144.2794,
        },
      ],
    });
    expect(multiStop.recommendedPricingModel).toBe('HOURLY');
    expect(multiStop.recommendationReason).toBe('MULTI_STOP');
  });

  it('falls back to mock route when Valhalla returns null', async () => {
    const valhalla = {
      isEnabled: true,
      getRoute: jest.fn().mockResolvedValue(null),
    };
    const service = new JobsService(
      { isConnected: () => true } as never,
      { recordPlatform: jest.fn() } as never,
      { getBookingEligibility: jest.fn() } as never,
      { acceptProposal: jest.fn() } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      valhalla as never,
    );
    const route = await service.previewRoute({ pricingModel: 'PER_KM', stops });
    expect(valhalla.getRoute).toHaveBeenCalledTimes(1);
    expect(route.mock).toBe(true);
    expect(route.routeSource).toBe('mock');
    expect(route.encodedPolyline).toBeNull();
    expect(route.distanceKm).toBeGreaterThan(0);
  });

  it('passes vehicle-class-specific costing and hazmat flag to Valhalla', async () => {
    const valhalla = {
      isEnabled: true,
      getRoute: jest.fn().mockResolvedValue({
        encodedPolyline: 'semi_dg_poly6',
        distanceKm: 520,
        durationMin: 360,
        hasToll: true,
      }),
    };
    const service = new JobsService(
      { isConnected: () => true } as never,
      { recordPlatform: jest.fn() } as never,
      { getBookingEligibility: jest.fn() } as never,
      { acceptProposal: jest.fn() } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      valhalla as never,
    );

    await service.previewRoute({
      pricingModel: 'PER_KM',
      stops,
      vehicleClass: 'SEMI',
      requiresDg: true,
    });
    expect(valhalla.getRoute).toHaveBeenCalledWith(
      expect.any(Array),
      'truck',
      expect.objectContaining({
        truck: expect.objectContaining({ height: 4.3, weight: 42.5, hazmat: true }),
      }),
    );

    valhalla.getRoute.mockClear();
    await service.previewRoute({
      pricingModel: 'PER_KM',
      stops,
      vehicleClass: 'UTE',
      requiresDg: false,
    });
    expect(valhalla.getRoute).toHaveBeenCalledWith(expect.any(Array), 'auto', undefined);
  });

  it('self-heals state-capital fallback coords on non-capital stops so distance never collapses to 0 km', async () => {
    const localities = new AuLocalityService();
    const service = new JobsService(
      { isConnected: () => true } as never,
      { recordPlatform: jest.fn() } as never,
      { getBookingEligibility: jest.fn() } as never,
      { acceptProposal: jest.fn() } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      localities,
    );

    // Reproduces QA bug: Melbourne 3000, Fieldstone 3024, and Aintree 3336 all poisoned with Melbourne CBD anchor
    const route = await service.previewRoute({
      pricingModel: 'HOURLY',
      stops: [
        {
          sequence: 0,
          stopType: 'PICKUP',
          addressLine: '100 Collins St',
          suburb: 'Melbourne',
          state: 'VIC',
          postcode: '3000',
          lat: -37.8136,
          lng: 144.9631,
        },
        {
          sequence: 1,
          stopType: 'PICKUP',
          addressLine: '20 Fieldstone Rd',
          suburb: 'Fieldstone',
          state: 'VIC',
          postcode: '3024',
          lat: -37.8136,
          lng: 144.9631,
        },
        {
          sequence: 2,
          stopType: 'DROPOFF',
          addressLine: '50 Frontier Ave',
          suburb: 'Aintree',
          state: 'VIC',
          postcode: '3336',
          lat: -37.8136,
          lng: 144.9631,
        },
      ],
    });

    expect(route.distanceKm).toBeGreaterThan(25);
    expect(route.durationMinutes).toBeGreaterThan(20);
  });

  it('self-heals duplicate non-capital coordinates shared across distinct suburbs', async () => {
    const localities = new AuLocalityService();
    const service = new JobsService(
      { isConnected: () => true } as never,
      { recordPlatform: jest.fn() } as never,
      { getBookingEligibility: jest.fn() } as never,
      { acceptProposal: jest.fn() } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      localities,
    );

    const route = await service.previewRoute({
      pricingModel: 'PER_KM',
      stops: [
        {
          sequence: 0,
          stopType: 'PICKUP',
          addressLine: '20 Fieldstone Rd',
          suburb: 'Fieldstone',
          state: 'VIC',
          postcode: '3024',
          lat: -37.75046,
          lng: 144.64994,
        },
        {
          sequence: 1,
          stopType: 'DROPOFF',
          addressLine: '200 High St',
          suburb: 'Bendigo',
          state: 'VIC',
          postcode: '3550',
          lat: -37.75046,
          lng: 144.64994,
        },
      ],
    });

    expect(route.distanceKm).toBeGreaterThan(100);
  });
});
