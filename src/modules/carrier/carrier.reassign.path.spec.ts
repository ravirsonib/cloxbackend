import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  AssignmentStatus,
  CompanyStatus,
  DriverStatus,
  TripExceptionKind,
  TripExceptionStatus,
  TripStatus,
  VehicleStatus,
} from '@prisma/client';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { CarrierService } from './carrier.service';

const carrier: AuthenticatedPrincipal = {
  id: 'user-carrier',
  email: 'carrier@yopmail.com',
  role: 'TRANSPORT_COMPANY',
  kind: 'user',
  regionCodes: [],
  territoryCodes: [],
};

describe('CarrierService.reassignAssignment', () => {
  const audit = { recordPlatform: jest.fn() };
  const stripe = {
    isMockMode: jest.fn().mockReturnValue(true),
    createConnectAccount: jest.fn(),
    createAccountLink: jest.fn(),
    retrieveConnectAccount: jest.fn(),
  };
  const config = { get: () => undefined };
  const drivers = {
    createInviteToken: jest.fn(),
    sendInviteMail: jest.fn(),
    inviteUrl: jest.fn(),
  };

  function makeService(prisma: Record<string, unknown>) {
    return new CarrierService(
      prisma as never,
      audit as never,
      stripe as never,
      config as never,
      drivers as never,
      { sendRegistrationConfirmation: jest.fn().mockResolvedValue({ skipped: true }) } as never,
      { resolveInviteForRegister: jest.fn().mockResolvedValue({ referredByAdminUserId: null, inviteId: null, prospectId: null, homeRegionId: null }), markInviteAccepted: jest.fn() } as never,
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const lockedAssignment = {
    id: 'asg-1',
    status: AssignmentStatus.LOCKED,
    vehicleId: 'veh-old',
    driverId: 'drv-old',
    job: {
      id: 'job-1',
      minVehicleClass: 'RIGID_1_2T',
      title: 'Job',
      pickupAt: new Date('2026-12-01T02:00:00.000Z'),
      routeDurationMinutes: 120,
      routeFatigueBreakMinutes: 0,
    },
    trip: { id: 'trip-1', status: TripStatus.EN_ROUTE_PICKUP },
    vehicle: { id: 'veh-old', registration: 'OLD' },
    driver: { id: 'drv-old', user: { email: 'old@yopmail.com', name: 'Old' } },
  };

  /** Load assignment once, then free for busy checks. */
  function assignmentFindFirstFree() {
    return jest
      .fn()
      .mockResolvedValueOnce(lockedAssignment)
      .mockResolvedValue(null);
  }

  function freeScheduleAndBids() {
    return {
      driverScheduleEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      proposal: { findFirst: jest.fn().mockResolvedValue(null) },
    };
  }

  it('404 when assignment missing', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-carrier',
          company: {
            id: 'co-c',
            type: 'CARRIER',
            status: CompanyStatus.BID_ELIGIBLE,
          },
        }),
      },
      assignment: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    await expect(
      makeService(prisma).reassignAssignment(carrier, 'asg-1', {
        vehicleId: '11111111-1111-1111-1111-111111111111',
        driverId: '22222222-2222-2222-2222-222222222222',
        reason: 'Breakdown',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects undersized vehicle class', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-carrier',
          company: {
            id: 'co-c',
            type: 'CARRIER',
            status: CompanyStatus.BID_ELIGIBLE,
          },
        }),
      },
      assignment: { findFirst: jest.fn().mockResolvedValue(lockedAssignment) },
      tripException: { findFirst: jest.fn().mockResolvedValue(null) },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-new',
          companyId: 'co-c',
          status: VehicleStatus.ACTIVE,
          vehicleClass: 'UTE',
        }),
      },
    };
    try {
      await makeService(prisma).reassignAssignment(carrier, 'asg-1', {
        vehicleId: '11111111-1111-1111-1111-111111111111',
        driverId: '22222222-2222-2222-2222-222222222222',
        reason: 'Breakdown',
      });
      fail('expected BadRequestException');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'VEHICLE_CLASS_UNDERSIZE',
      });
    }
  });

  it('blocks direct reassign when open trip exception exists', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-carrier',
          company: {
            id: 'co-c',
            type: 'CARRIER',
            status: CompanyStatus.BID_ELIGIBLE,
          },
        }),
      },
      assignment: { findFirst: jest.fn().mockResolvedValue(lockedAssignment) },
      tripException: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ex-1',
          status: TripExceptionStatus.AWAITING_CARRIER,
          kind: TripExceptionKind.VEHICLE_BREAKDOWN,
        }),
      },
    };

    try {
      await makeService(prisma).reassignAssignment(carrier, 'asg-1', {
        vehicleId: '11111111-1111-1111-1111-111111111111',
        driverId: '22222222-2222-2222-2222-222222222222',
        reason: 'Breakdown on highway',
      });
      fail('expected BadRequestException');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'USE_EXCEPTION_REASSIGN',
        exceptionId: 'ex-1',
      });
    }
  });

  it('allows reassign during exception resolution bypass', async () => {
    const tripUpdate = jest.fn().mockResolvedValue({});
    const assignmentUpdate = jest.fn().mockResolvedValue({
      id: 'asg-1',
      status: AssignmentStatus.LOCKED,
      vehicleId: 'veh-new',
      driverId: 'drv-new',
      vehicle: {
        id: 'veh-new',
        registration: 'NEW',
        vehicleClass: 'RIGID_1_2T',
        status: VehicleStatus.ACTIVE,
      },
      driver: {
        id: 'drv-new',
        status: DriverStatus.ACTIVE,
        user: { email: 'new@yopmail.com', name: 'New' },
      },
      trip: { id: 'trip-1', status: TripStatus.EN_ROUTE_PICKUP },
      job: {
        id: 'job-1',
        title: 'Job',
        status: 'ASSIGNED',
        minVehicleClass: 'RIGID_1_2T',
      },
    });
    const tripExceptionFindFirst = jest.fn();

    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-carrier',
          company: {
            id: 'co-c',
            type: 'CARRIER',
            status: CompanyStatus.BID_ELIGIBLE,
          },
        }),
      },
      assignment: {
        findFirst: assignmentFindFirstFree(),
        update: assignmentUpdate,
      },
      tripException: { findFirst: tripExceptionFindFirst },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-new',
          companyId: 'co-c',
          status: VehicleStatus.ACTIVE,
          vehicleClass: 'RIGID_1_2T',
        }),
      },
      driver: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'drv-new',
          companyId: 'co-c',
          status: DriverStatus.ACTIVE,
          licenceClass: 'MR',
          licenceExpiry: new Date('2099-01-01'),
          nhvrAcknowledgedAt: new Date('2026-01-01'),
        }),
      },
      complianceDocument: {
        findFirst: jest.fn().mockResolvedValue({ id: 'doc-ok' }),
      },
      ...freeScheduleAndBids(),
      trip: { update: tripUpdate },
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          assignment: { update: assignmentUpdate },
          trip: { update: tripUpdate },
        }),
      ),
    };

    const result = await makeService(prisma).reassignAssignment(
      carrier,
      'asg-1',
      {
        vehicleId: '11111111-1111-1111-1111-111111111111',
        driverId: '22222222-2222-2222-2222-222222222222',
        reason: 'Exception VEHICLE_BREAKDOWN',
      },
      { allowExceptionResolution: true },
    );

    expect(tripExceptionFindFirst).not.toHaveBeenCalled();
    expect(result.safetyReset).toBe(true);
  });

  it('reassigns and resets safety when driver changes', async () => {
    const tripUpdate = jest.fn().mockResolvedValue({});
    const assignmentUpdate = jest.fn().mockResolvedValue({
      id: 'asg-1',
      status: AssignmentStatus.LOCKED,
      vehicleId: 'veh-new',
      driverId: 'drv-new',
      vehicle: {
        id: 'veh-new',
        registration: 'NEW',
        vehicleClass: 'RIGID_1_2T',
        status: VehicleStatus.ACTIVE,
      },
      driver: {
        id: 'drv-new',
        status: DriverStatus.ACTIVE,
        user: { email: 'new@yopmail.com', name: 'New' },
      },
      trip: { id: 'trip-1', status: TripStatus.EN_ROUTE_PICKUP },
      job: {
        id: 'job-1',
        title: 'Job',
        status: 'ASSIGNED',
        minVehicleClass: 'RIGID_1_2T',
      },
    });

    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-carrier',
          company: {
            id: 'co-c',
            type: 'CARRIER',
            status: CompanyStatus.BID_ELIGIBLE,
          },
        }),
      },
      assignment: {
        findFirst: assignmentFindFirstFree(),
        update: assignmentUpdate,
      },
      tripException: { findFirst: jest.fn().mockResolvedValue(null) },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-new',
          companyId: 'co-c',
          status: VehicleStatus.ACTIVE,
          vehicleClass: 'RIGID_1_2T',
        }),
      },
      driver: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'drv-new',
          companyId: 'co-c',
          status: DriverStatus.ACTIVE,
          licenceClass: 'MR',
          licenceExpiry: new Date('2099-01-01'),
          nhvrAcknowledgedAt: new Date('2026-01-01'),
        }),
      },
      ...freeScheduleAndBids(),
      complianceDocument: {
        findFirst: jest.fn().mockResolvedValue({ id: 'doc-ok' }),
      },
      trip: { update: tripUpdate },
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          assignment: { update: assignmentUpdate },
          trip: { update: tripUpdate },
        }),
      ),
    };

    const result = await makeService(prisma).reassignAssignment(carrier, 'asg-1', {
      vehicleId: '11111111-1111-1111-1111-111111111111',
      driverId: '22222222-2222-2222-2222-222222222222',
      reason: 'Crew change on highway',
    });

    expect(result.safetyReset).toBe(true);
    expect(result.trip?.status).toBe(TripStatus.PENDING_GATES);
    expect(tripUpdate).toHaveBeenCalledWith({
      where: { id: 'trip-1' },
      data: expect.objectContaining({
        status: TripStatus.PENDING_GATES,
        safetyPassedAt: null,
        safetyFailedAt: null,
        startedAt: null,
      }),
    });
    expect(audit.recordPlatform).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'assignment.reassigned',
        metadata: expect.objectContaining({
          driverChanged: true,
          safetyReset: true,
          reason: 'Crew change on highway',
        }),
      }),
    );
  });

  it('rejects reassign when replacement driver is busy on another assignment', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-carrier',
          company: {
            id: 'co-c',
            type: 'CARRIER',
            status: CompanyStatus.BID_ELIGIBLE,
          },
        }),
      },
      assignment: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(lockedAssignment)
          .mockResolvedValueOnce(null) // vehicle free
          .mockResolvedValueOnce({ id: 'asg-other', jobId: 'job-other', status: AssignmentStatus.LOCKED }),
      },
      tripException: { findFirst: jest.fn().mockResolvedValue(null) },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-new',
          companyId: 'co-c',
          status: VehicleStatus.ACTIVE,
          vehicleClass: 'RIGID_1_2T',
        }),
      },
      driver: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'drv-new',
          companyId: 'co-c',
          status: DriverStatus.ACTIVE,
          licenceClass: 'MR',
          licenceExpiry: new Date('2099-01-01'),
          nhvrAcknowledgedAt: new Date('2026-01-01'),
        }),
      },
      complianceDocument: {
        findFirst: jest.fn().mockResolvedValue({ id: 'doc-ok' }),
      },
      driverScheduleEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      proposal: { findFirst: jest.fn().mockResolvedValue(null) },
    };

    await expect(
      makeService(prisma).reassignAssignment(carrier, 'asg-1', {
        vehicleId: '11111111-1111-1111-1111-111111111111',
        driverId: '22222222-2222-2222-2222-222222222222',
        reason: 'Swap to busy driver',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects completed trip', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-carrier',
          company: {
            id: 'co-c',
            type: 'CARRIER',
            status: CompanyStatus.BID_ELIGIBLE,
          },
        }),
      },
      assignment: {
        findFirst: jest.fn().mockResolvedValue({
          ...lockedAssignment,
          trip: { id: 'trip-1', status: TripStatus.COMPLETED },
        }),
      },
    };
    await expect(
      makeService(prisma).reassignAssignment(carrier, 'asg-1', {
        vehicleId: '11111111-1111-1111-1111-111111111111',
        driverId: '22222222-2222-2222-2222-222222222222',
        reason: 'Too late',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([TripStatus.AT_PICKUP, TripStatus.IN_TRANSIT, TripStatus.AT_DROPOFF])(
    'blocks direct reassign once trip is %s (requires Trip Exception)',
    async (status) => {
      const prisma = {
        isConnected: () => true,
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'user-carrier',
            company: {
              id: 'co-c',
              type: 'CARRIER',
              status: CompanyStatus.BID_ELIGIBLE,
            },
          }),
        },
        assignment: {
          findFirst: jest.fn().mockResolvedValue({
            ...lockedAssignment,
            trip: { id: 'trip-1', status },
          }),
        },
      };

      try {
        await makeService(prisma).reassignAssignment(carrier, 'asg-1', {
          vehicleId: '11111111-1111-1111-1111-111111111111',
          driverId: '22222222-2222-2222-2222-222222222222',
          reason: 'Crew swap on route',
        });
        fail('expected BadRequestException');
      } catch (err) {
        expect(err).toBeInstanceOf(BadRequestException);
        expect((err as BadRequestException).getResponse()).toMatchObject({
          code: 'REASSIGN_REQUIRES_EXCEPTION',
          tripStatus: status,
        });
      }
    },
  );
});
