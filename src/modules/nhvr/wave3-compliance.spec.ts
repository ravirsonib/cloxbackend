import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  CompanyStatus,
  ComplianceDocStatus,
  DailySheetStatus,
  DriverStatus,
  EwdActivityType,
} from '@prisma/client';
import {
  evaluateAssignmentCompliance,
  USABLE_COMPLIANCE_DOC_STATUSES,
} from '../jobs/assignment-gates';
import { NhvrCalculatorService } from './nhvr-calculator.service';
import { NhvrService } from './nhvr.service';
import { AbrWatchdog } from '../compliance/abr.watchdog';

describe('Wave 3 Compliance, NHVR & Fleet Safety Regression Suite', () => {
  describe('QA-CMP-01: APPROVED-only docs, real-time carrier insurance & multi-unit RWC gates', () => {
    it('restricts USABLE_COMPLIANCE_DOC_STATUSES strictly to APPROVED', () => {
      expect(USABLE_COMPLIANCE_DOC_STATUSES).toEqual([ComplianceDocStatus.APPROVED]);
    });

    it('blocks assignment when carrier company is SUSPENDED or missing APPROVED insurance', async () => {
      const prisma: Record<string, any> = {
        company: {
          findUnique: jest.fn().mockResolvedValue({ status: CompanyStatus.SUSPENDED }),
        },
        complianceDocument: { findFirst: jest.fn().mockResolvedValue({ id: 'doc-1' }) },
      };
      const res = await evaluateAssignmentCompliance(prisma as never, {
        driver: {
          id: 'drv-1',
          status: DriverStatus.ACTIVE,
          licenceClass: 'HR',
          licenceExpiry: new Date('2030-01-01'),
          nhvrAcknowledgedAt: new Date(),
        },
        vehicleId: 'veh-1',
        vehicleClass: 'RIGID_8T',
        companyId: 'co-suspended',
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('CARRIER_NOT_ELIGIBLE');
    });

    it('blocks multi-unit vehicle when Trailer 2 RWC is missing/expired', async () => {
      const prisma: Record<string, any> = {
        company: {
          findUnique: jest.fn().mockResolvedValue({ status: CompanyStatus.BID_ELIGIBLE }),
        },
        vehicleUnit: {
          findMany: jest.fn().mockResolvedValue([{ id: 'unit-pm' }, { id: 'unit-t1' }]),
        },
        complianceDocument: {
          // 1: PL, 2: CARGO, 3: DRIVER_LICENCE, 4: unit-pm RWC (ok), 5: unit-t1 RWC (MISSING)
          findFirst: jest
            .fn()
            .mockResolvedValueOnce({ id: 'doc-pl' })
            .mockResolvedValueOnce({ id: 'doc-cargo' })
            .mockResolvedValueOnce({ id: 'doc-lic' })
            .mockResolvedValueOnce({ id: 'doc-rwc-pm' })
            .mockResolvedValueOnce(null),
        },
      };
      const res = await evaluateAssignmentCompliance(prisma as never, {
        driver: {
          id: 'drv-1',
          status: DriverStatus.ACTIVE,
          licenceClass: 'MC',
          licenceExpiry: new Date('2030-01-01'),
          nhvrAcknowledgedAt: new Date(),
        },
        vehicleId: 'veh-bdouble',
        vehicleClass: 'VAN',
        companyId: 'co-1',
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('VEHICLE_RWC_REQUIRED');
    });
  });

  describe('QA-CMP-02: NHVR EWD HVNL math, AFM lock & manual tampering prevention', () => {
    it('enforces legal HVNL 315m (5h 15m) Standard Solo and 360m (6h 00m) BFM limits', () => {
      const calc = new NhvrCalculatorService();
      expect(calc.getWorkLimitMinutes()).toBe(315);
      expect(calc.getSchemeLimits('STANDARD_SOLO').workLimitMinutes).toBe(315);
      expect(calc.getSchemeLimits('BFM_SOLO').workLimitMinutes).toBe(360);
      expect(calc.checkShortTermBreach(320)).not.toBeNull();
    });

    it('clamps straddling intervals in filterWindow to cutoff and recomputes duration', () => {
      const calc = new NhvrCalculatorService();
      const now = new Date('2026-12-18T12:00:00.000Z');
      // Interval started 9h ago, ended 7h ago (2h total, 1h inside 8h window)
      const start = new Date(now.getTime() - 9 * 3600_000);
      const end = new Date(now.getTime() - 7 * 3600_000);
      const filtered = calc.filterWindow(
        [{ activity: EwdActivityType.WORK, startTime: start, endTime: end, durationMinutes: 120 }],
        8,
        now,
      );
      expect(filtered).toHaveLength(1);
      expect(filtered[0].durationMinutes).toBe(60);
    });

    it('blocks driver self-escalation to AFM or BFM_SOLO', async () => {
      const svc = new NhvrService(
        {} as never,
        new NhvrCalculatorService(),
        {} as never,
      );
      await expect(
        svc.updateScheme('u-1', { fatigueScheme: 'AFM' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        svc.updateScheme('u-1', { fatigueScheme: 'BFM_SOLO' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('blocks overlapping manual REST record and already-signed daily sheet edits', async () => {
      const prisma: Record<string, any> = {
        driver: {
          findUnique: jest.fn().mockResolvedValue({ id: 'drv-1', baseTimezone: 'Australia/Melbourne' }),
        },
        ewdDailySheet: {
          findUnique: jest.fn().mockResolvedValue({ status: DailySheetStatus.IN_PROGRESS }),
        },
        ewdWorkRestRecord: {
          findFirst: jest.fn().mockResolvedValue({ id: 'existing-overlap' }),
        },
      };
      const svc = new NhvrService(
        prisma as never,
        new NhvrCalculatorService(),
        {} as never,
      );
      const start = new Date(Date.now() - 2 * 3600_000).toISOString();
      const end = new Date(Date.now() - 1 * 3600_000).toISOString();
      await expect(
        svc.createManualRecord('u-1', {
          activity: EwdActivityType.REST,
          startTime: start,
          endTime: end,
          editReason: 'Forgot to tap rest',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('QA-CMP-05: AbrWatchdog auto-suspends carrier on cancelled ABN', () => {
    it('suspends company when ABR reports abnCancelled=true', async () => {
      const prisma: Record<string, any> = {
        isConnected: () => true,
        company: {
          findMany: jest.fn().mockResolvedValue([
            { id: 'co-cancelled', abn: '51824753556', legalName: 'Dodgy Freight' },
          ]),
          update: jest.fn().mockResolvedValue({}),
        },
      };
      const abr = {
        verifyAndRecordCompanyAbn: jest.fn().mockResolvedValue({
          abnCancelled: true,
          gstStatusChanged: null,
          pendingAbnCheck: false,
        }),
      };
      const watchdog = new AbrWatchdog(
        prisma as never,
        abr as never,
        { get: () => 'live-abr-guid' } as never,
        { recordPlatform: jest.fn() } as never,
      );
      const summary = await watchdog.runPass();
      expect(summary.cancelled).toBe(1);
      expect(prisma.company.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'co-cancelled' },
          data: expect.objectContaining({ status: CompanyStatus.SUSPENDED }),
        }),
      );
    });
  });
});
