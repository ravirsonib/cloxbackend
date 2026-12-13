import { CompanyStatus, DriverStatus, VehicleStatus } from '@prisma/client';
import { carrierMatchesJob, evaluateCarrierJobMatch } from './matching.eligibility';

const futureExpiry = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
const nhvrAck = new Date();

const baseCompany = {
  status: CompanyStatus.BID_ELIGIBLE,
  capabilities: [] as string[],
  serviceRegionCodes: ['VIC'],
  homeRegion: { code: 'VIC' },
  vehicles: [
    {
      vehicleClass: 'VAN',
      status: VehicleStatus.ACTIVE,
    },
  ],
  drivers: [
    {
      id: 'drv-c',
      status: DriverStatus.ACTIVE,
      licenceClass: 'C',
      licenceExpiry: futureExpiry,
      nhvrAcknowledgedAt: nhvrAck,
    },
  ],
};

const baseJob = {
  requiresDg: false,
  requiresReefer: false,
  requiresOversize: false,
  minVehicleClass: 'VAN',
  chargeableWeightKg: 100,
  originRegion: { code: 'VIC' },
};

describe('carrierMatchesJob & evaluateCarrierJobMatch', () => {
  it('matches when region, class, capabilities, and active driver licence align', () => {
    expect(carrierMatchesJob(baseCompany, baseJob)).toBe(true);
  });

  it('rejects DG jobs without DG capability', () => {
    expect(
      carrierMatchesJob(baseCompany, { ...baseJob, requiresDg: true }),
    ).toBe(false);
  });

  it('rejects when origin region is outside carrier coverage', () => {
    expect(
      carrierMatchesJob(baseCompany, {
        ...baseJob,
        originRegion: { code: 'NSW' },
      }),
    ).toBe(false);
  });

  it('rejects when no active adequate vehicle', () => {
    expect(
      carrierMatchesJob(
        {
          ...baseCompany,
          vehicles: [
            { vehicleClass: 'VAN', status: VehicleStatus.SUSPENDED },
          ],
        },
        baseJob,
      ),
    ).toBe(false);
  });

  it('marks NEAR_MATCH when carrier has Semi truck but only a C-licence driver', () => {
    const res = evaluateCarrierJobMatch(
      {
        ...baseCompany,
        vehicles: [{ vehicleClass: 'SEMI', status: VehicleStatus.ACTIVE }],
      },
      { ...baseJob, minVehicleClass: 'SEMI', chargeableWeightKg: 10_000 },
    );
    expect(res.eligible).toBe(false);
    expect(res.nearMatch).toBe(true);
    expect(res.nearMatchReason).toContain('HC');
  });

  it('marks NEAR_MATCH when carrier has HC driver but only a VAN for a SEMI job', () => {
    const res = evaluateCarrierJobMatch(
      {
        ...baseCompany,
        drivers: [
          {
            id: 'drv-hc',
            status: DriverStatus.ACTIVE,
            licenceClass: 'HC',
            licenceExpiry: futureExpiry,
            nhvrAcknowledgedAt: nhvrAck,
          },
        ],
      },
      { ...baseJob, minVehicleClass: 'SEMI', chargeableWeightKg: 10_000 },
    );
    expect(res.eligible).toBe(false);
    expect(res.nearMatch).toBe(true);
    expect(res.nearMatchReason).toContain('Semi');
  });

  it('strictly rejects undersized VAN for a RIGID_1_2T job even when weight is under 1.5t', () => {
    const res = evaluateCarrierJobMatch(baseCompany, {
      ...baseJob,
      minVehicleClass: 'RIGID_1_2T',
      chargeableWeightKg: 1400,
    });
    expect(res.eligible).toBe(false);
    expect(res.nearMatch).toBe(true);
  });

  it('enforces requiredTrailerBodyType and requiresMezzanineFloor on matched vehicles', () => {
    const semiCompany = {
      ...baseCompany,
      vehicles: [
        {
          vehicleClass: 'SEMI',
          status: VehicleStatus.ACTIVE,
          trailerBodyType: 'FLATBED',
          hasMezzanineFloor: false,
        },
      ],
      drivers: [
        {
          id: 'drv-hc',
          status: DriverStatus.ACTIVE,
          licenceClass: 'HC',
          licenceExpiry: futureExpiry,
          nhvrAcknowledgedAt: nhvrAck,
        },
      ],
    };

    const wrongBody = evaluateCarrierJobMatch(semiCompany, {
      ...baseJob,
      minVehicleClass: 'SEMI',
      requiredTrailerBodyType: 'TAUTLINER',
    });
    expect(wrongBody.eligible).toBe(false);
    expect(wrongBody.nearMatch).toBe(true);
    expect(wrongBody.nearMatchReason).toContain('TAUTLINER');

    const missingMezz = evaluateCarrierJobMatch(semiCompany, {
      ...baseJob,
      minVehicleClass: 'SEMI',
      requiresMezzanineFloor: true,
    });
    expect(missingMezz.eligible).toBe(false);
    expect(missingMezz.nearMatch).toBe(true);
    expect(missingMezz.nearMatchReason).toContain('Mezzanine');
  });
});
