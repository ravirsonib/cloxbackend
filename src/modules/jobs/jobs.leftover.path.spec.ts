import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { CompanyType, JobStatus, ProposalStatus } from '@prisma/client';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { JobsService } from './jobs.service';

const sender: AuthenticatedPrincipal = {
  id: 'user-sender',
  email: 'sender@yopmail.com',
  role: 'SENDER',
  kind: 'user',
  regionCodes: [],
  territoryCodes: [],
};

function mapJobFields(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    status: JobStatus.DRAFT,
    pricingModel: 'PER_KM',
    title: 'Job',
    receiverName: 'Receiver',
    receiverEmail: 'receiver@yopmail.com',
    receiverPhone: null,
    pickupAt: new Date('2026-10-10T10:00:00.000Z'),
    deadWeightKg: 100,
    lengthCm: 100,
    widthCm: 100,
    heightCm: 100,
    chargeableWeightKg: 167,
    loadTypes: ['GENERAL'],
    requiresDg: false,
    requiresReefer: false,
    requiresOversize: false,
    minVehicleClass: 'VAN',
    recommendedVehicleClass: 'VAN',
    siteManeuverability: 'EASY',
    siteFacility: 'DOCK',
    siteDisclaimerAcceptedAt: new Date(),
    hourlyPattern: null,
    routeDistanceKm: 10,
    routeDurationMinutes: 30,
    routeFatigueBreakMinutes: 0,
    billableHours: null,
    estimateExGstCents: 10000,
    estimateGstCents: 1000,
    estimateIncGstCents: 11000,
    publishedAt: null,
    createdAt: new Date('2026-10-01'),
    stops: [],
    ...overrides,
  };
}

