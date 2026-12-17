import { SurchargeKind, TripStatus } from '@prisma/client';
import { DEFAULT_GEOFENCE_POLICY } from './geofence.util';
import { TripsService } from './trips.service';

describe('TripsService geofence waiting dwell leftover', () => {
  const audit = { recordPlatform: jest.fn() };
  const payments = {
    createSurcharge: jest.fn().mockResolvedValue({
      id: 's-wait',
      kind: SurchargeKind.WAITING,
      amountIncGstCents: 550,
    }),
    chargeSurcharge: jest.fn(),
  };

  function makeService(prisma: Record<string, unknown>) {
    return new TripsService(
prisma as never,
      audit as never,
      { get: () => undefined } as never,
      payments as never,
      {
        notifyTripApproaching: jest.fn().mockResolvedValue({ sentTo: [], results: [] }),
        notifyTripAtDropoff: jest.fn().mockResolvedValue({ sentTo: [], results: [] }),
        notifyPodFinalized: jest.fn().mockResolvedValue({ sentTo: [], results: [] }),
      } as never,
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('creates WAITING surcharge when inside past freeWaitEndsAt', async () => {
    const freeWaitEndsAt = new Date(Date.now() - 10 * 60_000);
    const progress = {
      id: 'prog-1',
      jobStopId: 'stop-1',
      insideCount: 3,
      currentlyInside: true,
      enteredAt: new Date(Date.now() - 40 * 60_000),
      exitedAt: null as Date | null,
      freeWaitEndsAt,
      waitOverageMinutes: 0,
      arrivalRecorded: true,
    };
    const afterInside = {
      ...progress,
      insideCount: 4,
      waitOverageMinutes: 10,
    };
    const prisma = {
      policyVersion: {
        findFirst: jest.fn().mockResolvedValue({
          payload: {
            ...DEFAULT_GEOFENCE_POLICY,
            radiusMeters: 50_000,
            antiBounceSamples: 3,
          },
        }),
      },
      trip: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'trip-1',
          jobId: 'job-1',
          startedAt: new Date(),
          status: TripStatus.AT_PICKUP,
          job: {
            stops: [
              {
                id: 'stop-1',
                lat: -37.8136,
                lng: 144.9631,
                stopType: 'PICKUP',
                sequence: 0,
              },
            ],
          },
          stopProgress: [progress],
        }),
      },
      tripStopProgress: {
        update: jest
          .fn()
          .mockResolvedValueOnce(afterInside)
          .mockResolvedValueOnce({ ...afterInside, waitOverageMinutes: 10 }),
      },
    };

    const result = await makeService(prisma).evaluateGeofence(
      'trip-1',
      { lat: -37.8136, lng: 144.9631 },
      'user-driver',
    );

    expect(result).toMatchObject({
      activeStopId: 'stop-1',
      inside: true,
      stopType: 'PICKUP',
    });
    expect(result?.waitOverageMinutes).toBeGreaterThan(0);
    expect(payments.createSurcharge).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'job-1',
        tripId: 'trip-1',
        kind: SurchargeKind.WAITING,
        chargeNow: false,
        idempotencyKey: 'waiting:trip-1:stop-1',
        stopProgressId: 'prog-1',
      }),
    );
    expect(result?.surcharge).toMatchObject({ id: 's-wait' });
  });

  it('applies vehicle class waiting rate override (case-insensitive) when present', async () => {
    const freeWaitEndsAt = new Date(Date.now() - 10 * 60_000);
    const progress = {
      id: 'prog-2',
      jobStopId: 'stop-2',
      insideCount: 3,
      currentlyInside: true,
      enteredAt: new Date(Date.now() - 70 * 60_000),
      exitedAt: null as Date | null,
      freeWaitEndsAt,
      waitOverageMinutes: 0,
      arrivalRecorded: true,
    };
    const prisma = {
      policyVersion: {
        findFirst: jest.fn().mockResolvedValue({
          payload: {
            ...DEFAULT_GEOFENCE_POLICY,
            radiusMeters: 50_000,
            antiBounceSamples: 3,
            waitingCentsPerMinuteIncGst: 165,
          },
        }),
      },
      vehicleClassConfig: {
        findUnique: jest.fn().mockResolvedValue({
          freeWaitPickupMinutes: 60,
          freeWaitDropMinutes: 90,
          waitingCentsPerMinuteIncGst: 250,
        }),
      },
      trip: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'trip-2',
          jobId: 'job-2',
          startedAt: new Date(),
          status: TripStatus.AT_PICKUP,
          assignment: { vehicle: { vehicleClass: ' bdouble ' } },
          job: {
            minVehicleClass: 'SEMI',
            stops: [
              {
                id: 'stop-2',
                lat: -37.8136,
                lng: 144.9631,
                stopType: 'PICKUP',
                sequence: 0,
              },
            ],
          },
          stopProgress: [progress],
        }),
      },
      tripStopProgress: {
        update: jest
          .fn()
          .mockResolvedValueOnce({ ...progress, insideCount: 4 })
          .mockResolvedValueOnce({ ...progress, insideCount: 4, waitOverageMinutes: 10 }),
      },
    };

    await makeService(prisma).evaluateGeofence(
      'trip-2',
      { lat: -37.8136, lng: 144.9631 },
      'user-driver',
    );

    expect(prisma.vehicleClassConfig.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { code: 'BDOUBLE' } }),
    );
    expect(payments.createSurcharge).toHaveBeenCalledWith(
      expect.objectContaining({
        amountIncGstCents: 2500,
      }),
    );
  });

  it('does not create a $0.00 WAITING surcharge when waiting rate is 0', async () => {
    const freeWaitEndsAt = new Date(Date.now() - 10 * 60_000);
    const progress = {
      id: 'prog-3',
      jobStopId: 'stop-3',
      insideCount: 3,
      currentlyInside: true,
      enteredAt: new Date(Date.now() - 40 * 60_000),
      exitedAt: null as Date | null,
      freeWaitEndsAt,
      waitOverageMinutes: 0,
      arrivalRecorded: true,
    };
    const prisma = {
      policyVersion: {
        findFirst: jest.fn().mockResolvedValue({
          payload: {
            ...DEFAULT_GEOFENCE_POLICY,
            radiusMeters: 50_000,
            antiBounceSamples: 3,
            waitingCentsPerMinuteIncGst: 0,
          },
        }),
      },
      trip: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'trip-3',
          jobId: 'job-3',
          startedAt: new Date(),
          status: TripStatus.AT_PICKUP,
          job: {
            stops: [
              {
                id: 'stop-3',
                lat: -37.8136,
                lng: 144.9631,
                stopType: 'PICKUP',
                sequence: 0,
              },
            ],
          },
          stopProgress: [progress],
        }),
      },
      tripStopProgress: {
        update: jest
          .fn()
          .mockResolvedValueOnce({ ...progress, insideCount: 4 })
          .mockResolvedValueOnce({ ...progress, insideCount: 4, waitOverageMinutes: 10 }),
      },
    };

    const result = await makeService(prisma).evaluateGeofence(
      'trip-3',
      { lat: -37.8136, lng: 144.9631 },
      'user-driver',
    );

    expect(result?.waitOverageMinutes).toBeGreaterThan(0);
    expect(payments.createSurcharge).not.toHaveBeenCalled();
    expect(result?.surcharge).toBeNull();
  });
});
