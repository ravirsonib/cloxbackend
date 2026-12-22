import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  CompanyStatus,
  CompanyType,
  DriverStatus,
  JobStatus,
  VehicleStatus,
} from '@prisma/client';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { MatchingService } from './matching.service';

const carrierPrincipal: AuthenticatedPrincipal = {
  id: 'user-carrier',
  email: 'carrier@yopmail.com',
  role: 'TRANSPORT_COMPANY',
  kind: 'user',
  regionCodes: [],
  territoryCodes: [],
};

function carrierUser(overrides?: {
  capabilities?: string[];
  serviceRegionCodes?: string[];
  homeRegionCode?: string | null;
  vehicles?: Array<{ vehicleClass: string | null; status: VehicleStatus }>;
}) {
  return {
    id: 'user-carrier',
    company: {
      id: 'co-carrier',
      type: CompanyType.CARRIER,
      status: CompanyStatus.BID_ELIGIBLE,
      capabilities: overrides?.capabilities ?? ['DG', 'REEFER', 'OVERSIZE'],
      serviceRegionCodes: overrides?.serviceRegionCodes ?? [],
      homeRegion:
        overrides?.homeRegionCode === null
          ? null
          : { code: overrides?.homeRegionCode ?? 'VIC' },
      vehicles: overrides?.vehicles ?? [
        { vehicleClass: 'SEMI', status: VehicleStatus.ACTIVE },
      ],
      drivers: [],
    },
  };
}

function boardJob(partial: {
  id: string;
  requiresDg?: boolean;
  requiresReefer?: boolean;
  requiresOversize?: boolean;
  minVehicleClass?: string | null;
  originRegionCode?: string | null;
  estimateIncGstCents?: number | null;
  rateFloorIncGstCents?: number | null;
}) {
  return {
    id: partial.id,
    title: partial.id,
    status: JobStatus.BIDDING,
    pricingModel: 'PER_KM',
    minVehicleClass: partial.minVehicleClass ?? 'UTE',
    requiresDg: partial.requiresDg ?? false,
    requiresReefer: partial.requiresReefer ?? false,
    requiresOversize: partial.requiresOversize ?? false,
    chargeableWeightKg: 100,
    routeDistanceKm: 10,
    routeDurationMinutes: 20,
    routeFatigueBreakMinutes: 0,
    billableHours: null,
    estimateIncGstCents:
      partial.estimateIncGstCents === undefined ? 10_000 : partial.estimateIncGstCents,
    rateFloorIncGstCents: partial.rateFloorIncGstCents ?? null,
    marketplacePriority: false,
    rescueDiscountPercent: null,
    pickupAt: new Date('2026-10-10T10:00:00.000Z'),
    publishedAt: new Date('2026-10-06T10:00:00.000Z'),
    originRegion: partial.originRegionCode
      ? { code: partial.originRegionCode }
      : null,
    stops: [{ stopType: 'PICKUP', suburb: 'Melbourne' }],
    proposals: [{ id: 'existing-prop', amountIncGstCents: 12_200 }],
  };
}

function stubJobsService(quoteIncGstCents = 50_000) {
  return {
    getMinBaseCents: jest.fn().mockResolvedValue(20_000),
    quoteForVehicleClass: jest.fn().mockResolvedValue({
      estimateIncGstCents: quoteIncGstCents,
      ratesClassCode: 'UTE',
      usedLegacyFallback: false,
    }),
  };
}