describe('JobsService leftover list/get/publish/bidding paths', () => {
  const audit = { recordPlatform: jest.fn() };
  const senderService = {
    getBookingEligibility: jest.fn().mockResolvedValue({
      canPublishLive: true,
      canBook: true,
      goNoGo: {},
      blockers: [],
    }),
  };

  function makeService(prisma: Record<string, unknown>) {
    return new JobsService(
      prisma as never,
      audit as never,
      senderService as never,
      {} as never,
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    senderService.getBookingEligibility.mockResolvedValue({
      canPublishLive: true,
      canBook: true,
      goNoGo: {},
      blockers: [],
    });
  });

  it('listSenderJobs rejects non-sender and missing company', async () => {
    const service = makeService({ isConnected: () => true });
    await expect(
      service.listSenderJobs({ ...sender, role: 'DRIVER' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    const prisma = {
      isConnected: () => true,
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'user-sender', company: null }) },
    };
    await expect(makeService(prisma).listSenderJobs(sender)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('listSenderJobs maps sender company jobs', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-sender',
          company: { id: 'co-s', type: CompanyType.SENDER },
        }),
      },
      job: {
        findMany: jest.fn().mockResolvedValue([mapJobFields()]),
      },
    };
    const rows = await makeService(prisma).listSenderJobs(sender);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'job-1', status: JobStatus.DRAFT });
  });

  it('getJobForSender returns assignment + payment summary', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-sender',
          companyId: 'co-s',
        }),
      },
      job: {
        findFirst: jest.fn().mockResolvedValue({
          ...mapJobFields({ status: JobStatus.ASSIGNED }),
          proposals: [
            {
              id: 'prop-1',
              status: ProposalStatus.ACCEPTED,
              amountIncGstCents: 11000,
              amountExGstCents: 10000,
              amountGstCents: 1000,
              etaMinutes: 40,
              carrierCompanyId: 'co-c',
              vehicleId: 'v1',
              driverId: 'd1',
              vehicle: { vehicleClass: 'VAN', registration: 'ABC', label: 'Van 1' },
              createdAt: new Date(),
            },
            {
              id: 'prop-2',
              status: ProposalStatus.SUBMITTED,
              amountIncGstCents: 12000,
              amountExGstCents: 10909,
              amountGstCents: 1091,
              etaMinutes: 30,
              carrierCompanyId: 'co-c2',
              vehicleId: 'v2',
              driverId: 'd2',
              vehicle: { vehicleClass: 'RIGID_1_2T', registration: 'XYZ789', label: 'Rigid 1' },
              carrierCompany: {
                id: 'co-c2',
                legalName: 'Acme Haulage Pty Ltd',
                tradingName: 'Acme Haulage',
                email: 'ops@acmehaulage.com.au',
                phone: '0400111222',
                abn: '12345678901',
              },
              driver: {
                id: 'd2',
                licenceClass: 'MR',
                user: {
                  name: 'J. Smith',
                  email: 'jsmith@acmehaulage.com.au',
                  phone: '0400333444',
                },
              },
              createdAt: new Date(),
            },
          ],
          assignment: {
            id: 'asg-1',
            status: 'LOCKED',
            lockedAt: new Date(),
          },
          paymentEvents: [
            {
              id: 'pe-1',
              type: 'CHARGE',
              status: 'SUCCEEDED',
              amountIncGstCents: 11000,
              stripePaymentIntentId: 'pi_1',
            },
          ],
        }),
      },
      tripException: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const result = await makeService(prisma).getJobForSender(sender, 'job-1');
    expect(result.assignment).toMatchObject({
      id: 'asg-1',
      paidAndConfirmed: true,
    });
    expect(result.payment).toMatchObject({ id: 'pe-1', stripePaymentIntentId: 'pi_1' });
    const prop1 = result.proposals?.find((p: { id: string }) => p.id === 'prop-1');
    const prop2 = result.proposals?.find((p: { id: string }) => p.id === 'prop-2');
    // Pre-completion: always mask carrier/driver identity (GAP-06).
    expect(prop1).toMatchObject({
      id: 'prop-1',
      carrierLabel: expect.stringMatching(/^Offer /),
      carrierCompanyIdMasked: true,
      carrierCompany: null,
      driver: null,
      vehicleRegistration: null,
    });
    expect(prop2).toMatchObject({
      id: 'prop-2',
      carrierLabel: expect.stringMatching(/^Offer /),
      carrierCompanyIdMasked: true,
      carrierCompany: null,
      driver: null,
      vehicleRegistration: null,
    });
    expect(prop2).not.toHaveProperty('netToCarrierCents');
  });

  it('getJobForSender keeps carrier and driver identity masked even after COMPLETED', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-sender',
          companyId: 'co-s',
        }),
      },
      job: {
        findFirst: jest.fn().mockResolvedValue({
          ...mapJobFields({ status: JobStatus.COMPLETED }),
          proposals: [
            {
              id: 'prop-2',
              status: ProposalStatus.ACCEPTED,
              amountIncGstCents: 12000,
              amountExGstCents: 10909,
              amountGstCents: 1091,
              etaMinutes: 30,
              carrierCompanyId: 'co-c2',
              vehicleId: 'v2',
              driverId: 'd2',
              vehicle: { vehicleClass: 'RIGID_1_2T', registration: 'XYZ789', label: 'Rigid 1' },
              carrierCompany: {
                id: 'co-c2',
                legalName: 'Acme Haulage Pty Ltd',
                tradingName: 'Acme Haulage',
                email: 'ops@acmehaulage.com.au',
                phone: '0400111222',
                abn: '12345678901',
              },
              driver: {
                id: 'd2',
                licenceClass: 'MR',
                user: {
                  name: 'J. Smith',
                  email: 'jsmith@acmehaulage.com.au',
                  phone: '0400333444',
                },
              },
              createdAt: new Date(),
            },
          ],
          assignment: {
            id: 'asg-1',
            status: 'COMPLETED',
            lockedAt: new Date(),
          },
          trip: { id: 'trip-1', status: 'COMPLETED', completedAt: new Date() },
          paymentEvents: [],
        }),
      },
      tripException: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const result = await makeService(prisma).getJobForSender(sender, 'job-1');
    const prop2 = result.proposals?.find((p: { id: string }) => p.id === 'prop-2');
    expect(prop2).toMatchObject({
      id: 'prop-2',
      carrierLabel: expect.stringMatching(/^Offer /),
      carrierCompanyIdMasked: true,
      carrierCompany: null,
      driver: null,
      vehicleRegistration: null,
      vehicleLabel: null,
    });
  });

  it('getJobForSender 404 when job missing', async () => {
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({ id: 'user-sender', companyId: 'co-s' }),
      },
      job: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    await expect(
      makeService(prisma).getJobForSender(sender, 'missing'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('publishJob DRAFT → BIDDING happy path', async () => {
    const draft = mapJobFields({
      status: JobStatus.DRAFT,
      siteDisclaimerAcceptedAt: new Date(),
    });
    const bidding = mapJobFields({
      status: JobStatus.BIDDING,
      publishedAt: new Date(),
    });
    const notifyJobPublishedToCarriers = jest.fn().mockResolvedValue({ notified: 1, results: [] });
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({ id: 'user-sender', companyId: 'co-s' }),
      },
      job: {
        findFirst: jest.fn().mockResolvedValue(draft),
        update: jest
          .fn()
          .mockResolvedValueOnce({ ...draft, status: JobStatus.PUBLISHED })
          .mockResolvedValueOnce(bidding),
        findUnique: jest.fn().mockResolvedValue({
          ...bidding,
          originRegion: { code: 'VIC' },
          requiresDg: false,
          requiresReefer: false,
          requiresOversize: false,
          minVehicleClass: 'VAN',
          chargeableWeightKg: 100,
        }),
      },
      company: {
        findMany: jest.fn().mockResolvedValue([
          {
            status: 'BID_ELIGIBLE',
            abn: '51824753556',
            stripeConnectPayoutsEnabled: true,
            capabilities: [],
            serviceRegionCodes: ['VIC'],
            homeRegion: { code: 'VIC' },
            vehicles: [
              { id: 'veh-1', vehicleClass: 'VAN', status: 'ACTIVE', registration: 'VIC123' },
            ],
            drivers: [
              {
                id: 'drv-1',
                status: 'ACTIVE',
                licenceClass: 'C',
                licenceExpiry: new Date(Date.now() + 86_400_000 * 90),
                nhvrAcknowledgedAt: new Date(),
              },
            ],
            complianceDocuments: [
              // Older expired RWC must NOT shadow a newer approved RWC
              {
                docType: 'RWC',
                vehicleId: 'veh-1',
                vehicleUnitId: null,
                status: 'EXPIRED',
                expiresAt: new Date(Date.now() - 86_400_000 * 10),
              },
              {
                docType: 'RWC',
                vehicleId: 'veh-1',
                vehicleUnitId: null,
                status: 'APPROVED',
                expiresAt: new Date(Date.now() + 86_400_000 * 90),
              },
            ],
            users: [{ id: 'u-car-1', email: 'carrier@yopmail.com' }],
          },
          // BID_ELIGIBLE + ACTIVE driver, but licenceExpiry already passed — must NOT be notified
          {
            status: 'BID_ELIGIBLE',
            abn: '51824753560',
            stripeConnectPayoutsEnabled: true,
            capabilities: [],
            serviceRegionCodes: ['VIC'],
            homeRegion: { code: 'VIC' },
            vehicles: [
              { id: 'veh-5', vehicleClass: 'VAN', status: 'ACTIVE', registration: 'VIC567' },
            ],
            drivers: [
              {
                id: 'drv-5',
                status: 'ACTIVE',
                licenceClass: 'C',
                licenceExpiry: new Date(Date.now() - 86_400_000),
                nhvrAcknowledgedAt: new Date(),
              },
            ],
            complianceDocuments: [
              {
                docType: 'RWC',
                vehicleId: 'veh-5',
                vehicleUnitId: null,
                status: 'APPROVED',
                expiresAt: new Date(Date.now() + 86_400_000 * 90),
              },
            ],
            users: [{ id: 'u-car-5', email: 'expired-licence@yopmail.com' }],
          },
          // BID_ELIGIBLE but all drivers SUSPENDED — must NOT be notified
          {
            status: 'BID_ELIGIBLE',
            abn: '51824753557',
            stripeConnectPayoutsEnabled: true,
            capabilities: [],
            serviceRegionCodes: ['VIC'],
            homeRegion: { code: 'VIC' },
            vehicles: [
              { id: 'veh-2', vehicleClass: 'VAN', status: 'ACTIVE', registration: 'VIC234' },
            ],
            drivers: [
              {
                id: 'drv-2',
                status: 'SUSPENDED',
                licenceClass: 'C',
                licenceExpiry: new Date(Date.now() + 86_400_000 * 90),
                nhvrAcknowledgedAt: new Date(),
              },
            ],
            complianceDocuments: [
              {
                docType: 'RWC',
                vehicleId: 'veh-2',
                vehicleUnitId: null,
                status: 'APPROVED',
                expiresAt: new Date(Date.now() + 86_400_000 * 90),
              },
            ],
            users: [{ id: 'u-car-2', email: 'suspended-drivers@yopmail.com' }],
          },
          // BID_ELIGIBLE + active driver, but active vehicle has NO valid RWC — must NOT be notified
          {
            status: 'BID_ELIGIBLE',
            abn: '51824753558',
            stripeConnectPayoutsEnabled: true,
            capabilities: [],
            serviceRegionCodes: ['VIC'],
            homeRegion: { code: 'VIC' },
            vehicles: [
              { id: 'veh-3', vehicleClass: 'VAN', status: 'ACTIVE', registration: 'VIC345' },
            ],
            drivers: [
              {
                id: 'drv-3',
                status: 'ACTIVE',
                licenceClass: 'C',
                licenceExpiry: new Date(Date.now() + 86_400_000 * 90),
                nhvrAcknowledgedAt: new Date(),
              },
            ],
            complianceDocuments: [],
            users: [{ id: 'u-car-3', email: 'no-rwc@yopmail.com' }],
          },
          // BID_ELIGIBLE + active fleet/driver, but payouts disabled — must NOT be notified
          {
            status: 'BID_ELIGIBLE',
            abn: '51824753559',
            stripeConnectPayoutsEnabled: false,
            capabilities: [],
            serviceRegionCodes: ['VIC'],
            homeRegion: { code: 'VIC' },
            vehicles: [
              { id: 'veh-4', vehicleClass: 'VAN', status: 'ACTIVE', registration: 'VIC456' },
            ],
            drivers: [
              {
                id: 'drv-4',
                status: 'ACTIVE',
                licenceClass: 'C',
                licenceExpiry: new Date(Date.now() + 86_400_000 * 90),
                nhvrAcknowledgedAt: new Date(),
              },
            ],
            complianceDocuments: [
              {
                docType: 'RWC',
                vehicleId: 'veh-4',
                vehicleUnitId: null,
                status: 'APPROVED',
                expiresAt: new Date(Date.now() + 86_400_000 * 90),
              },
            ],
            users: [{ id: 'u-car-4', email: 'no-payouts@yopmail.com' }],
          },
        ]),
      },
    };
    const service = new JobsService(
      prisma as never,
      audit as never,
      senderService as never,
      {} as never,
      { notifyJobPublishedToCarriers } as never,
    );
    const result = await service.publishJob(sender, 'job-1');
    expect(result.status).toBe(JobStatus.BIDDING);
    expect(prisma.job.update).toHaveBeenCalledTimes(2);
    expect(audit.recordPlatform).toHaveBeenCalled();
    await new Promise((r) => setImmediate(r));
    expect(notifyJobPublishedToCarriers).toHaveBeenCalledWith(
      expect.objectContaining({
        carrierEmails: ['carrier@yopmail.com'],
        jobId: 'job-1',
      }),
    );
  });

  it('publishJob rejects when sender not booking-ready or missing receiver/disclaimer', async () => {
    senderService.getBookingEligibility.mockResolvedValueOnce({
      canPublishLive: false,
      canBook: false,
      goNoGo: { payment: false },
      blockers: [],
    });
    await expect(
      makeService({ isConnected: () => true }).publishJob(sender, 'job-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);

    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({ id: 'user-sender', companyId: 'co-s' }),
      },
      job: {
        findFirst: jest.fn().mockResolvedValue(
          mapJobFields({
            status: JobStatus.DRAFT,
            receiverEmail: null,
            receiverName: 'R',
            siteDisclaimerAcceptedAt: new Date(),
          }),
        ),
        update: jest.fn(),
      },
    };
    await expect(makeService(prisma).publishJob(sender, 'job-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );

    prisma.job.findFirst.mockResolvedValue(
      mapJobFields({
        status: JobStatus.DRAFT,
        siteDisclaimerAcceptedAt: null,
      }),
    );
    await expect(makeService(prisma).publishJob(sender, 'job-1')).rejects.toThrow(
      /Site disclaimer/,
    );
  });

  it('assertJobOpenForBidding accepts BIDDING/PUBLISHED and rejects others', async () => {
    const prisma = {
      isConnected: () => true,
      job: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: JobStatus.BIDDING,
          stops: [],
          originRegion: null,
          senderCompany: { homeRegion: null },
        }),
      },
    };
    await expect(makeService(prisma).assertJobOpenForBidding('job-1')).resolves.toMatchObject({
      id: 'job-1',
    });

    prisma.job.findUnique.mockResolvedValue({
      id: 'job-1',
      status: JobStatus.DRAFT,
      stops: [],
      originRegion: null,
      senderCompany: null,
    });
    await expect(makeService(prisma).assertJobOpenForBidding('job-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );

    prisma.job.findUnique.mockResolvedValue(null);
    await expect(makeService(prisma).assertJobOpenForBidding('x')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('acceptProposal delegates to payments', async () => {
    const payments = {
      acceptProposal: jest.fn().mockResolvedValue({ ok: true }),
    };
    const service = new JobsService(
      { isConnected: () => true } as never,
      audit as never,
      senderService as never,
      payments as never,
    );
    await expect(service.acceptProposal(sender, 'job-1', 'prop-1')).resolves.toEqual({
      ok: true,
    });
    expect(payments.acceptProposal).toHaveBeenCalledWith(sender, 'job-1', 'prop-1');
  });
});
