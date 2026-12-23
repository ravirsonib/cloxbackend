import { ForbiddenException } from '@nestjs/common';
import {
  CompanyStatus,
  CompanyType,
  ComplianceCaseStatus,
  ComplianceCaseType,
  ComplianceDocStatus,
  ComplianceDocType,
  DriverStatus,
  VehicleMaintenanceCause,
  VehicleStatus,
} from '@prisma/client';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { AdminRole } from '../../shared/types';
import { ComplianceService } from './compliance.service';

const superAdmin: AuthenticatedPrincipal = {
  id: 'admin-1',
  email: 'super@yopmail.com',
  role: AdminRole.SUPER_ADMIN,
  kind: 'admin',
  regionCodes: [],
  territoryCodes: [],
};

const stateMaster: AuthenticatedPrincipal = {
  id: 'admin-state',
  email: 'state@yopmail.com',
  role: AdminRole.STATE_MASTER,
  kind: 'admin',
  regionCodes: ['VIC'],
  territoryCodes: [],
};

describe('ComplianceService CARRIER_FLEET_RWC + CARRIER_DRIVER_LICENCE', () => {
  const audit = { recordPlatform: jest.fn() };
  const abr = { lookupAbn: jest.fn() };
  const scope = {
    assertAdmin: jest.fn(),
    assertRegionAccess: jest.fn(),
  };
  const notifications = {
    sendComplianceDecisionEmail: jest.fn(),
  };
  const attribution = {
    assertLocalOwnsCompany: jest.fn(),
  };

  function makeService(prisma: Record<string, unknown>) {
    return new ComplianceService(
      prisma as never,
      audit as never,
      scope as never,
      attribution as never,
      abr as never,
      notifications as never,
      { applyProposedChanges: jest.fn() } as never,
    );
  }

  beforeEach(() => jest.clearAllMocks());

  it('approve fleet RWC activates PENDING_REVIEW vehicles; company unchanged', async () => {
    const txVehicle = { updateMany: jest.fn() };
    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-fleet',
          status: ComplianceCaseStatus.OPEN,
          caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
          companyId: 'co-c',
          region: { code: 'VIC' },
          company: {
            id: 'co-c',
            type: CompanyType.CARRIER,
            status: CompanyStatus.BID_ELIGIBLE,
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [{ id: 'rwc-1', vehicleId: 'veh-1' }],
        }),
        update: jest.fn(),
      },
      complianceDocument: { updateMany: jest.fn() },
      company: { update: jest.fn() },
      $transaction: jest.fn().mockImplementation(async (fn: (tx: unknown) => unknown) => {
        const tx = {
          complianceCase: { update: jest.fn() },
          complianceDocument: { updateMany: jest.fn() },
          company: { update: jest.fn() },
          vehicle: txVehicle,
          driver: { updateMany: jest.fn() },
        };
        return fn(tx);
      }),
    };

    const result = await makeService(prisma).approve(superAdmin, 'case-fleet', {
      note: 'fleet ok',
    });
    expect(result).toEqual({
      id: 'case-fleet',
      status: ComplianceCaseStatus.APPROVED,
      companyStatus: CompanyStatus.BID_ELIGIBLE,
    });
    expect(prisma.company.update).not.toHaveBeenCalled();
    expect(txVehicle.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['veh-1'] },
        companyId: 'co-c',
        OR: [
          { status: VehicleStatus.PENDING_REVIEW },
          {
            status: VehicleStatus.MAINTENANCE,
            maintenanceCause: VehicleMaintenanceCause.RWC_EXPIRED,
          },
        ],
      },
      data: {
        status: VehicleStatus.ACTIVE,
        maintenanceCause: null,
        maintenanceStartedAt: null,
        disabledAt: null,
        disabledReason: null,
        disabledNote: null,
      },
    });
  });

  it('State Master cannot approve CARRIER_FLEET_RWC', async () => {
    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-fleet',
          status: ComplianceCaseStatus.OPEN,
          caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
          companyId: 'co-c',
          region: { code: 'VIC' },
          company: {
            id: 'co-c',
            type: CompanyType.CARRIER,
            status: CompanyStatus.BID_ELIGIBLE,
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [],
        }),
      },
    };
    await expect(
      makeService(prisma).approve(stateMaster, 'case-fleet', { note: 'no' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('approve CARRIER_DRIVER_LICENCE activates PENDING_REVIEW drivers', async () => {
    const txDriver = { updateMany: jest.fn() };
    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-drv',
          status: ComplianceCaseStatus.OPEN,
          caseType: ComplianceCaseType.CARRIER_DRIVER_LICENCE,
          companyId: 'co-c',
          region: { code: 'VIC' },
          company: {
            id: 'co-c',
            type: CompanyType.CARRIER,
            status: CompanyStatus.BID_ELIGIBLE,
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [{ id: 'lic-1', driverId: 'drv-1' }],
        }),
        update: jest.fn(),
      },
      complianceDocument: { updateMany: jest.fn() },
      company: { update: jest.fn() },
      $transaction: jest.fn().mockImplementation(async (fn: (tx: unknown) => unknown) => {
        const tx = {
          complianceCase: { update: jest.fn() },
          complianceDocument: { updateMany: jest.fn() },
          vehicle: { updateMany: jest.fn() },
          driver: txDriver,
        };
        return fn(tx);
      }),
    };

    const result = await makeService(prisma).approve(superAdmin, 'case-drv', {
      note: 'licence ok',
    });
    expect(result).toEqual({
      id: 'case-drv',
      status: ComplianceCaseStatus.APPROVED,
      companyStatus: CompanyStatus.BID_ELIGIBLE,
    });
    expect(txDriver.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['drv-1'] },
        companyId: 'co-c',
        status: DriverStatus.PENDING_REVIEW,
      },
      data: { status: DriverStatus.ACTIVE },
    });
  });

  it('approve single driver in CARRIER_DRIVER_LICENCE activates only that driver and keeps case OPEN if others unreviewed', async () => {
    const txDriver = { updateMany: jest.fn() };
    const txComplianceDoc = {
      updateMany: jest.fn(),
      count: jest.fn().mockResolvedValue(1), // 1 unreviewed document still remains!
    };
    const txComplianceCase = { update: jest.fn() };
    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-multi-drv',
          status: ComplianceCaseStatus.OPEN,
          caseType: ComplianceCaseType.CARRIER_DRIVER_LICENCE,
          companyId: 'co-c',
          region: { code: 'VIC' },
          company: {
            id: 'co-c',
            type: CompanyType.CARRIER,
            status: CompanyStatus.ACTIVE,
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [
            { id: 'lic-1', driverId: 'drv-1' },
            { id: 'lic-2', driverId: 'drv-2' },
          ],
        }),
        update: jest.fn(),
      },
      complianceDocument: { updateMany: jest.fn() },
      company: { update: jest.fn() },
      $transaction: jest.fn().mockImplementation(async (fn: (tx: unknown) => unknown) => {
        const tx = {
          complianceCase: txComplianceCase,
          complianceDocument: txComplianceDoc,
          vehicle: { updateMany: jest.fn() },
          driver: txDriver,
        };
        return fn(tx);
      }),
    };

    const result = await makeService(prisma).approve(superAdmin, 'case-multi-drv', {
      note: 'driver 1 approved',
      driverId: 'drv-1',
    });

    expect(result).toEqual({
      id: 'case-multi-drv',
      status: ComplianceCaseStatus.OPEN, // Case remains OPEN because drv-2 is not yet reviewed!
      companyStatus: CompanyStatus.ACTIVE,
    });
    // Only drv-1's document was updated
    expect(txComplianceDoc.updateMany).toHaveBeenCalledWith({
      where: { caseId: 'case-multi-drv', driverId: 'drv-1' },
      data: expect.objectContaining({ status: ComplianceDocStatus.APPROVED }),
    });
    // Only drv-1 was activated
    expect(txDriver.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['drv-1'] },
        companyId: 'co-c',
        status: DriverStatus.PENDING_REVIEW,
      },
      data: { status: DriverStatus.ACTIVE },
    });
    // Case itself was not updated to APPROVED
    expect(txComplianceCase.update).not.toHaveBeenCalled();
  });

  it('rejecting older documentId for a driver keeps newer renewed document under review and keeps case OPEN', async () => {
    const txComplianceDoc = {
      updateMany: jest.fn(),
      count: jest.fn().mockResolvedValue(1), // 1 document (the renewed one) is still UNDER_REVIEW!
    };
    const txComplianceCase = { update: jest.fn() };
    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-renew-drv',
          status: ComplianceCaseStatus.OPEN,
          caseType: ComplianceCaseType.CARRIER_DRIVER_LICENCE,
          companyId: 'co-c',
          region: { code: 'VIC' },
          company: {
            id: 'co-c',
            type: CompanyType.CARRIER,
            status: CompanyStatus.ACTIVE,
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [
            { id: 'lic-old', driverId: 'drv-1', status: ComplianceDocStatus.UNDER_REVIEW },
            { id: 'lic-renewed', driverId: 'drv-1', status: ComplianceDocStatus.UNDER_REVIEW },
          ],
        }),
        update: jest.fn(),
      },
      complianceDocument: { updateMany: jest.fn() },
      company: { update: jest.fn() },
      $transaction: jest.fn().mockImplementation(async (fn: (tx: unknown) => unknown) => {
        const tx = {
          complianceCase: txComplianceCase,
          complianceDocument: txComplianceDoc,
          vehicle: { updateMany: jest.fn() },
          driver: { updateMany: jest.fn() },
        };
        return fn(tx);
      }),
    };

    const result = await makeService(prisma).reject(superAdmin, 'case-renew-drv', {
      note: 'older licence expired/expiring soon',
      driverId: 'drv-1',
      documentId: 'lic-old',
    });

    expect(result).toEqual({
      id: 'case-renew-drv',
      status: ComplianceCaseStatus.OPEN, // Case remains OPEN because renewed document lic-renewed is still unreviewed!
      companyStatus: CompanyStatus.ACTIVE,
    });
    // Only the older document lic-old was rejected
    expect(txComplianceDoc.updateMany).toHaveBeenCalledWith({
      where: { caseId: 'case-renew-drv', id: 'lic-old' },
      data: expect.objectContaining({
        status: ComplianceDocStatus.REJECTED,
        reviewNote: 'older licence expired/expiring soon',
      }),
    });
    // Case itself was not updated to REJECTED because renewed document is still pending
    expect(txComplianceCase.update).not.toHaveBeenCalled();
  });

  it('State Master cannot approve CARRIER_DRIVER_LICENCE', async () => {
    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-drv',
          status: ComplianceCaseStatus.OPEN,
          caseType: ComplianceCaseType.CARRIER_DRIVER_LICENCE,
          companyId: 'co-c',
          region: { code: 'VIC' },
          company: {
            id: 'co-c',
            type: CompanyType.CARRIER,
            status: CompanyStatus.BID_ELIGIBLE,
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [],
        }),
      },
    };
    await expect(
      makeService(prisma).approve(stateMaster, 'case-drv', { note: 'no' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('getCase includes vehicle registration for RWC docs', async () => {
    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-kyb',
          status: ComplianceCaseStatus.OPEN,
          caseType: ComplianceCaseType.CARRIER_KYB,
          companyId: 'co-c',
          infoRequestedAt: null,
          region: { code: 'VIC' },
          company: {
            id: 'co-c',
            type: CompanyType.CARRIER,
            status: CompanyStatus.PENDING_REVIEW,
            abn: '51824753556',
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [
            {
              id: 'rwc-1',
              docType: 'RWC',
              vehicleId: 'veh-1',
              driverId: null,
              status: ComplianceDocStatus.UNDER_REVIEW,
              createdAt: new Date('2026-10-22T00:00:00Z'),
              originalFilename: 'rwc.pdf',
              expiresAt: null,
            },
          ],
        }),
      },
      vehicle: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'veh-1', registration: 'ABC123', label: 'Primary', status: VehicleStatus.ACTIVE },
        ]),
      },
      driver: { findMany: jest.fn() },
    };

    const result = await makeService(prisma).getCase(superAdmin, 'case-kyb');
    expect(result.documents[0]).toMatchObject({
      id: 'rwc-1',
      vehicleRegistration: 'ABC123',
      vehicleLabel: 'Primary',
      vehicleStatus: VehicleStatus.ACTIVE,
    });
  });

  it('getCase includes driver identity for licence docs', async () => {
    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-drv',
          status: ComplianceCaseStatus.OPEN,
          caseType: ComplianceCaseType.CARRIER_DRIVER_LICENCE,
          companyId: 'co-c',
          infoRequestedAt: null,
          region: { code: 'VIC' },
          company: {
            id: 'co-c',
            type: CompanyType.CARRIER,
            status: CompanyStatus.BID_ELIGIBLE,
            abn: null,
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [
            {
              id: 'lic-1',
              docType: 'DRIVER_LICENCE',
              vehicleId: null,
              driverId: 'drv-1',
              status: ComplianceDocStatus.UNDER_REVIEW,
              createdAt: new Date('2026-10-22T00:00:00Z'),
              originalFilename: 'licence.pdf',
              expiresAt: null,
            },
          ],
        }),
      },
      vehicle: { findMany: jest.fn() },
      driver: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'drv-1',
            status: DriverStatus.PENDING_REVIEW,
            licenceClass: 'HC',
            user: { email: 'd@yopmail.com', name: 'Driver One' },
          },
        ]),
      },
    };

    const result = await makeService(prisma).getCase(superAdmin, 'case-drv');
    expect(result.documents[0]).toMatchObject({
      id: 'lic-1',
      driverEmail: 'd@yopmail.com',
      driverName: 'Driver One',
      driverLicenceClass: 'HC',
      driverStatus: DriverStatus.PENDING_REVIEW,
    });
  });

  it('CARRIER_KYB item approve vehicle activates vehicle but leaves case and company pending', async () => {
    const tx = {
      complianceDocument: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      vehicle: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      driver: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      complianceCase: { update: jest.fn() },
      company: { update: jest.fn() },
    };
    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-kyb',
          caseType: ComplianceCaseType.CARRIER_KYB,
          status: ComplianceCaseStatus.OPEN,
          companyId: 'co-1',
          company: {
            id: 'co-1',
            type: CompanyType.CARRIER,
            status: CompanyStatus.PENDING_VERIFICATION,
            legalName: 'Acme Carrier',
            email: 'carrier@yopmail.com',
            homeRegion: { code: 'VIC' },
            homeRegionId: 'reg-vic',
            referredByAdminUserId: null,
          },
          documents: [
            {
              id: 'doc-rwc-1',
              docType: 'RWC',
              vehicleId: 'veh-1',
              driverId: null,
              status: ComplianceDocStatus.UPLOADED,
            },
            {
              id: 'doc-pl-1',
              docType: 'PUBLIC_LIABILITY',
              vehicleId: null,
              driverId: null,
              status: ComplianceDocStatus.UPLOADED,
            },
          ],
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
    };

    const service = makeService(prisma);
    const result = await service.approve(superAdmin, 'case-kyb', {
      vehicleId: 'veh-1',
      documentId: 'doc-rwc-1',
    });

    expect(result).toMatchObject({
      id: 'case-kyb',
      status: ComplianceCaseStatus.OPEN,
      companyStatus: CompanyStatus.PENDING_VERIFICATION,
    });
    expect(tx.complianceDocument.updateMany).toHaveBeenCalledWith({
      where: { caseId: 'case-kyb', id: 'doc-rwc-1' },
      data: expect.objectContaining({ status: ComplianceDocStatus.APPROVED }),
    });
    expect(tx.vehicle.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['veh-1'] },
        companyId: 'co-1',
        OR: [
          { status: VehicleStatus.PENDING_REVIEW },
          {
            status: VehicleStatus.MAINTENANCE,
            maintenanceCause: VehicleMaintenanceCause.RWC_EXPIRED,
          },
        ],
      },
      data: {
        status: VehicleStatus.ACTIVE,
        maintenanceCause: null,
        maintenanceStartedAt: null,
        disabledAt: null,
        disabledReason: null,
        disabledNote: null,
      },
    });
    // Crucial: CARRIER_KYB case itself and company MUST NOT be approved yet!
    expect(tx.complianceCase.update).not.toHaveBeenCalled();
    expect(tx.company.update).not.toHaveBeenCalled();
  });

  it('approving 1 of 2 pending documents for a vehicle keeps vehicle in PENDING_REVIEW', async () => {
    const tx = {
      complianceDocument: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([
          {
            vehicleId: 'veh-semi',
            docType: ComplianceDocType.RWC,
            vehicleUnitId: 'unit-powered',
            status: ComplianceDocStatus.APPROVED,
          },
          {
            vehicleId: 'veh-semi',
            docType: ComplianceDocType.RWC,
            vehicleUnitId: 'unit-trailer-1',
            status: ComplianceDocStatus.UPLOADED,
          },
        ]),
        count: jest.fn().mockResolvedValue(1),
      },
      vehicle: {
        findMany: jest.fn(),
        updateMany: jest.fn(),
      },
      driver: { updateMany: jest.fn() },
      complianceCase: { update: jest.fn() },
      company: { update: jest.fn() },
    };

    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-semi',
          caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
          status: ComplianceCaseStatus.OPEN,
          companyId: 'co-1',
          region: { code: 'VIC' },
          company: {
            id: 'co-1',
            type: CompanyType.CARRIER,
            status: CompanyStatus.BID_ELIGIBLE,
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [
            {
              id: 'doc-powered',
              docType: ComplianceDocType.RWC,
              vehicleId: 'veh-semi',
              vehicleUnitId: 'unit-powered',
              status: ComplianceDocStatus.UPLOADED,
            },
            {
              id: 'doc-trailer',
              docType: ComplianceDocType.RWC,
              vehicleId: 'veh-semi',
              vehicleUnitId: 'unit-trailer-1',
              status: ComplianceDocStatus.UPLOADED,
            },
          ],
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
    };

    const result = await makeService(prisma).approve(superAdmin, 'case-semi', {
      documentId: 'doc-powered',
    });

    expect(result).toMatchObject({
      id: 'case-semi',
      status: ComplianceCaseStatus.OPEN,
    });
    expect(tx.vehicle.updateMany).not.toHaveBeenCalled();
    expect(tx.complianceCase.update).not.toHaveBeenCalled();
  });

  it('approving the final pending document activates multi-unit vehicle only when all required unit RWCs are approved', async () => {
    const futureExpiry = new Date(Date.now() + 90 * 86_400_000);
    const tx = {
      complianceDocument: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest
          .fn()
          // 1st call: case documents for veh-semi (includes an older REJECTED doc replaced by APPROVED)
          .mockResolvedValueOnce([
            {
              vehicleId: 'veh-semi',
              docType: ComplianceDocType.RWC,
              vehicleUnitId: 'unit-trailer-1',
              status: ComplianceDocStatus.APPROVED,
            },
            {
              vehicleId: 'veh-semi',
              docType: ComplianceDocType.RWC,
              vehicleUnitId: 'unit-trailer-1',
              status: ComplianceDocStatus.REJECTED,
            },
            {
              vehicleId: 'veh-semi',
              docType: ComplianceDocType.RWC,
              vehicleUnitId: 'unit-powered',
              status: ComplianceDocStatus.APPROVED,
            },
          ])
          // 2nd call: RWC docs for multi-unit completeness
          .mockResolvedValueOnce([
            {
              vehicleId: 'veh-semi',
              vehicleUnitId: 'unit-trailer-1',
              status: ComplianceDocStatus.APPROVED,
              expiresAt: futureExpiry,
            },
            {
              vehicleId: 'veh-semi',
              vehicleUnitId: 'unit-powered',
              status: ComplianceDocStatus.APPROVED,
              expiresAt: futureExpiry,
            },
          ]),
        count: jest.fn().mockResolvedValue(0),
      },
      vehicle: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'veh-semi',
            vehicleClass: 'SEMI',
            combinationConfig: 'SEMI',
            registration: 'PM-01',
            units: [
              { id: 'unit-powered', role: 'POWERED', registration: 'PM-01' },
              { id: 'unit-trailer-1', role: 'TRAILER_1', registration: 'TR-01' },
            ],
          },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      driver: { updateMany: jest.fn() },
      complianceCase: { update: jest.fn() },
      company: { update: jest.fn() },
    };

    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-semi',
          caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
          status: ComplianceCaseStatus.OPEN,
          companyId: 'co-1',
          region: { code: 'VIC' },
          company: {
            id: 'co-1',
            type: CompanyType.CARRIER,
            status: CompanyStatus.BID_ELIGIBLE,
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [
            {
              id: 'doc-powered',
              docType: ComplianceDocType.RWC,
              vehicleId: 'veh-semi',
              vehicleUnitId: 'unit-powered',
              status: ComplianceDocStatus.APPROVED,
            },
            {
              id: 'doc-trailer',
              docType: ComplianceDocType.RWC,
              vehicleId: 'veh-semi',
              vehicleUnitId: 'unit-trailer-1',
              status: ComplianceDocStatus.UPLOADED,
            },
          ],
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
    };

    const result = await makeService(prisma).approve(superAdmin, 'case-semi', {
      documentId: 'doc-trailer',
    });

    expect(result).toMatchObject({
      id: 'case-semi',
      status: ComplianceCaseStatus.APPROVED,
    });
    expect(tx.vehicle.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['veh-semi'] },
        companyId: 'co-1',
        OR: [
          { status: VehicleStatus.PENDING_REVIEW },
          {
            status: VehicleStatus.MAINTENANCE,
            maintenanceCause: VehicleMaintenanceCause.RWC_EXPIRED,
          },
        ],
      },
      data: {
        status: VehicleStatus.ACTIVE,
        maintenanceCause: null,
        maintenanceStartedAt: null,
        disabledAt: null,
        disabledReason: null,
        disabledNote: null,
      },
    });
  });

  it('SEMI with only prime-mover RWC approved (missing trailer RWC) stays PENDING_REVIEW', async () => {
    const futureExpiry = new Date(Date.now() + 90 * 86_400_000);
    const tx = {
      complianceDocument: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            {
              vehicleId: 'veh-semi',
              docType: ComplianceDocType.RWC,
              vehicleUnitId: 'unit-powered',
              status: ComplianceDocStatus.APPROVED,
            },
          ])
          .mockResolvedValueOnce([
            {
              vehicleId: 'veh-semi',
              vehicleUnitId: 'unit-powered',
              status: ComplianceDocStatus.APPROVED,
              expiresAt: futureExpiry,
            },
          ]),
        count: jest.fn().mockResolvedValue(0),
      },
      vehicle: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'veh-semi',
            vehicleClass: 'SEMI',
            combinationConfig: 'SEMI',
            registration: 'PM-01',
            units: [
              { id: 'unit-powered', role: 'POWERED', registration: 'PM-01' },
              { id: 'unit-trailer-1', role: 'TRAILER_1', registration: 'TR-01' },
            ],
          },
        ]),
        updateMany: jest.fn(),
      },
      driver: { updateMany: jest.fn() },
      complianceCase: { update: jest.fn() },
      company: { update: jest.fn() },
    };

    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-semi-partial',
          caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
          status: ComplianceCaseStatus.OPEN,
          companyId: 'co-1',
          region: { code: 'VIC' },
          company: {
            id: 'co-1',
            type: CompanyType.CARRIER,
            status: CompanyStatus.BID_ELIGIBLE,
            email: 'c@yopmail.com',
            legalName: 'Carrier',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: null,
          },
          documents: [
            {
              id: 'doc-powered',
              docType: ComplianceDocType.RWC,
              vehicleId: 'veh-semi',
              vehicleUnitId: 'unit-powered',
              status: ComplianceDocStatus.UPLOADED,
            },
          ],
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
    };

    await makeService(prisma).approve(superAdmin, 'case-semi-partial', {
      documentId: 'doc-powered',
    });

    expect(tx.vehicle.updateMany).not.toHaveBeenCalled();
  });
});
