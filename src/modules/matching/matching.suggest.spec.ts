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

function makeSuggestHarness(params: {
  minVehicleClass: string;
  vehicles: Array<{
    id: string;
    registration: string;
    label: string;
    vehicleClass: string;
    costProfileRate?: number | null;
    completedRecent?: number;
    busy?: boolean;
  }>;
}) {
  const byId = new Map(params.vehicles.map((v) => [v.id, v]));

  const prisma = {
    isConnected: () => true,
    user: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'user-carrier',
        company: {
          id: 'co-carrier',
          type: CompanyType.CARRIER,
          status: CompanyStatus.BID_ELIGIBLE,
        },
      }),
    },
    job: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'job-1',
        pickupAt: new Date('2026-12-28T00:00:00.000Z'),
        routeDurationMinutes: 120,
        routeFatigueBreakMinutes: 0,
        minVehicleClass: params.minVehicleClass,
        requiredTrailerBodyType: null,
        requiresMezzanineFloor: false,
      }),
    },
    vehicle: {
      findMany: jest.fn().mockResolvedValue(
        params.vehicles.map((v) => ({
          id: v.id,
          registration: v.registration,
          label: v.label,
          vehicleClass: v.vehicleClass,
          status: VehicleStatus.ACTIVE,
          trailerBodyType: null,
          hasMezzanineFloor: false,
          costProfileRate: v.costProfileRate ?? null,
        })),
      ),
    },
    assignment: {
      count: jest.fn().mockImplementation(async (args: { where?: { vehicleId?: string; status?: string } }) => {
        const hit = byId.get(args.where?.vehicleId ?? '');
        if (!hit) return 0;
        if (args.where?.status === 'LOCKED') return hit.busy ? 1 : 0;
        return hit.completedRecent ?? 0;
      }),
    },
    proposal: {
      count: jest.fn().mockResolvedValue(0),
    },
  };

  const service = new MatchingService(
    prisma as never,
    { recordPlatform: jest.fn() } as never,
    { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true }) } as never,
    {} as never,
  );

  return { service };
}

describe('MatchingService.suggestFleetAssetsForJob', () => {
  it('prefers Rigid over idle B-Double for a 5,000 kg job and omits mostProfitable when no cost rates exist', async () => {
    const { service } = makeSuggestHarness({
      minVehicleClass: 'RIGID_3_4T',
      vehicles: [
        {
          id: 'veh-bdouble',
          registration: 'BD-01',
          label: 'B-Double 01',
          vehicleClass: 'BDOUBLE',
          completedRecent: 0,
          costProfileRate: null,
        },
        {
          id: 'veh-semi',
          registration: 'SM-01',
          label: 'Semi 01',
          vehicleClass: 'SEMI',
          completedRecent: 1,
          costProfileRate: null,
        },
        {
          id: 'veh-rigid',
          registration: 'RG-01',
          label: 'Rigid 4-6T',
          vehicleClass: 'RIGID_4_6T',
          completedRecent: 3,
          costProfileRate: null,
        },
      ],
    });

    const res = await service.suggestFleetAssetsForJob(carrierPrincipal, 'job-1');
    expect(res.suggestions.closest?.vehicleId).toBe('veh-rigid');
    expect(res.suggestions.leastIdle?.vehicleId).toBe('veh-rigid');
    expect(res.suggestions.mostProfitable).toBeNull();
  });

  it('prefers Semi over B-Double for a 5,000 kg job when carrier has Semi and B-Double', async () => {
    const { service } = makeSuggestHarness({
      minVehicleClass: 'RIGID_3_4T',
      vehicles: [
        {
          id: 'veh-bdouble',
          registration: 'BD-01',
          label: 'B-Double 01',
          vehicleClass: 'BDOUBLE',
          completedRecent: 0,
          costProfileRate: 1.5,
        },
        {
          id: 'veh-semi',
          registration: 'SM-01',
          label: 'Semi 01',
          vehicleClass: 'SEMI',
          completedRecent: 2,
          costProfileRate: 2.5,
        },
      ],
    });

    const res = await service.suggestFleetAssetsForJob(carrierPrincipal, 'job-1');
    expect(res.suggestions.closest?.vehicleId).toBe('veh-semi');
    expect(res.suggestions.leastIdle?.vehicleId).toBe('veh-semi');
    expect(res.suggestions.mostProfitable?.vehicleId).toBe('veh-semi');
  });

  it('still suggests B-Double when it is the only eligible vehicle or job requires B-Double', async () => {
    const onlyBdouble = makeSuggestHarness({
      minVehicleClass: 'RIGID_3_4T',
      vehicles: [
        {
          id: 'veh-bdouble',
          registration: 'BD-01',
          label: 'B-Double 01',
          vehicleClass: 'BDOUBLE',
          completedRecent: 0,
        },
      ],
    });
    const res1 = await onlyBdouble.service.suggestFleetAssetsForJob(carrierPrincipal, 'job-1');
    expect(res1.suggestions.closest?.vehicleId).toBe('veh-bdouble');
    expect(res1.suggestions.leastIdle?.vehicleId).toBe('veh-bdouble');

    const heavyJob = makeSuggestHarness({
      minVehicleClass: 'BDOUBLE',
      vehicles: [
        { id: 'veh-rigid', registration: 'RG-01', label: 'Rigid', vehicleClass: 'RIGID_4_6T' },
        { id: 'veh-bdouble', registration: 'BD-01', label: 'B-Double', vehicleClass: 'BDOUBLE' },
      ],
    });
    const res2 = await heavyJob.service.suggestFleetAssetsForJob(carrierPrincipal, 'job-1');
    expect(res2.suggestions.closest?.vehicleId).toBe('veh-bdouble');
  });
});