describe('MatchingService leftover paths', () => {
  it('listBoard filters REEFER/OVERSIZE and maps null estimate + alreadyBid', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(
          carrierUser({
            capabilities: ['DG'],
            serviceRegionCodes: [],
            homeRegionCode: 'VIC',
          }),
        ),
      },
      job: {
        findMany: jest.fn().mockResolvedValue([
          boardJob({ id: 'job-reefer', requiresReefer: true, originRegionCode: 'VIC' }),
          boardJob({ id: 'job-over', requiresOversize: true, originRegionCode: 'VIC' }),
          boardJob({
            id: 'job-ok',
            originRegionCode: 'VIC',
            estimateIncGstCents: null,
          }),
        ]),
      },
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      stubJobsService() as never,
    );

    const result = await service.listBoard(carrierPrincipal);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({
      id: 'job-ok',
      estimateIncGstCents: null,
      estimateNetToCarrierCents: null,
      alreadyBid: true,
      myBidIncGstCents: 12_200,
      myNetToCarrierCents: 8_540,
      displayNetToCarrierCents: 8_540,
    });
  });

  it('listBoard min bid uses published hard floor, not inflated market estimate', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(
          carrierUser({
            capabilities: ['DG'],
            serviceRegionCodes: ['VIC'],
            homeRegionCode: 'VIC',
          }),
        ),
      },
      job: {
        findMany: jest.fn().mockResolvedValue([
          boardJob({
            id: 'job-floor',
            originRegionCode: 'VIC',
            estimateIncGstCents: 1_894_320,
            rateFloorIncGstCents: 442_008,
          }),
        ]),
      },
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      stubJobsService(1_894_320) as never,
    );

    const result = await service.listBoard(carrierPrincipal);
    expect(result.jobs[0]?.minBidIncGstCents).toBe(442_008);
    expect(result.jobs[0]?.minBidNetToCarrierCents).toBe(Math.round((442_008 * 70) / 100));
  });

  it('previewBidMinimum anchors floor to job required class and returns non-blocking advisory for larger truck', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(
          carrierUser({
            capabilities: [],
            serviceRegionCodes: ['VIC'],
            homeRegionCode: 'VIC',
          }),
        ),
      },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-big',
          vehicleClass: 'RIGID_12_14',
        }),
      },
    };
    const jobsService = {
      ...stubJobsService(409_200),
      assertJobOpenForBidding: jest.fn().mockResolvedValue({
        id: 'job-480km',
        pricingModel: 'PER_KM',
        pricingVehicleClass: 'RIGID_3_4T',
        minVehicleClass: 'RIGID_3_4T',
        routeDistanceKm: 480,
        billableHours: null,
        pickupAt: new Date('2026-12-23T02:00:00.000Z'),
        requiresReefer: false,
        requiresDg: false,
        requiresMezzanineFloor: false,
        isBackhaul: false,
        estimateIncGstCents: 203_280,
        rescueDiscountPercent: null,
        senderCompanyId: 'co-s',
        stops: [{ stopType: 'PICKUP', state: 'VIC' }],
      }),
    };
    const rateFloor = {
      calculate: jest.fn().mockImplementation(async (args: { vehicleClassCode: string }) => {
        if (args.vehicleClassCode === 'RIGID_3_4T') {
          return {
            floorExGstCents: 63_840,
            floorIncGstCents: 70_224,
            versionId: 'rf-v1',
            breakdown: {},
          };
        }
        return {
          floorExGstCents: 84_000,
          floorIncGstCents: 92_400,
          versionId: 'rf-v1',
          breakdown: {},
        };
      }),
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      jobsService as never,
      undefined,
      undefined,
      undefined,
      rateFloor as never,
    );

    const preview = await service.previewBidMinimum(carrierPrincipal, 'job-480km', 'veh-big');
    expect(preview.vehicleClass).toBe('RIGID_12_14');
    expect(preview.floorVehicleClass).toBe('RIGID_3_4T');
    expect(preview.minBidIncGstCents).toBe(70_224);
    expect(preview.minBidNetToCarrierCents).toBe(Math.round((70_224 * 70) / 100));
    expect(preview.selectedVehicleFloorIncGstCents).toBe(92_400);
    expect(preview.selectedVehicleFloorNetToCarrierCents).toBe(Math.round((92_400 * 70) / 100));
  });

  it('listBoard prefers bid net over estimate net when alreadyBid', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(
          carrierUser({
            capabilities: ['DG'],
            serviceRegionCodes: ['VIC'],
            homeRegionCode: 'VIC',
          }),
        ),
      },
      job: {
        findMany: jest.fn().mockResolvedValue([
          boardJob({
            id: 'job-bid',
            originRegionCode: 'VIC',
            estimateIncGstCents: 1_040_375,
          }),
        ]),
      },
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      stubJobsService() as never,
    );

    const result = await service.listBoard(carrierPrincipal);
    expect(result.jobs[0]).toMatchObject({
      estimateNetToCarrierCents: 728_263,
      myBidIncGstCents: 12_200,
      myNetToCarrierCents: 8_540,
      displayNetToCarrierCents: 8_540,
    });
  });

  it('listBoard matches via homeRegion when serviceRegionCodes empty', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(
          carrierUser({
            capabilities: [],
            serviceRegionCodes: [],
            homeRegionCode: 'NSW',
          }),
        ),
      },
      job: {
        findMany: jest.fn().mockResolvedValue([
          boardJob({ id: 'job-nsw', originRegionCode: 'NSW' }),
          boardJob({ id: 'job-vic', originRegionCode: 'VIC' }),
        ]),
      },
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      stubJobsService() as never,
    );

    const result = await service.listBoard(carrierPrincipal);
    expect(result.jobs.map((j) => j.id)).toEqual(['job-nsw']);
  });

  it('requireCarrierCompany 404 when company missing', async () => {
    const prisma = {
      isConnected: () => true,
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'u', company: null }) },
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      {} as never,
    );
    await expect(service.listBoard(carrierPrincipal)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('submitProposal rejects JOB_NOT_ELIGIBLE, BID_BELOW_MIN_BASE, duplicate', async () => {
    const openJob = {
      id: 'job-1',
      status: JobStatus.BIDDING,
      pricingModel: 'HOURLY' as const,
      minVehicleClass: 'SEMI',
      requiresDg: true,
      requiresReefer: false,
      requiresOversize: false,
      originRegion: { code: 'VIC' },
    };
    const baseInput = {
      jobId: 'job-1',
      vehicleId: 'veh-1',
      driverId: 'drv-1',
      amountIncGstCents: 1_000,
      etaMinutes: 60,
    };

    const proposal = { findFirst: jest.fn(), create: jest.fn() };
    const job = { update: jest.fn() };
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(
          carrierUser({
            capabilities: [],
            serviceRegionCodes: ['VIC'],
          }),
        ),
      },
      vehicle: { findFirst: jest.fn() },
      driver: { findFirst: jest.fn() },
      proposal,
      assignment: { findFirst: jest.fn().mockResolvedValue(null) },
      complianceDocument: {
        findFirst: jest.fn().mockResolvedValue({ id: 'doc-ok' }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'rwc-ok',
            status: 'APPROVED',
            expiresAt: null,
            vehicleUnitId: null,
          },
        ]),
      },
      job,
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ proposal, job }),
      ),
    };
    const carrierService = {
      getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }),
    };
    const jobsService = {
      assertJobOpenForBidding: jest.fn().mockResolvedValue(openJob),
      getMinBaseCents: jest.fn().mockResolvedValue(20_000),
      quoteForVehicleClass: jest.fn().mockResolvedValue({
        estimateIncGstCents: 15_000,
        ratesClassCode: 'SEMI',
        usedLegacyFallback: false,
      }),
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      carrierService as never,
      jobsService as never,
    );

    try {
      await service.submitProposal(carrierPrincipal, baseInput);
      fail('expected JOB_NOT_ELIGIBLE');
    } catch (err) {
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        code: 'JOB_NOT_ELIGIBLE',
      });
    }

    // Eligible carrier but bid below min
    prisma.user.findUnique.mockResolvedValue(
      carrierUser({
        capabilities: ['DG'],
        serviceRegionCodes: ['VIC'],
      }),
    );
    prisma.vehicle.findFirst.mockResolvedValue({
      id: 'veh-1',
      vehicleClass: 'SEMI',
      status: VehicleStatus.ACTIVE,
      combinationConfig: 'SEMI',
      registration: 'SEMI1',
      units: [
        { id: 'unit-pm', role: 'POWERED', registration: 'SEMI1' },
        { id: 'unit-t1', role: 'TRAILER_1', registration: 'TRL1' },
      ],
    });
    prisma.complianceDocument.findMany.mockResolvedValue([
      {
        id: 'rwc-pm',
        status: 'APPROVED',
        expiresAt: null,
        vehicleUnitId: 'unit-pm',
      },
      {
        id: 'rwc-t1',
        status: 'APPROVED',
        expiresAt: null,
        vehicleUnitId: 'unit-t1',
      },
    ]);
    prisma.driver.findFirst.mockResolvedValue({
      id: 'drv-1',
      status: DriverStatus.ACTIVE,
      licenceClass: 'HC',
      licenceExpiry: new Date('2030-01-01T00:00:00.000Z'),
      nhvrAcknowledgedAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    try {
      await service.submitProposal(carrierPrincipal, baseInput);
      fail('expected BID_BELOW_MIN_BASE');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'BID_BELOW_MIN_BASE',
        minBaseCents: 22_000,
      });
    }
    expect(jobsService.getMinBaseCents).toHaveBeenCalledWith('HOURLY');

    // Duplicate proposal — re-checked inside $transaction (not crew open-bid filter).
    prisma.proposal.findFirst.mockImplementation(
      async (args?: { where?: Record<string, unknown> }) => {
        const where = args?.where ?? {};
        if ('vehicleId' in where || 'driverId' in where) return null;
        if ('jobId' in where && 'carrierCompanyId' in where) {
          return { id: 'prop-old' };
        }
        return null;
      },
    );
    await expect(
      service.submitProposal(carrierPrincipal, {
        ...baseInput,
        amountIncGstCents: 50_000,
      }),
    ).rejects.toThrow(/Already submitted a proposal/);
  });

  it('submitProposal rejects undersized vehicle class', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(
          carrierUser({
            capabilities: [],
            serviceRegionCodes: ['VIC'],
            vehicles: [{ vehicleClass: 'SEMI', status: VehicleStatus.ACTIVE }],
          }),
        ),
      },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-1',
          vehicleClass: 'UTE',
          status: VehicleStatus.ACTIVE,
        }),
      },
      driver: { findFirst: jest.fn() },
      proposal: { findFirst: jest.fn(), create: jest.fn() },
      job: { update: jest.fn() },
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      {
        assertJobOpenForBidding: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: JobStatus.BIDDING,
          pricingModel: 'PER_KM',
          minVehicleClass: 'SEMI',
          requiresDg: false,
          requiresReefer: false,
          requiresOversize: false,
          originRegion: { code: 'VIC' },
        }),
        getMinBaseCents: jest.fn().mockResolvedValue(5_000),
      } as never,
    );

    try {
      await service.submitProposal(carrierPrincipal, {
        jobId: 'job-1',
        vehicleId: 'veh-1',
        driverId: 'drv-1',
        amountIncGstCents: 50_000,
        etaMinutes: 30,
      });
      fail('expected VEHICLE_CLASS_UNDERSIZE');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'VEHICLE_CLASS_UNDERSIZE',
      });
    }
  });

  it('submitProposal anchors hard floor to job required class when carrier bids with a larger truck', async () => {
    const openJob = {
      id: 'job-480km',
      status: JobStatus.BIDDING,
      pricingModel: 'PER_KM' as const,
      pricingVehicleClass: 'RIGID_3_4T',
      minVehicleClass: 'RIGID_3_4T',
      chargeableWeightKg: 4000,
      routeDistanceKm: 480,
      billableHours: null,
      pickupAt: new Date('2026-12-23T02:00:00.000Z'),
      requiresDg: false,
      requiresReefer: false,
      requiresOversize: false,
      requiresMezzanineFloor: false,
      isBackhaul: false,
      estimateIncGstCents: 203_280,
      rescueDiscountPercent: null,
      senderCompanyId: 'co-s',
      originRegion: { code: 'VIC' },
      stops: [{ stopType: 'PICKUP', state: 'VIC' }],
    };
    const proposal = {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(async (args: { data: Record<string, unknown> }) => ({
        id: 'prop-created',
        ...args.data,
      })),
    };
    const job = {
      update: jest.fn(),
      findUnique: jest.fn().mockResolvedValue(null),
    };
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(
          carrierUser({
            capabilities: [],
            serviceRegionCodes: ['VIC'],
            vehicles: [{ vehicleClass: 'RIGID_12_14', status: VehicleStatus.ACTIVE }],
          }),
        ),
      },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-big',
          vehicleClass: 'RIGID_12_14',
          status: VehicleStatus.ACTIVE,
          combinationConfig: 'RIGID',
          registration: 'BIG12T',
          units: [{ id: 'u1', role: 'POWERED', registration: 'BIG12T' }],
        }),
      },
      driver: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'drv-hr',
          status: DriverStatus.ACTIVE,
          licenceClass: 'HR',
          licenceExpiry: new Date('2030-01-01T00:00:00.000Z'),
          nhvrAcknowledgedAt: new Date('2026-01-01T00:00:00.000Z'),
        }),
      },
      proposal,
      assignment: { findFirst: jest.fn().mockResolvedValue(null) },
      complianceDocument: {
        findFirst: jest.fn().mockResolvedValue({ id: 'doc-ok' }),
        findMany: jest.fn().mockResolvedValue([
          { id: 'rwc-1', status: 'APPROVED', expiresAt: null, vehicleUnitId: 'u1' },
        ]),
      },
      platformSettings: { findUnique: jest.fn().mockResolvedValue({ gstPercent: 10 }) },
      job,
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ proposal, job }),
      ),
    };
    const rateFloor = {
      calculate: jest.fn().mockResolvedValue({
        floorExGstCents: 63_840,
        floorIncGstCents: 70_224,
        versionId: 'rf-v1',
        breakdown: {},
      }),
      recordCheck: jest.fn().mockResolvedValue(undefined),
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      {
        assertJobOpenForBidding: jest.fn().mockResolvedValue(openJob),
        getMinBaseCents: jest.fn().mockResolvedValue(5_000),
      } as never,
      undefined,
      undefined,
      undefined,
      rateFloor as never,
    );

    // 1) Bid below RIGID_3_4T hard floor ($702.24 gross -> $491.57 net at 70%) is rejected with PRICE_BELOW_FLOOR
    try {
      await service.submitProposal(carrierPrincipal, {
        jobId: 'job-480km',
        vehicleId: 'veh-big',
        driverId: 'drv-hr',
        amountIncGstCents: 45_000, // $450 net -> ~$642.86 gross < $702.24 hard floor
        etaMinutes: 360,
      });
      fail('expected PRICE_BELOW_FLOOR');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'PRICE_BELOW_FLOOR',
        floorVehicleClass: 'RIGID_3_4T',
        minBaseCents: 70_224,
      });
    }
    expect(rateFloor.calculate).toHaveBeenCalledWith(
      expect.objectContaining({ vehicleClassCode: 'RIGID_3_4T' }),
    );

    // 2) Competitive bid ($1,400 net -> $2,000 gross) above RIGID_3_4T hard floor succeeds even with RIGID_12_14
    const created = await service.submitProposal(carrierPrincipal, {
      jobId: 'job-480km',
      vehicleId: 'veh-big',
      driverId: 'drv-hr',
      amountIncGstCents: 140_000,
      etaMinutes: 360,
    });
    expect(created.id).toBe('prop-created');
    expect(created.amountIncGstCents).toBe(200_000);
    expect(created.netToCarrierCents).toBe(140_000);
  });

  it('listBoard applies active RateFloorOverride and previewBidMinimum keeps larger-truck advisory unmasked', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(
          carrierUser({
            capabilities: ['DG'],
            serviceRegionCodes: ['VIC'],
            homeRegionCode: 'VIC',
          }),
        ),
      },
      job: {
        findMany: jest.fn().mockResolvedValue([
          boardJob({
            id: 'job-ov',
            originRegionCode: 'VIC',
            estimateIncGstCents: 200_000,
            rateFloorIncGstCents: 90_000,
          }),
        ]),
      },
      rateFloorOverride: {
        findMany: jest.fn().mockResolvedValue([
          { jobId: 'job-ov', floorExGstCentsOverride: 50_000 }, // $500 ex GST -> $550 inc GST
        ]),
      },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-big',
          vehicleClass: 'RIGID_12_14',
        }),
      },
    };
    const rateFloor = {
      calculate: jest.fn().mockImplementation(
        async (args: { vehicleClassCode: string; jobId?: string | null }) => {
          // Job-scoped calc sees active override ($550 inc GST); advisory (jobId=null) sees true larger-truck floor ($924).
          if (args.jobId === 'job-ov') {
            return { floorExGstCents: 50_000, floorIncGstCents: 55_000, versionId: 'rf-v1', breakdown: {} };
          }
          return { floorExGstCents: 84_000, floorIncGstCents: 92_400, versionId: 'rf-v1', breakdown: {} };
        },
      ),
    };
    const jobsService = {
      ...stubJobsService(),
      assertJobOpenForBidding: jest.fn().mockResolvedValue({
        id: 'job-ov',
        pricingModel: 'PER_KM',
        pricingVehicleClass: 'RIGID_3_4T',
        minVehicleClass: 'RIGID_3_4T',
        routeDistanceKm: 480,
        billableHours: null,
        pickupAt: new Date('2026-12-23T02:00:00.000Z'),
        requiresReefer: false,
        requiresDg: false,
        requiresMezzanineFloor: false,
        isBackhaul: false,
        estimateIncGstCents: 200_000,
        rescueDiscountPercent: null,
        senderCompanyId: 'co-s',
        stops: [{ stopType: 'PICKUP', state: 'VIC' }],
      }),
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      jobsService as never,
      undefined,
      undefined,
      undefined,
      rateFloor as never,
    );

    const board = await service.listBoard(carrierPrincipal);
    expect(board.jobs[0]?.minBidIncGstCents).toBe(55_000);

    const preview = await service.previewBidMinimum(carrierPrincipal, 'job-ov', 'veh-big');
    expect(preview.minBidIncGstCents).toBe(55_000);
    expect(preview.selectedVehicleFloorIncGstCents).toBe(92_400);
    expect(rateFloor.calculate).toHaveBeenCalledWith(
      expect.objectContaining({ vehicleClassCode: 'RIGID_12_14', jobId: null }),
    );
  });

  it('unregistered carrier (gstRegistered=false) receives exact typed net payout on listBoard and submitProposal', async () => {
    const unregUser = carrierUser({
      capabilities: [],
      serviceRegionCodes: ['VIC'],
      vehicles: [{ vehicleClass: 'SEMI', status: VehicleStatus.ACTIVE }],
    });
    (unregUser.company as Record<string, unknown>).gstRegistered = false;

    const proposal = {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(async (args: { data: Record<string, unknown> }) => ({
        id: 'prop-unreg',
        ...args.data,
      })),
    };
    const job = { update: jest.fn(), findUnique: jest.fn().mockResolvedValue(null) };
    const prisma = {
      isConnected: () => true,
      user: { findUnique: jest.fn().mockResolvedValue(unregUser) },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-semi',
          vehicleClass: 'SEMI',
          status: VehicleStatus.ACTIVE,
          combinationConfig: 'SEMI',
          registration: 'SEMI99',
          units: [
            { id: 'u-pm', role: 'POWERED', registration: 'SEMI99' },
            { id: 'u-t1', role: 'TRAILER_1', registration: 'TRL99' },
          ],
        }),
      },
      driver: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'drv-hc',
          status: DriverStatus.ACTIVE,
          licenceClass: 'HC',
          licenceExpiry: new Date('2030-01-01T00:00:00.000Z'),
          nhvrAcknowledgedAt: new Date('2026-01-01T00:00:00.000Z'),
        }),
      },
      proposal,
      assignment: { findFirst: jest.fn().mockResolvedValue(null) },
      complianceDocument: {
        findFirst: jest.fn().mockResolvedValue({ id: 'doc-ok' }),
        findMany: jest.fn().mockResolvedValue([
          { id: 'rwc-1', status: 'APPROVED', expiresAt: null, vehicleUnitId: 'u-pm' },
          { id: 'rwc-2', status: 'APPROVED', expiresAt: null, vehicleUnitId: 'u-t1' },
        ]),
      },
      platformSettings: { findUnique: jest.fn().mockResolvedValue({ gstPercent: 10 }) },
      job,
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ proposal, job }),
      ),
    };
    const rateFloor = {
      calculate: jest.fn().mockResolvedValue({
        floorExGstCents: 100_000,
        floorIncGstCents: 110_000,
        versionId: 'rf-v1',
        breakdown: {},
      }),
      recordCheck: jest.fn(),
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      {
        assertJobOpenForBidding: jest.fn().mockResolvedValue({
          id: 'job-unreg',
          status: JobStatus.BIDDING,
          pricingModel: 'PER_KM',
          pricingVehicleClass: 'SEMI',
          minVehicleClass: 'SEMI',
          routeDistanceKm: 400,
          billableHours: null,
          pickupAt: new Date('2026-12-23T02:00:00.000Z'),
          requiresDg: false,
          requiresReefer: false,
          requiresOversize: false,
          requiresMezzanineFloor: false,
          isBackhaul: false,
          estimateIncGstCents: 200_000,
          rescueDiscountPercent: null,
          senderCompanyId: 'co-s',
          originRegion: { code: 'VIC' },
          stops: [{ stopType: 'PICKUP', state: 'VIC' }],
        }),
        getMinBaseCents: jest.fn().mockResolvedValue(5_000),
      } as never,
      undefined,
      undefined,
      undefined,
      rateFloor as never,
    );

    // Unregistered carrier bids $1,000 net at 70/30 -> needs $1,428.57 ex-GST -> $1,571.43 inc-GST sender base.
    const res = await service.submitProposal(carrierPrincipal, {
      jobId: 'job-unreg',
      vehicleId: 'veh-semi',
      driverId: 'drv-hc',
      amountIncGstCents: 100_000,
      etaMinutes: 300,
    });
    expect(res.carrierGstRegistered).toBe(false);
    expect(res.netToCarrierCents).toBe(100_000);
    // Verify settlement ex-GST * 70% equals $1,000.00 exact!
    const storedEx = Math.round(res.amountIncGstCents / 1.1);
    expect(Math.round((storedEx * 70) / 100)).toBe(100_000);
  });
});
