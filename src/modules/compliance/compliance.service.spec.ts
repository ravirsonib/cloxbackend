import { createHash } from 'crypto';
import {
  ComplianceCaseStatus,
  ComplianceCaseType,
  ComplianceDocStatus,
  ComplianceDocType,
  VehicleMaintenanceCause,
  VehicleStatus,
} from '@prisma/client';
import { AbrService } from './abr.service';
import { ComplianceService } from './compliance.service';
import { AppRole } from '../../shared/types';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';

describe('ComplianceService gates', () => {
  it('denies Local BDE approve via assertCanDecide path', async () => {
    const prisma = {
      isConnected: () => true,
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: '00000000-0000-4000-8000-000000000099',
          status: 'OPEN',
          company: {
            id: 'co-1',
            homeRegionId: 'reg-1',
            homeRegion: { code: 'VIC' },
            referredByAdminUserId: 'local-1',
          },
          region: { code: 'VIC' },
          documents: [],
        }),
      },
    };
    const audit = { recordPlatform: jest.fn() };
    const scope = {
      assertAdmin: jest.fn(),
      assertRegionAccess: jest.fn(),
      allowedRegionCodes: jest.fn(),
    };
    const abr = { lookupAbn: jest.fn() } as unknown as AbrService;

    const service = new ComplianceService(
      prisma as never,
      audit as never,
      scope as never,
      {
        assertLocalOwnsCompany: jest.fn(),
        complianceCaseBookFilter: jest.fn().mockReturnValue(null),
      } as never,
      abr,
      {
        sendComplianceApprovedEmail: jest.fn().mockResolvedValue({ skipped: true }),
        sendComplianceInfoRequestedEmail: jest.fn().mockResolvedValue({ skipped: true }),
      } as never,
      { applyProposedChanges: jest.fn() } as never
    );

    const local: AuthenticatedPrincipal = {
      id: 'local-1',
      email: 'local.mel@yopmail.com',
      role: AppRole.LOCAL_BDE,
      kind: 'admin',
      regionCodes: ['VIC'],
      territoryCodes: ['MEL'],
    };

    await expect(
      service.approve(local, '00000000-0000-4000-8000-000000000099', {}),
    ).rejects.toThrow(/Local BDE|Insufficient/);
  });
});

