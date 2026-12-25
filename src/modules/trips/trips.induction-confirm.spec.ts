import { BadRequestException } from '@nestjs/common';
import { PlatformRole, TripStatus } from '@prisma/client';
import { TripsService } from './trips.service';

describe('TripsService.confirmTripInduction reference rules', () => {
  const principal = { sub: 'user-drv-1', kind: 'user', role: PlatformRole.DRIVER } as never;
  const audit = { recordPlatform: jest.fn() };
  const config = { get: jest.fn() };
  const payments = {};
  const notifications = { notifyInductionConfirmed: jest.fn().mockResolvedValue({}) };

  function makeTrip(overrides: Record<string, unknown> = {}) {
    return {
      id: 'trip-1',
      jobId: 'job-1',
      status: TripStatus.PENDING_GATES,
      driverInductionConfirmedAt: null,
      driverInductionReference: null,
      driverInductionDeadlineAt: null,
      assignment: {
        driverId: 'drv-1',
        carrierCompany: { id: 'co-c', legalName: 'Carrier', email: 'c@example.com' },
      },
      job: {
        id: 'job-1',
        refCode: 'JOB-001',
        title: 'DC Delivery',
        requiresSiteInduction: true,
        siteInductionUrl: 'https://portal.rapidglobal.com/induct/123',
        siteInductionMode: 'REQUIRED_AFTER_AWARD',
        siteInductionNotes: null,
        siteInductionDeadlineHours: 24,
        pickupAt: new Date('2026-12-20T00:00:00Z'),
        senderCompany: { id: 'co-s', legalName: 'Sender', email: 's@example.com' },
        stops: [
          {
            id: 'stop-1',
            sequence: 0,
            stopType: 'PICKUP',
            label: 'Pickup',
            suburb: 'Dandenong',
            siteInductionUrl: null,
          },
        ],
      },
      stopProgress: [],
      ...overrides,
    };
  }

  function makeService(trip: Record<string, unknown>) {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-drv-1',
          role: PlatformRole.DRIVER,
          name: 'Sam Driver',
          driver: { id: 'drv-1', companyId: 'co-c' },
        }),
      },
      trip: {
        findFirst: jest.fn().mockResolvedValue(trip),
        findUnique: jest.fn().mockResolvedValue(trip),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          ...trip,
          driverInductionConfirmedAt: new Date(),
        }),
        update: jest.fn().mockResolvedValue(trip),
      },
      tripStopProgress: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'sp-1' }),
        update: jest.fn().mockResolvedValue({ id: 'sp-1' }),
        findMany: jest.fn().mockResolvedValue([{ jobStopId: 'stop-1' }]),
      },
      driverSiteInduction: {
        upsert: jest.fn().mockResolvedValue({ id: 'dsi-1' }),
      },
      company: { findUnique: jest.fn().mockResolvedValue(null) },
    };

    const svc = new TripsService(
      prisma as never,
      audit as never,
      config as never,
      payments as never,
      notifications as never,
    );
    return { svc, prisma };
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects portal job-level induction when inductionReference is missing or too short', async () => {
    const { svc } = makeService(makeTrip());
    await expect(
      svc.confirmTripInduction(principal, 'trip-1', { inductionReference: null }),
    ).rejects.toMatchObject({ response: { code: 'INDUCTION_REFERENCE_REQUIRED' } });

    await expect(
      svc.confirmTripInduction(principal, 'trip-1', { inductionReference: ' ' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      svc.confirmTripInduction(principal, 'trip-1', { inductionReference: 'A' }),
    ).rejects.toMatchObject({ response: { code: 'INDUCTION_REFERENCE_REQUIRED' } });
  });

  it('rejects per-stop portal induction when inductionReference is missing and accepts valid ID', async () => {
    const stopTrip = makeTrip({
      job: {
        ...makeTrip().job,
        siteInductionUrl: null,
        stops: [
          {
            id: 'stop-1',
            sequence: 0,
            stopType: 'PICKUP',
            label: 'Port Gate',
            suburb: 'Port Melbourne',
            siteInductionUrl: 'https://pegasus.example.com/site/42',
          },
        ],
      },
    });
    const { svc, prisma } = makeService(stopTrip);

    await expect(
      svc.confirmTripInduction(principal, 'trip-1', {
        jobStopId: 'stop-1',
        inductionReference: '',
      }),
    ).rejects.toMatchObject({ response: { code: 'INDUCTION_REFERENCE_REQUIRED' } });

    await svc.confirmTripInduction(principal, 'trip-1', {
      jobStopId: 'stop-1',
      inductionReference: 'PEG-44210',
    });
    expect(prisma.tripStopProgress.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          jobStopId: 'stop-1',
          driverInductionReference: 'PEG-44210',
        }),
      }),
    );
  });

  it('allows gate-only induction (no external URL) without inductionReference', async () => {
    const gateTrip = makeTrip({
      job: {
        ...makeTrip().job,
        requiresSiteInduction: true,
        siteInductionUrl: null,
      },
    });
    const { svc, prisma } = makeService(gateTrip);

    const res = await svc.confirmTripInduction(principal, 'trip-1', {
      inductionReference: null,
    });
    expect(prisma.trip.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'trip-1' },
        data: expect.objectContaining({
          driverInductionReference: null,
        }),
      }),
    );
    expect(res.gates.inductionRequired).toBe(true);
    expect(res.gates.inductionOk).toBe(true);
    expect(res.induction).toMatchObject({
      required: true,
      url: null,
      status: 'COMPLETED',
    });
  });

  it('sets gates.canStart=false and gates.inductionOk=false when induction is required and unconfirmed', async () => {
    const unconfirmedTrip = makeTrip({
      safetyPassedAt: new Date(),
      safetyFailedAt: null,
      massCheckOk: true,
      startedAt: null,
      driverInductionConfirmedAt: null,
      assignment: {
        status: 'LOCKED',
        driverId: 'drv-1',
        vehicleId: null,
        carrierCompany: { id: 'co-c', legalName: 'Carrier', email: 'c@example.com' },
      },
    });
    const { svc, prisma } = makeService(unconfirmedTrip);
    (prisma.trip as Record<string, unknown>).findMany = jest
      .fn()
      .mockResolvedValue([unconfirmedTrip]);
    (prisma as Record<string, unknown>).complianceDocument = {
      findFirst: jest.fn().mockResolvedValue({ id: 'doc-1' }),
    };

    const rows = await svc.listDriverTrips(principal);
    expect(rows).toHaveLength(1);
    expect(rows[0].gates.inductionRequired).toBe(true);
    expect(rows[0].gates.inductionOk).toBe(false);
    expect(rows[0].gates.canStart).toBe(false);
    expect(rows[0].induction).toMatchObject({
      required: true,
      url: 'https://portal.rapidglobal.com/induct/123',
      status: 'NOT_STARTED',
    });
  });
});
