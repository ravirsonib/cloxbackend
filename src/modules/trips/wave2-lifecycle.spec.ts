import { ConflictException, ForbiddenException } from '@nestjs/common';
import { AssignmentStatus, JobStatus, TripStatus } from '@prisma/client';
import { AppRole } from '../../shared/types';
import { resolveJobEditMode } from '../jobs/job-edit-mode';
import { TripsService } from './trips.service';

describe('Wave 2 Marketplace Lifecycle, POD, CoR & Exception Regression Suite', () => {
  describe('QA-OPS-01: Bait-and-switch edit lock', () => {
    it('returns NONE edit mode when job is ASSIGNED with PENDING assignment', () => {
      const res = resolveJobEditMode({
        status: JobStatus.ASSIGNED,
        assignment: { status: AssignmentStatus.PENDING },
        trip: null,
      });
      expect(res.mode).toBe('NONE');
    });
  });

  describe('QA-OPS-02 & QA-OPS-08: POD geofence coupling, spoofed GPS quarantine, CoR payload & pre-start guards', () => {
    const driverPrincipal = {
      id: 'usr-drv-1',
      email: 'drv@clox.com.au',
      role: AppRole.DRIVER,
      kind: 'user' as const,
      regionCodes: [],
      territoryCodes: [],
    };

    function makeTripsService(prisma: Record<string, any>) {
      return new TripsService(
        prisma as never,
        { recordPlatform: jest.fn() } as never,
        { get: () => undefined } as never,
        {} as never,
        {} as never,
      );
    }

    it('derives legal payload from (gvmKg - tareKg) and blocks overloaded massCheck (QA-OPS-08)', async () => {
      const prisma: Record<string, any> = {
        isConnected: () => true,
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'usr-drv-1',
            driver: { id: 'drv-1', status: 'ACTIVE' },
          }),
        },
        trip: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'trip-1',
            safetyPassedAt: new Date(),
            safetyFailedAt: null,
            startedAt: null,
            surcharges: [],
            assignment: {
              driverId: 'drv-1',
              vehicle: { gvmKg: 3500, tareKg: 2000 }, // legal payload = 1500 kg
            },
            job: { stops: [] },
          }),
        },
      };
      const svc = makeTripsService(prisma);
      await expect(
        svc.massCheck(driverPrincipal, 'trip-1', { actualMassKg: 5000, online: true }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('blocks startTrip when trip is in BREAKDOWN status (QA-OPS-08)', async () => {
      const prisma: Record<string, any> = {
        isConnected: () => true,
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'usr-drv-1',
            driver: { id: 'drv-1', status: 'ACTIVE' },
          }),
        },
        trip: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'trip-1',
            status: TripStatus.BREAKDOWN,
            assignment: { status: AssignmentStatus.LOCKED, driverId: 'drv-1' },
            job: { stops: [] },
          }),
        },
      };
      const svc = makeTripsService(prisma);
      await expect(
        svc.startTrip(driverPrincipal, 'trip-1', { online: true, odometerStartKm: 1000 }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('blocks startTrip when mandatory site induction is unconfirmed (QA-OPS-08)', async () => {
      const prisma: Record<string, any> = {
        isConnected: () => true,
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'usr-drv-1',
            driver: { id: 'drv-1', status: 'ACTIVE' },
          }),
        },
        trip: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'trip-1',
            status: TripStatus.PENDING_GATES,
            driverInductionConfirmedAt: null,
            assignment: { status: AssignmentStatus.LOCKED, driverId: 'drv-1' },
            job: { requiresSiteInduction: true, stops: [] },
          }),
        },
      };
      const svc = makeTripsService(prisma);
      await expect(
        svc.startTrip(driverPrincipal, 'trip-1', { online: true, odometerStartKm: 1000 }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('quarantines IMPOSSIBLE_SPEED (>220 km/h) GPS ping instead of advancing geofence (QA-OPS-02)', async () => {
      const prevTime = new Date(Date.now() - 10_000); // 10s ago
      const prisma: Record<string, any> = {
        isConnected: () => true,
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'usr-drv-1',
            driver: { id: 'drv-1', status: 'ACTIVE' },
          }),
        },
        trip: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'trip-1',
            jobId: 'job-1',
            status: TripStatus.IN_TRANSIT,
            startedAt: new Date(Date.now() - 60_000),
            onBreak: false,
            assignment: { driverId: 'drv-1', vehicleId: 'veh-1', carrierCompanyId: 'co-1' },
            job: { stops: [] },
          }),
        },
        tripLocationSample: {
          // Melbourne (-37.8136, 144.9631) -> Sydney (-33.8688, 151.2093) in 10 seconds!
          findFirst: jest.fn().mockResolvedValue({
            lat: -37.8136,
            lng: 144.9631,
            recordedAt: prevTime,
          }),
          create: jest.fn().mockResolvedValue({ id: 'loc-1' }),
        },
      };
      const svc = makeTripsService(prisma);
      const evalSpy = jest.spyOn(svc as any, 'evaluateGeofence');

      const res = await svc.postLocation(driverPrincipal, 'trip-1', {
        lat: -33.8688,
        lng: 151.2093,
      });

      expect(evalSpy).not.toHaveBeenCalled();
      expect((res as { geofence?: { quarantined?: boolean } }).geofence?.quarantined).toBe(true);
    });

    it('blocks submitPodSignature when drop-off arrivalRecorded is false (QA-OPS-02)', async () => {
      const prisma: Record<string, any> = {
        isConnected: () => true,
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'usr-drv-1',
            driver: { id: 'drv-1', status: 'ACTIVE' },
          }),
        },
        trip: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'trip-1',
            startedAt: new Date(),
            surcharges: [],
            assignment: { driverId: 'drv-1' },
            job: { stops: [{ id: 'stop-drop', stopType: 'DROPOFF' }] },
          }),
        },
        surcharge: { count: jest.fn().mockResolvedValue(0) },
        tripStopProgress: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'prog-1',
            podStatus: 'PENDING',
            arrivalRecorded: false,
          }),
        },
      };
      const svc = makeTripsService(prisma);
      jest.spyOn(svc as any, 'assertReadyForPod').mockResolvedValue(undefined);

      await expect(
        svc.submitPodSignature(driverPrincipal, 'trip-1', {
          jobStopId: 'stop-drop',
          signerName: 'Bob Receiver',
          receiverPresentAttested: true,
          signatureDataUrl: 'data:image/png;base64,' + 'A'.repeat(400),
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
