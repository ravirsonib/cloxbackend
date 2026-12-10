import { BadRequestException } from '@nestjs/common';
import { CompanyStatus, CompanyType, VehicleStatus } from '@prisma/client';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { MatchingService } from './matching.service';

const carrierPrincipal: AuthenticatedPrincipal = {
  id: 'user-carrier',
  email: 'carrier@example.com',
  role: 'TRANSPORT_COMPANY',
  kind: 'user',
  regionCodes: [],
  territoryCodes: [],
};

function makeHarness(overrides: {
  job?: Record<string, unknown>;
  vehicle?: Record<string, unknown>;
}) {
  const job = {
    id: 'job-1',
    status: 'PUBLISHED',
    pricingModel: 'PER_KM',
    minVehicleClass: 'BDOUBLE',
    chargeableWeightKg: 24000,
    routeDistanceKm: 400,
    billableHours: null,
    pickupAt: new Date('2026-12-20T00:00:00.000Z'),
    requiresDg: false,
    requiresReefer: false,
    requiresOversize: false,
    requiredTrailerBodyType: 'TAUTLINER',
    requiresMezzanineFloor: true,
    stops: [{ stopType: 'PICKUP', state: 'VIC' }],
    ...overrides.job,
  };

  const vehicle = {
    id: 'veh-1',
    companyId: 'co-carrier',
    status: VehicleStatus.ACTIVE,
    vehicleClass: 'BDOUBLE',
    combinationConfig: 'BDOUBLE',
    trailerBodyType: 'TAUTLINER',
    hasMezzanineFloor: true,
    units: [],
    ...overrides.vehicle,
  };

  const prisma = {
    isConnected: () => true,
    user: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'user-carrier',
        company: {
          id: 'co-carrier',
          type: CompanyType.CARRIER,
          status: CompanyStatus.BID_ELIGIBLE,
          capabilities: [],
          serviceRegionCodes: ['VIC'],
          vehicles: [vehicle],
          homeRegion: { code: 'VIC' },
        },
      }),
    },
    vehicle: {
      findFirst: jest.fn().mockResolvedValue(vehicle),
    },
    complianceDocument: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };

  const jobsService = {
    assertJobOpenForBidding: jest.fn().mockResolvedValue(job),
    getActiveVehicleClasses: jest.fn().mockResolvedValue([
      { code: 'SEMI', rank: 16, maxChargeableWeightKg: 24000, isActive: true },
      { code: 'BDOUBLE', rank: 18, maxChargeableWeightKg: 38000, isActive: true },
    ]),
  };

  const service = new MatchingService(
    prisma as never,
    { recordPlatform: jest.fn() } as never,
    { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true }) } as never,
    jobsService as never,
  );

  return { service, prisma };
}

describe('MatchingService trailer body & mezzanine floor bid gates', () => {
  const input = {
    jobId: 'job-1',
    vehicleId: 'veh-1',
    driverId: 'drv-1',
    amountIncGstCents: 250_000,
    etaMinutes: 30,
  };

  it('blocks bid with TRAILER_BODY_MISMATCH when job requires TAUTLINER and vehicle is PANTECH', async () => {
    const { service } = makeHarness({
      job: { requiredTrailerBodyType: 'TAUTLINER', requiresMezzanineFloor: false },
      vehicle: { trailerBodyType: 'PANTECH', hasMezzanineFloor: false },
    });

    await expect(service.submitProposal(carrierPrincipal, input)).rejects.toMatchObject({
      response: {
        code: 'TRAILER_BODY_MISMATCH',
        requiredTrailerBodyType: 'TAUTLINER',
      },
    });
  });

  it('blocks bid with MEZZANINE_FLOOR_REQUIRED when job requires mezzanine and vehicle lacks it', async () => {
    const { service } = makeHarness({
      job: { requiredTrailerBodyType: 'TAUTLINER', requiresMezzanineFloor: true },
      vehicle: { trailerBodyType: 'TAUTLINER', hasMezzanineFloor: false },
    });

    try {
      await service.submitProposal(carrierPrincipal, input);
      fail('expected BadRequestException');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'MEZZANINE_FLOOR_REQUIRED',
      });
    }
  });

  it('passes trailer & mezzanine gates when vehicle matches both and proceeds to RWC check', async () => {
    const { service, prisma } = makeHarness({
      job: { requiredTrailerBodyType: 'TAUTLINER', requiresMezzanineFloor: true },
      vehicle: { trailerBodyType: 'TAUTLINER', hasMezzanineFloor: true },
    });

    // Proceeds past trailer/mezzanine checks into RWC compliance check (which fails because rwcDocs=[])
    await expect(service.submitProposal(carrierPrincipal, input)).rejects.not.toMatchObject({
      response: { code: 'TRAILER_BODY_MISMATCH' },
    });
    expect(prisma.complianceDocument.findMany).toHaveBeenCalledTimes(1);
  });

  it('blocks bid when job requires TAUTLINER and vehicle trailerBodyType is unset (null)', async () => {
    const { service } = makeHarness({
      job: { requiredTrailerBodyType: 'TAUTLINER', requiresMezzanineFloor: false },
      vehicle: { trailerBodyType: null, hasMezzanineFloor: false },
    });

    await expect(service.submitProposal(carrierPrincipal, input)).rejects.toMatchObject({
      response: {
        code: 'TRAILER_BODY_MISMATCH',
        requiredTrailerBodyType: 'TAUTLINER',
      },
    });
  });

  it('does not block standard jobs with no trailer/mezzanine requirements (no regression)', async () => {
    const { service, prisma } = makeHarness({
      job: { requiredTrailerBodyType: null, requiresMezzanineFloor: false },
      vehicle: { trailerBodyType: null, hasMezzanineFloor: false },
    });

    await expect(service.submitProposal(carrierPrincipal, input)).rejects.not.toMatchObject({
      response: { code: 'TRAILER_BODY_MISMATCH' },
    });
    expect(prisma.complianceDocument.findMany).toHaveBeenCalledTimes(1);
  });
});