describe('ComplianceService fleet RWC reactivation & reconciliation', () => {

  it('approving CARRIER_FLEET_RWC reactivates MAINTENANCE (RWC_EXPIRED) vehicle and closes RWC_EXPIRED work order', async () => {
    const vehicleUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const woUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const caseUpdate = jest.fn().mockResolvedValue({ id: 'case-rwc-1', status: 'APPROVED' });
    const docUpdateMany = jest.fn().mockResolvedValue({ count: 1 });

    const tx = {
      complianceDocument: {
        updateMany: docUpdateMany,
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            {
              vehicleId: 'veh-1',
              docType: ComplianceDocType.RWC,
              vehicleUnitId: 'unit-pm',
              status: ComplianceDocStatus.APPROVED,
            },
          ])
          .mockResolvedValueOnce([
            {
              vehicleId: 'veh-1',
              vehicleUnitId: 'unit-pm',
              status: ComplianceDocStatus.APPROVED,
              expiresAt: new Date('2028-01-01T00:00:00Z'),
            },
          ]),
        count: jest.fn().mockResolvedValue(0),
      },
      vehicle: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'veh-1',
            vehicleClass: 'UTE',
            combinationConfig: 'SINGLE',
            registration: 'ABC123',
            status: VehicleStatus.MAINTENANCE,
            maintenanceCause: VehicleMaintenanceCause.RWC_EXPIRED,
            units: [{ id: 'unit-pm', role: 'POWERED', registration: 'ABC123' }],
          },
        ]),
        updateMany: vehicleUpdateMany,
      },
      vehicleMaintenanceWorkOrder: {
        updateMany: woUpdateMany,
      },
      complianceCase: {
        update: caseUpdate,
      },
    };

    const prisma = {
      isConnected: () => true,
      $transaction: jest.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
      complianceCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-rwc-1',
          companyId: 'co-1',
          caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
          status: ComplianceCaseStatus.OPEN,
          company: {
            id: 'co-1',
            legalName: 'Test Carrier',
            email: 'carrier@example.com.au',
            type: 'CARRIER',
            status: 'BID_ELIGIBLE',
            homeRegionId: 'reg-1',
            homeRegion: { code: 'VIC' },
          },
          region: { code: 'VIC' },
          documents: [
            {
              id: 'doc-rwc-1',
              vehicleId: 'veh-1',
              vehicleUnitId: 'unit-pm',
              docType: ComplianceDocType.RWC,
              status: ComplianceDocStatus.UNDER_REVIEW,
            },
          ],
        }),
      },
      user: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const service = new ComplianceService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      {
        assertAdmin: jest.fn(),
        assertRegionAccess: jest.fn(),
        allowedRegionCodes: jest.fn().mockReturnValue(null),
      } as never,
      {
        assertLocalOwnsCompany: jest.fn(),
        complianceCaseBookFilter: jest.fn().mockReturnValue(null),
      } as never,
      { lookupAbn: jest.fn() } as unknown as AbrService,
      {
        sendComplianceApprovedEmail: jest.fn().mockResolvedValue({ skipped: true }),
        sendComplianceInfoRequestedEmail: jest.fn().mockResolvedValue({ skipped: true }),
      } as never,
      { applyProposedChanges: jest.fn() } as never,
    );

    const superAdmin: AuthenticatedPrincipal = {
      id: 'sup-1',
      email: 'super@clox.com.au',
      role: AppRole.SUPER_ADMIN,
      kind: 'admin',
      regionCodes: [],
      territoryCodes: [],
    };

    const res = await service.approve(superAdmin, 'case-rwc-1', { documentId: 'doc-rwc-1' });
    expect(res.status).toBe(ComplianceCaseStatus.APPROVED);
    expect(vehicleUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ['veh-1'] },
          OR: expect.arrayContaining([
            { status: VehicleStatus.PENDING_REVIEW },
            {
              status: VehicleStatus.MAINTENANCE,
              maintenanceCause: VehicleMaintenanceCause.RWC_EXPIRED,
            },
          ]),
        }),
        data: expect.objectContaining({
          status: VehicleStatus.ACTIVE,
          maintenanceCause: null,
        }),
      }),
    );
    expect(woUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          vehicleId: { in: ['veh-1'] },
          cause: VehicleMaintenanceCause.RWC_EXPIRED,
          clearedAt: null,
        }),
      }),
    );
  });

  it('listCases reconciles orphan UPLOADED vehicle compliance docs into CARRIER_FLEET_RWC automatically', async () => {
    const createCase = jest.fn().mockResolvedValue({
      id: 'case-fleet-new',
      regionId: 'reg-1',
      status: ComplianceCaseStatus.OPEN,
    });
    const updateDocs = jest.fn().mockResolvedValue({ count: 1 });

    const prisma = {
      isConnected: () => true,
      $transaction: jest
        .fn()
        .mockImplementation((ops: Array<Promise<unknown>>) => Promise.all(ops)),
      complianceDocument: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: 'doc-veh-orphan',
              companyId: 'co-carrier-1',
              company: {
                id: 'co-carrier-1',
                homeRegionId: 'reg-1',
                legalName: 'On-Trip Carrier Pty Ltd',
              },
            },
          ]),
        updateMany: updateDocs,
      },
      complianceCase: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: createCase,
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    const service = new ComplianceService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      {
        assertAdmin: jest.fn(),
        assertRegionAccess: jest.fn(),
        allowedRegionCodes: jest.fn().mockReturnValue(null),
      } as never,
      {
        assertLocalOwnsCompany: jest.fn(),
        complianceCaseBookFilter: jest.fn().mockReturnValue(null),
      } as never,
      { lookupAbn: jest.fn() } as unknown as AbrService,
      {
        sendComplianceApprovedEmail: jest.fn().mockResolvedValue({ skipped: true }),
        sendComplianceInfoRequestedEmail: jest.fn().mockResolvedValue({ skipped: true }),
      } as never,
      { applyProposedChanges: jest.fn() } as never,
    );

    await service.listCases(
      {
        id: 'sup-1',
        email: 'super@clox.com.au',
        role: AppRole.SUPER_ADMIN,
        kind: 'admin',
        regionCodes: [],
        territoryCodes: [],
      },
      { page: 1, pageSize: 20 },
    );

    expect(createCase).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          companyId: 'co-carrier-1',
          caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
          status: ComplianceCaseStatus.OPEN,
        }),
      }),
    );
    expect(updateDocs).toHaveBeenCalledWith({
      where: { id: { in: ['doc-veh-orphan'] } },
      data: {
        caseId: 'case-fleet-new',
        status: ComplianceDocStatus.UNDER_REVIEW,
      },
    });
  });
});

describe('AbrService', () => {
  it('returns assist-only stub when ABR_GUID missing', async () => {
    const config = {
      get: () => undefined,
    };
    const abr = new AbrService(config as never);
    const result = await abr.lookupAbn('51824753556');
    expect(result.configured).toBe(false);
    expect(result.active).toBeNull();
    expect(result.message).toMatch(/not configured/i);
  });
});

describe('document hash helper', () => {
  it('sha256 hex length is 64', () => {
    const hash = createHash('sha256').update('clox').digest('hex');
    expect(hash).toHaveLength(64);
  });
});
