import { JobPricingModel, JobStatus } from '@prisma/client';
import { buildEstimateBreakdown, resolveClassRates } from '../jobs/class-pricing.util';
import { DEFAULT_VEHICLE_CLASSES } from '../jobs/job-pricing.util';
import { AdminService } from './admin.service';

function makeBaseJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    status: JobStatus.PUBLISHED,
    pricingModel: JobPricingModel.PER_KM,
    title: 'Melbourne to Geelong',
    pricingVehicleClass: 'UTE',
    minVehicleClass: 'UTE',
    recommendedVehicleClass: 'UTE',
    routeDistanceKm: 100,
    routeDurationMinutes: 80,
    routeFatigueBreakMinutes: 0,
    billableHours: null,
    estimateExGstCents: 25_000,
    estimateGstCents: 2_500,
    estimateIncGstCents: 27_500,
    estimateBreakdown: null,
    rateFloorVersionId: 'rfv-1',
    rateFloorVersion: { id: 'rfv-1', label: 'v1.0' },
    rateFloorExGstCents: 20_000,
    rateFloorIncGstCents: 22_000,
    rateFloorBreakdown: { bodyLoadingPct: 0, labourAddCents: 0 },
    publishedAt: new Date('2026-12-01T00:00:00Z'),
    createdAt: new Date('2026-12-01T00:00:00Z'),
    senderCompanyId: 'co-s',
    senderCompany: {
      id: 'co-s',
      legalName: 'Sender Pty Ltd',
      tradingName: null,
      email: 'sender@example.com',
      phone: null,
      type: 'SENDER',
      status: 'APPROVED',
      referredByAdminUserId: null,
    },
    dgDocument: null,
    stops: [],
    proposals: [],
    assignment: null,
    trip: null,
    paymentEvents: [],
    ...overrides,
  };
}

describe('AdminService.getJob estimateBreakdown', () => {
  const audit = { recordPlatform: jest.fn() };
  const mail = { sendAccountSuspendedEmail: jest.fn() };

  function makeService(prisma: Record<string, unknown>) {
    return new AdminService(prisma as never, audit as never, mail as never);
  }

  it('returns saved estimateBreakdown snapshot verbatim (isReconstructed=false)', async () => {
    const ute = resolveClassRates(
      'UTE',
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'UTE'),
      {
        perKmRateCents: 250,
        hourlyRateCents: 8500,
        perKmMinBaseCents: 5000,
        hourlyMinBaseCents: 20000,
        hourlyMinFloorHours: 4,
        gstPercent: 10,
      },
    );
    const saved = buildEstimateBreakdown({
      pricingModel: 'PER_KM',
      rates: ute,
      distanceKm: 100,
      billableHours: null,
      hourlyMinFloorHours: 4,
      globalHardFloorCents: 5000,
      gstPercent: 10,
      rateFloorIncGstCents: 22_000,
    });
    const prisma = {
      isConnected: () => true,
      job: { findUnique: jest.fn().mockResolvedValue(makeBaseJob({ estimateBreakdown: saved })) },
      platformSettings: { findUnique: jest.fn() },
      vehicleClassConfig: { findUnique: jest.fn() },
    };

    const res = await makeService(prisma).getJob('job-1');
    expect(res.pricingBreakdown.estimate.breakdown).toEqual(saved);
    expect(res.pricingBreakdown.estimate.breakdown?.isReconstructed).toBe(false);
    // Should not query platformSettings or vehicleClassConfig when snapshot is present
    expect(prisma.platformSettings.findUnique).not.toHaveBeenCalled();
    expect(prisma.vehicleClassConfig.findUnique).not.toHaveBeenCalled();
  });

  it('reconstructs breakdown for pre-snapshot job with matching rates (storedMismatch=false)', async () => {
    const prisma = {
      isConnected: () => true,
      job: { findUnique: jest.fn().mockResolvedValue(makeBaseJob({ estimateBreakdown: null })) },
      platformSettings: {
        findUnique: jest.fn().mockResolvedValue({
          perKmRateCents: 220,
          hourlyRateCents: 12000,
          perKmMinBaseCents: 4500,
          hourlyMinBaseCents: 48000,
          hourlyMinFloorHours: 4,
          gstPercent: 10,
        }),
      },
      vehicleClassConfig: { findUnique: jest.fn().mockResolvedValue(null) },
    };

    const res = await makeService(prisma).getJob('job-1');
    const bd = res.pricingBreakdown.estimate.breakdown;
    expect(bd).not.toBeNull();
    expect(bd?.isReconstructed).toBe(true);
    expect(bd?.storedMismatch).toBe(false);
    expect(bd?.finalIncGstCents).toBe(27_500);
  });

  it('flags storedMismatch=true when rates changed since pre-snapshot job creation', async () => {
    const prisma = {
      isConnected: () => true,
      job: {
        findUnique: jest.fn().mockResolvedValue(
          makeBaseJob({
            estimateBreakdown: null,
            estimateIncGstCents: 31_000, // older stored estimate differs from $275.00
          }),
        ),
      },
      platformSettings: { findUnique: jest.fn().mockResolvedValue(null) },
      vehicleClassConfig: { findUnique: jest.fn().mockResolvedValue(null) },
    };

    const res = await makeService(prisma).getJob('job-1');
    const bd = res.pricingBreakdown.estimate.breakdown;
    expect(bd?.isReconstructed).toBe(true);
    expect(bd?.storedMismatch).toBe(true);
    expect(bd?.finalIncGstCents).toBe(27_500);
  });

  it('returns breakdown=null when job has no estimateIncGstCents', async () => {
    const prisma = {
      isConnected: () => true,
      job: {
        findUnique: jest.fn().mockResolvedValue(
          makeBaseJob({
            estimateExGstCents: null,
            estimateGstCents: null,
            estimateIncGstCents: null,
            estimateBreakdown: null,
          }),
        ),
      },
    };

    const res = await makeService(prisma).getJob('job-1');
    expect(res.pricingBreakdown.estimate.breakdown).toBeNull();
  });
});
