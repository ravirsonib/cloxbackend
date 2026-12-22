import { BadRequestException } from '@nestjs/common';
import { DriverStatus, JobStatus, VehicleStatus } from '@prisma/client';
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

function carrierUser() {
  return {
    id: 'user-carrier',
    companyId: 'co-c',
    company: {
      id: 'co-c',
      status: 'BID_ELIGIBLE',
      type: 'CARRIER',
      serviceRegionCodes: ['VIC'],
      capabilities: [],
      homeRegion: { code: 'VIC' },
      vehicles: [{ vehicleClass: 'UTE', status: VehicleStatus.ACTIVE }],
    },
  };
}

function stubJobsService(quoteIncGstCents = 100_000) {
  return {
    getMinBaseCents: jest.fn().mockResolvedValue(20_000),
    quoteForVehicleClass: jest.fn().mockResolvedValue({
      estimateIncGstCents: quoteIncGstCents,
      ratesClassCode: 'UTE',
      usedLegacyFallback: false,
    }),
  };
}

describe('MatchingService marketplace rescue', () => {
  it('listBoard exposes priority + discounted min bid', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(carrierUser()),
      },
      job: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'job-rescue',
            title: 'Rescue',
            status: JobStatus.BIDDING,
            pricingModel: 'PER_KM',
            minVehicleClass: 'UTE',
            requiresDg: false,
            requiresReefer: false,
            requiresOversize: false,
            chargeableWeightKg: 100,
            routeDistanceKm: 10,
            routeDurationMinutes: 20,
            routeFatigueBreakMinutes: 0,
            billableHours: null,
            estimateIncGstCents: 10_000,
            marketplacePriority: true,
            rescueDiscountPercent: 10,
            pickupAt: new Date(),
            publishedAt: new Date(),
            originRegion: { code: 'VIC' },
            stops: [{ stopType: 'PICKUP', suburb: 'Melbourne' }],
            proposals: [],
          },
        ]),
      },
    };

    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      stubJobsService() as never,
    );

    const board = await service.listBoard(carrierPrincipal);
    expect(board.jobs[0]).toMatchObject({
      id: 'job-rescue',
      marketplacePriority: true,
      rescueDiscountPercent: 10,
      minBidIncGstCents: 9_000,
    });
    expect(prisma.job.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ marketplacePriority: 'desc' }, { publishedAt: 'desc' }],
      }),
    );
  });

  it('submitProposal uses discounted estimate as floor on rescued jobs', async () => {
    const job = {
      id: 'job-1',
      status: JobStatus.BIDDING,
      pricingModel: 'PER_KM' as const,
      minVehicleClass: 'UTE',
      requiresDg: false,
      requiresReefer: false,
      requiresOversize: false,
      estimateIncGstCents: 10_000,
      rescueDiscountPercent: 10,
      marketplacePriority: true,
      originRegion: { code: 'VIC' },
    };
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue(carrierUser()),
      },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-1',
          vehicleClass: 'UTE',
          status: VehicleStatus.ACTIVE,
          combinationConfig: null,
          registration: 'TEST1',
          units: [],
        }),
      },
      driver: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'drv-1',
          status: DriverStatus.ACTIVE,
          licenceClass: 'C',
          licenceExpiry: new Date('2030-01-01T00:00:00.000Z'),
          nhvrAcknowledgedAt: new Date('2026-01-01T00:00:00.000Z'),
        }),
      },
      proposal: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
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
      job: { update: jest.fn() },
    };
    const jobsService = {
      assertJobOpenForBidding: jest.fn().mockResolvedValue(job),
      getMinBaseCents: jest.fn().mockResolvedValue(5_000),
      quoteForVehicleClass: jest.fn().mockResolvedValue({
        estimateIncGstCents: 100_000,
        ratesClassCode: 'UTE',
        usedLegacyFallback: false,
      }),
      getActiveVehicleClasses: jest.fn().mockResolvedValue(undefined),
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      jobsService as never,
    );

    const input = {
      jobId: 'job-1',
      vehicleId: 'veh-1',
      driverId: 'drv-1',
      // Carrier types take-home net; ~6000 net → ~8571 gross, below rescue min base 9000.
      amountIncGstCents: 6_000,
      etaMinutes: 60,
    };

    try {
      await service.submitProposal(carrierPrincipal, input);
      fail('expected BID_BELOW_MIN_BASE');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'BID_BELOW_MIN_BASE',
        minBaseCents: 9_000,
      });
    }
  });

  it('fixed-fare rescue with priorCharge boosts carrier payout from CLOX share and locks proposal snapshot', async () => {
    const rescueJob = {
      id: 'job-rescue-paid',
      title: 'Urgent Melbourne → Geelong',
      status: JobStatus.BIDDING,
      pricingModel: 'PER_KM' as const,
      pricingVehicleClass: 'UTE',
      minVehicleClass: 'UTE',
      requiresDg: false,
      requiresReefer: false,
      requiresOversize: false,
      chargeableWeightKg: 500,
      routeDistanceKm: 100,
      routeDurationMinutes: 80,
      routeFatigueBreakMinutes: 0,
      billableHours: null,
      estimateIncGstCents: 250_000,
      marketplacePriority: true,
      rescueDiscountPercent: 10,
      rescueCarrierBonusPercent: 10,
      rescuedFromExceptionId: 'ex-pre-1',
      pickupAt: new Date(),
      publishedAt: new Date(),
      originRegion: { code: 'VIC' },
      stops: [{ stopType: 'PICKUP', suburb: 'Melbourne', state: 'VIC' }],
      proposals: [],
    };
    const proposalCreate = jest.fn().mockImplementation(async (args: { data: Record<string, unknown> }) => ({
      id: 'prop-rescue-1',
      ...args.data,
    }));
    const prisma = {
      isConnected: () => true,
      user: { findUnique: jest.fn().mockResolvedValue(carrierUser()) },
      job: {
        findMany: jest.fn().mockResolvedValue([rescueJob]),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      },
      paymentEvent: {
        findMany: jest.fn().mockImplementation(async (args?: { where?: { type?: string } }) =>
          args?.where?.type === 'REFUND'
            ? []
            : [{ jobId: 'job-rescue-paid', amountIncGstCents: 250_000, createdAt: new Date('2026-12-22T00:00:00Z') }],
        ),
        findFirst: jest.fn().mockImplementation(async (args?: { where?: { type?: string } }) =>
          args?.where?.type === 'REFUND'
            ? null
            : { id: 'pe-prior', amountIncGstCents: 250_000, createdAt: new Date('2026-12-22T00:00:00Z') },
        ),
      },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-1',
          vehicleClass: 'UTE',
          status: VehicleStatus.ACTIVE,
          combinationConfig: null,
          registration: 'RESC1',
          units: [],
        }),
      },
      driver: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'drv-1',
          status: DriverStatus.ACTIVE,
          licenceClass: 'C',
          licenceExpiry: new Date('2030-01-01T00:00:00.000Z'),
          nhvrAcknowledgedAt: new Date('2026-01-01T00:00:00.000Z'),
        }),
      },
      proposal: { findFirst: jest.fn().mockResolvedValue(null), create: proposalCreate },
      assignment: { findFirst: jest.fn().mockResolvedValue(null) },
      complianceDocument: {
        findFirst: jest.fn().mockResolvedValue({ id: 'doc-ok' }),
        findMany: jest.fn().mockResolvedValue([
          { id: 'rwc-ok', status: 'APPROVED', expiresAt: null, vehicleUnitId: null },
        ]),
      },
      platformSettings: {
        findUnique: jest.fn().mockResolvedValue({ gstPercent: 10, rescueMinPlatformPercent: 5 }),
      },
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ proposal: { findFirst: jest.fn().mockResolvedValue(null), create: proposalCreate }, job: { update: jest.fn() } }),
      ),
    };
    const revenueSplit = {
      nationalCarrierPercent: jest.fn().mockResolvedValue(85),
      resolvePercents: jest.fn().mockResolvedValue({
        percents: { carrierPercent: 85, superPercent: 8, statePercent: 4, localPercent: 3 },
        cloxPool: { cloxSuperPercent: 50, cloxStatePercent: 30, cloxLocalPercent: 20 },
        policyVersionId: 'pol-85',
        adminPackageId: null,
        carrierUpliftId: null,
        carrierBonusPercent: 0,
      }),
      resolveSenderFee: jest.fn().mockResolvedValue({
        baseIncGstCents: 10_000,
        feeIncGstCents: 200,
        chargeIncGstCents: 10_200,
        feePercent: 2,
        mode: 'EXCLUSIVE',
      }),
      getRescueSettings: jest.fn().mockResolvedValue({
        rescueCarrierBonusPercent: 10,
        rescueMinPlatformPercent: 5,
      }),
    };
    const jobsService = {
      ...stubJobsService(),
      assertJobOpenForBidding: jest.fn().mockResolvedValue(rescueJob),
      getActiveVehicleClasses: jest.fn().mockResolvedValue(undefined),
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      jobsService as never,
      undefined,
      undefined,
      revenueSplit as never,
    );

    // At 85/15 + 10% rescue bonus (minPlatform 5%) -> 95% of $2,500 held charge = $2,375.00
    const board = await service.listBoard(carrierPrincipal);
    expect(board.jobs[0]).toMatchObject({
      isFixedFareRescue: true,
      rescueCarrierBonusPercent: 10,
      fixedRescuePayoutCents: 237_500,
      minBidIncGstCents: 250_000,
      minBidNetToCarrierCents: 237_500,
    });

    const preview = await service.previewBidMinimum(carrierPrincipal, 'job-rescue-paid', 'veh-1');
    expect(preview).toMatchObject({
      isFixedFareRescue: true,
      rescueCarrierBonusPercent: 10,
      fixedRescuePayoutCents: 237_500,
      carrierPercent: 95,
      feePercent: 0,
      feeMode: 'INCLUSIVE',
    });

    // Rejects tampered amount on fixed-fare rescue
    await expect(
      service.submitProposal(carrierPrincipal, {
        jobId: 'job-rescue-paid',
        vehicleId: 'veh-1',
        driverId: 'drv-1',
        amountIncGstCents: 200_000,
        etaMinutes: 45,
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'RESCUE_FIXED_FARE_MISMATCH' }),
    });

    // Accepts exact fixed rescue payout and snapshots locked split/fee terms on Proposal
    const res = await service.submitProposal(carrierPrincipal, {
      jobId: 'job-rescue-paid',
      vehicleId: 'veh-1',
      driverId: 'drv-1',
      amountIncGstCents: 237_500,
      etaMinutes: 45,
    });
    expect(res).toMatchObject({
      id: 'prop-rescue-1',
      amountIncGstCents: 250_000,
      netToCarrierCents: 237_500,
      carrierPercent: 95,
      rescueCarrierBonusPercent: 10,
      isFixedFareRescue: true,
    });
    expect(proposalCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          carrierNetIncGstCents: 237_500,
          lockedCarrierPercent: 95,
          lockedRescueBonusPercent: 10,
          lockedFeePercent: 0,
          lockedFeeMode: 'INCLUSIVE',
          lockedPolicyVersionId: 'pol-85',
        }),
      }),
    );
  });

  it('listBoard preserves locked carrierNetIncGstCents on already-submitted bids after national split changes', async () => {
    const prisma = {
      isConnected: () => true,
      user: { findUnique: jest.fn().mockResolvedValue(carrierUser()) },
      job: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'job-locked-bid',
            title: 'Locked Bid Load',
            status: JobStatus.BIDDING,
            pricingModel: 'PER_KM',
            minVehicleClass: 'UTE',
            requiresDg: false,
            requiresReefer: false,
            requiresOversize: false,
            chargeableWeightKg: 200,
            routeDistanceKm: 100,
            routeDurationMinutes: 90,
            routeFatigueBreakMinutes: 0,
            billableHours: null,
            estimateIncGstCents: 200_000,
            marketplacePriority: false,
            rescueDiscountPercent: null,
            pickupAt: new Date(),
            publishedAt: new Date(),
            originRegion: { code: 'VIC' },
            stops: [{ stopType: 'PICKUP', suburb: 'Melbourne' }],
            // Bid was submitted at 85/15 ($1,700 net on $2,000 gross); live split later dropped to 70/30
            proposals: [{ id: 'p-1', amountIncGstCents: 200_000, carrierNetIncGstCents: 170_000, shortlistedAt: null }],
          },
        ]),
      },
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      stubJobsService() as never,
    );

    const board = await service.listBoard(carrierPrincipal);
    // Live split defaults to 70% ($1,400), but alreadyBid honors the locked $1,700 snapshot!
    expect(board.jobs[0]?.myNetToCarrierCents).toBe(170_000);
    expect(board.jobs[0]?.displayNetToCarrierCents).toBe(170_000);
  });

  it('blocks self-rescue bonus farming on listBoard, previewBidMinimum, and submitProposal', async () => {
    const releasedJob = {
      id: 'job-self-rescue',
      title: 'Released By Same Carrier',
      status: JobStatus.BIDDING,
      pricingModel: 'PER_KM' as const,
      pricingVehicleClass: 'UTE',
      minVehicleClass: 'UTE',
      requiresDg: false,
      requiresReefer: false,
      requiresOversize: false,
      chargeableWeightKg: 200,
      routeDistanceKm: 100,
      routeDurationMinutes: 80,
      routeFatigueBreakMinutes: 0,
      billableHours: null,
      estimateIncGstCents: 250_000,
      marketplacePriority: true,
      rescueCarrierBonusPercent: 10,
      rescuedFromExceptionId: 'ex-self',
      pickupAt: new Date(),
      publishedAt: new Date(),
      originRegion: { code: 'VIC' },
      stops: [{ stopType: 'PICKUP', suburb: 'Melbourne', state: 'VIC' }],
      proposals: [],
    };
    const prisma = {
      isConnected: () => true,
      user: { findUnique: jest.fn().mockResolvedValue(carrierUser()) },
      job: { findMany: jest.fn().mockResolvedValue([releasedJob]) },
      tripException: {
        findMany: jest.fn().mockResolvedValue([{ jobId: 'job-self-rescue', companyId: 'co-c' }]),
      },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'veh-1',
          vehicleClass: 'UTE',
          status: VehicleStatus.ACTIVE,
          combinationConfig: null,
          registration: 'SELF1',
          units: [],
        }),
      },
      driver: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'drv-1',
          status: DriverStatus.ACTIVE,
          licenceClass: 'C',
          licenceExpiry: new Date('2030-01-01T00:00:00.000Z'),
          nhvrAcknowledgedAt: new Date('2026-01-01T00:00:00.000Z'),
        }),
      },
      proposal: { findFirst: jest.fn().mockResolvedValue(null) },
      assignment: { findFirst: jest.fn().mockResolvedValue(null) },
      complianceDocument: {
        findFirst: jest.fn().mockResolvedValue({ id: 'doc-ok' }),
        findMany: jest.fn().mockResolvedValue([
          { id: 'rwc-ok', status: 'APPROVED', expiresAt: null, vehicleUnitId: null },
        ]),
      },
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      {
        ...stubJobsService(),
        assertJobOpenForBidding: jest.fn().mockResolvedValue(releasedJob),
        getActiveVehicleClasses: jest.fn().mockResolvedValue(undefined),
      } as never,
    );

    // 1) Hidden from board for abandoning carrier
    const board = await service.listBoard(carrierPrincipal);
    expect(board.jobs).toHaveLength(0);

    // 2) Blocked on previewBidMinimum
    await expect(
      service.previewBidMinimum(carrierPrincipal, 'job-self-rescue', 'veh-1'),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'RESCUE_SELF_REBID_BLOCKED' }),
    });

    // 3) Blocked on submitProposal
    await expect(
      service.submitProposal(carrierPrincipal, {
        jobId: 'job-self-rescue',
        vehicleId: 'veh-1',
        driverId: 'drv-1',
        amountIncGstCents: 200_000,
        etaMinutes: 60,
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'RESCUE_SELF_REBID_BLOCKED' }),
    });
  });

  it('ignores refunded priorCharge so a refunded job is never treated as a fixed-fare rescue', async () => {
    const refundedJob = {
      id: 'job-refunded',
      title: 'Refunded Rescue Load',
      status: JobStatus.BIDDING,
      pricingModel: 'PER_KM' as const,
      pricingVehicleClass: 'UTE',
      minVehicleClass: 'UTE',
      requiresDg: false,
      requiresReefer: false,
      requiresOversize: false,
      chargeableWeightKg: 200,
      routeDistanceKm: 100,
      routeDurationMinutes: 80,
      routeFatigueBreakMinutes: 0,
      billableHours: null,
      estimateIncGstCents: 250_000,
      rateFloorIncGstCents: 60_000,
      marketplacePriority: true,
      rescueCarrierBonusPercent: 5,
      rescuedFromExceptionId: 'ex-other',
      pickupAt: new Date(),
      publishedAt: new Date(),
      originRegion: { code: 'VIC' },
      stops: [{ stopType: 'PICKUP', suburb: 'Melbourne', state: 'VIC' }],
      proposals: [],
    };
    const prisma = {
      isConnected: () => true,
      user: { findUnique: jest.fn().mockResolvedValue(carrierUser()) },
      job: { findMany: jest.fn().mockResolvedValue([refundedJob]) },
      tripException: {
        findMany: jest.fn().mockResolvedValue([{ jobId: 'job-refunded', companyId: 'co-other' }]),
      },
      paymentEvent: {
        findMany: jest.fn().mockImplementation(async (args?: { where?: { type?: string } }) =>
          args?.where?.type === 'REFUND'
            ? [{ jobId: 'job-refunded', createdAt: new Date('2026-12-22T02:00:00Z') }]
            : [{ jobId: 'job-refunded', amountIncGstCents: 250_000, createdAt: new Date('2026-12-22T01:00:00Z') }],
        ),
      },
    };
    const service = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      stubJobsService() as never,
    );

    const board = await service.listBoard(carrierPrincipal);
    expect(board.jobs).toHaveLength(1);
    expect(board.jobs[0]?.isFixedFareRescue).toBe(false);
    expect(board.jobs[0]?.fixedRescuePayoutCents).toBeNull();
  });
});
