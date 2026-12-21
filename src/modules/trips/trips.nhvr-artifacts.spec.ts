import { TripsService } from './trips.service';

describe('TripsService NHVR >100 km rule & border-town classification', () => {
  const service = new TripsService(
    { isConnected: () => true } as never,
    { recordPlatform: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
  );

  const isNhvrRequired = (trip: {
    odometerStartKm?: number | null;
    odometerEndKm?: number | null;
    odometerGpsDistanceKm?: number | null;
    job?: {
      routeDistanceKm?: number | null;
      stops?: Array<{ state?: string | null }>;
    } | null;
  }) => (service as unknown as { isNhvrRequiredTrip: (t: typeof trip) => boolean }).isNhvrRequiredTrip(trip);

  it('treats <= 100 km as local even across AU state borders (e.g. Gold Coast QLD <-> Tweed Heads NSW)', () => {
    expect(
      isNhvrRequired({
        job: {
          routeDistanceKm: 15,
          stops: [{ state: 'QLD' }, { state: 'NSW' }],
        },
      }),
    ).toBe(false);

    expect(
      isNhvrRequired({
        job: {
          routeDistanceKm: 100,
          stops: [{ state: 'VIC' }, { state: 'VIC' }],
        },
      }),
    ).toBe(false);
  });

  it('requires NHVR Trip EWD strictly over 100 km', () => {
    expect(
      isNhvrRequired({
        job: {
          routeDistanceKm: 100.1,
          stops: [{ state: 'VIC' }, { state: 'VIC' }],
        },
      }),
    ).toBe(true);

    expect(
      isNhvrRequired({
        odometerStartKm: 1000,
        odometerEndKm: 1150,
        job: { routeDistanceKm: null, stops: [{ state: 'NSW' }, { state: 'NSW' }] },
      }),
    ).toBe(true);
  });
});
