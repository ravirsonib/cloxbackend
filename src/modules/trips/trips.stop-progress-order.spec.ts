import { AssignmentStatus, JobStatus, TripStatus } from '@prisma/client';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { TripsService } from './trips.service';

const driverPrincipal: AuthenticatedPrincipal = {
  id: 'user-driver',
  email: 'driver@yopmail.com',
  role: 'DRIVER',
  kind: 'user',
  regionCodes: [],
  territoryCodes: [],
};

describe('TripsService stopProgress ordering', () => {
  const audit = { recordPlatform: jest.fn() };
  const payments = { createSurcharge: jest.fn(), chargeSurcharge: jest.fn() };
  const notifications = {
    notifyTripApproaching: jest.fn(),
    notifyTripAtDropoff: jest.fn(),
    notifyPodFinalized: jest.fn(),
    notifyTripCompletionDocuments: jest.fn(),
  };

  function makeService(prisma: Record<string, unknown>) {
    return new TripsService(
      prisma as never,
      audit as never,
      { get: () => undefined } as never,
      payments as never,
      notifications as never,
    );
  }

  it('returns stopsProgress strictly sorted by jobStop.sequence even when DB rows arrive out of order (#0, #2, #1)', async () => {
    const trip = {
      id: 'trip-multi',
      jobId: 'job-multi',
      status: TripStatus.IN_TRANSIT,
      safetyPassedAt: new Date(),
      safetyFailedAt: null,
      safetyNotes: null,
      declaredMassKg: 4000,
      actualMassKg: 4000,
      massCheckOk: true,
      massCheckedAt: new Date(),
      massOverDeclared: false,
      onBreak: false,
      breakStartedAt: null,
      startedAt: new Date(),
      completedAt: null,
      job: {
        title: 'Multi-pickup multi-dropoff',
        status: JobStatus.IN_TRANSIT,
        siteManeuverability: null,
        siteFacility: null,
        deadWeightKg: 4000,
        chargeableWeightKg: 4000,
        stops: [
          {
            id: 'stop-0',
            sequence: 0,
            stopType: 'PICKUP',
            label: null,
            addressLine: '10 Industrial Rd',
            suburb: 'Dandenong',
            state: 'VIC',
            postcode: '3175',
            receiverName: null,
            weightKg: 2000,
            lat: -37.98,
            lng: 145.21,
          },
          {
            id: 'stop-1',
            sequence: 1,
            stopType: 'PICKUP',
            label: null,
            addressLine: '42 Boundary Rd',
            suburb: 'Laverton North',
            state: 'VIC',
            postcode: '3026',
            receiverName: null,
            weightKg: 2000,
            lat: -37.83,
            lng: 144.78,
          },
          {
            id: 'stop-2',
            sequence: 2,
            stopType: 'DROPOFF',
            label: null,
            addressLine: '5 Moorabool St',
            suburb: 'Geelong',
            state: 'VIC',
            postcode: '3220',
            receiverName: 'Sam Receiver',
            weightKg: 4000,
            lat: -38.15,
            lng: 144.36,
          },
        ],
      },
      assignment: {
        status: AssignmentStatus.LOCKED,
        vehicleId: 'veh-1',
        driverId: 'drv-1',
        vehicle: { label: 'Truck 1', registration: 'ABC123', vehicleClass: 'HR' },
      },
      locations: [],
      // Intentionally out of order (#0, #2, #1) — reproducing the notifyApproaching bug
      stopProgress: [
        {
          id: 'p-0',
          jobStopId: 'stop-0',
          insideCount: 2,
          currentlyInside: false,
          enteredAt: new Date(),
          exitedAt: new Date(),
          waitStartedAt: null,
          freeWaitEndsAt: null,
          waitOverageMinutes: 0,
          arrivalRecorded: true,
          jobStop: { sequence: 0, stopType: 'PICKUP', suburb: 'Dandenong', lat: -37.98, lng: 145.21 },
        },
        {
          id: 'p-2',
          jobStopId: 'stop-2',
          insideCount: 0,
          currentlyInside: false,
          enteredAt: null,
          exitedAt: null,
          waitStartedAt: null,
          freeWaitEndsAt: null,
          waitOverageMinutes: 0,
          arrivalRecorded: false,
          approachingNotifiedAt: new Date(),
          jobStop: { sequence: 2, stopType: 'DROPOFF', suburb: 'Geelong', lat: -38.15, lng: 144.36 },
        },
        {
          id: 'p-1',
          jobStopId: 'stop-1',
          insideCount: 2,
          currentlyInside: true,
          enteredAt: new Date(),
          exitedAt: null,
          waitStartedAt: null,
          freeWaitEndsAt: null,
          waitOverageMinutes: 0,
          arrivalRecorded: true,
          jobStop: { sequence: 1, stopType: 'PICKUP', suburb: 'Laverton North', lat: -37.83, lng: 144.78 },
        },
      ],
      surcharges: [],
    };

    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-driver',
          driver: { id: 'drv-1', licenceDocumentId: 'doc-lic' },
        }),
      },
      vehicle: {
        findUnique: jest.fn().mockResolvedValue({ id: 'veh-1', rwcDocumentId: 'doc-rwc' }),
      },
      complianceDocument: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      trip: {
        findFirst: jest.fn().mockResolvedValue(trip),
      },
      tripException: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    const result = await makeService(prisma).getDriverTrip(driverPrincipal, 'trip-multi');

    expect(result.stopsProgress.map((p) => p.stop?.sequence)).toEqual([0, 1, 2]);
    expect(result.stopsProgress.map((p) => p.stop?.stopType)).toEqual([
      'PICKUP',
      'PICKUP',
      'DROPOFF',
    ]);
    expect(result.job?.stops[0]?.addressLine).toBe('10 Industrial Rd');
    expect(result.job?.stops[2]?.receiverName).toBe('Sam Receiver');
  });

  it('resets trip status from AT_DROPOFF back to IN_TRANSIT when exiting Drop-off 1 with Drop-off 2 remaining', async () => {
    const tripUpdate = jest.fn().mockResolvedValue({ id: 'trip-2d', status: TripStatus.IN_TRANSIT });
    const progressUpdate = jest.fn().mockResolvedValue({
      id: 'p-d1',
      jobStopId: 'drop-1',
      insideCount: 2,
      currentlyInside: false,
      enteredAt: new Date(Date.now() - 600_000),
      exitedAt: new Date(),
      waitOverageMinutes: 0,
      arrivalRecorded: true,
      freeWaitEndsAt: null,
    });

    const prisma = {
      isConnected: () => true,
      policyVersion: { findFirst: jest.fn().mockResolvedValue(null) },
      trip: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'trip-2d',
          jobId: 'job-2d',
          status: TripStatus.AT_DROPOFF,
          startedAt: new Date(),
          job: {
            stops: [
              { id: 'drop-1', sequence: 0, stopType: 'DROPOFF', lat: -38.15, lng: 144.36 },
              { id: 'drop-2', sequence: 1, stopType: 'DROPOFF', lat: -37.56, lng: 143.85 },
            ],
          },
          stopProgress: [
            {
              id: 'p-d1',
              jobStopId: 'drop-1',
              insideCount: 1,
              currentlyInside: false,
              enteredAt: new Date(Date.now() - 600_000),
              exitedAt: null,
              waitOverageMinutes: 0,
              arrivalRecorded: true,
              freeWaitEndsAt: null,
            },
          ],
        }),
        update: tripUpdate,
      },
      tripStopProgress: {
        update: progressUpdate,
      },
    };

    await makeService(prisma).evaluateGeofence(
      'trip-2d',
      { lat: -38.10, lng: 144.40 }, // well outside drop-1
      'user-driver',
    );

    expect(tripUpdate).toHaveBeenCalledWith({
      where: { id: 'trip-2d' },
      data: { status: TripStatus.IN_TRANSIT },
    });
  });

  it('does not auto-notify approaching for a drop-off while an earlier pickup is unfinished', async () => {
    const prisma = {
      isConnected: () => true,
      trip: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'trip-mp',
          jobId: 'job-mp',
          status: TripStatus.IN_TRANSIT,
          startedAt: new Date(),
          onBreak: false,
          job: {
            stops: [
              { id: 'pick-1', sequence: 0, stopType: 'PICKUP', lat: -37.98, lng: 145.21 },
              { id: 'pick-2', sequence: 1, stopType: 'PICKUP', lat: -37.83, lng: 144.78 },
              { id: 'drop-1', sequence: 2, stopType: 'DROPOFF', lat: -37.8136, lng: 144.9631 },
            ],
          },
          stopProgress: [
            {
              id: 'p-1',
              jobStopId: 'pick-1',
              arrivalRecorded: true,
              enteredAt: new Date(),
              exitedAt: new Date(),
            },
            // pick-2 is NOT finished yet!
          ],
        }),
      },
    };

    const service = new TripsService(
      prisma as never,
      audit as never,
      {
        get: (key: string) => {
          if (key === 'APPROACHING_ETA_MIN_MINUTES') return 15;
          if (key === 'APPROACHING_ETA_MAX_MINUTES') return 30;
          if (key === 'APPROACHING_ETA_SPEED_KMH') return 40;
          return undefined;
        },
      } as never,
      payments as never,
      notifications as never,
    );

    await (
      service as unknown as {
        maybeAutoNotifyApproaching: (
          tripId: string,
          pt: { lat: number; lng: number },
        ) => Promise<void>;
      }
    ).maybeAutoNotifyApproaching('trip-mp', { lat: -37.6636, lng: 144.9631 });

    expect(notifications.notifyTripApproaching).not.toHaveBeenCalled();
  });
});
