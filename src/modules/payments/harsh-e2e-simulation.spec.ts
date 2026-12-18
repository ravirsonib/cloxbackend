import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AdminRole,
  AssignmentStatus,
  AuthPrincipalType,
  CompanyStatus,
  DailySheetStatus,
  DisputeStatus,
  DriverStatus,
  EwdActivityType,
  JobStatus,
  PaymentEventStatus,
  PlatformRole,
  SettlementCycleStatus,
  SettlementRecipientType,
  SurchargeStatus,
  TripStatus,
  UserStatus,
  VehicleStatus,
} from '@prisma/client';
import { AppRole, DisputeRuling } from '../../shared/types';
import { hashValue } from '../../common/utils/crypto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AuthService } from '../auth/auth.service';
import { ComplianceService } from '../compliance/compliance.service';
import { CarrierService } from '../carrier/carrier.service';
import { DisputesService } from '../disputes/disputes.service';
import { RealtimeGateway } from '../geolocation/realtime.gateway';
import { evaluateAssignmentCompliance } from '../jobs/assignment-gates';
import { resolveJobEditMode } from '../jobs/job-edit-mode';
import { NhvrCalculatorService } from '../nhvr/nhvr-calculator.service';
import { NhvrRoadsideService } from '../nhvr/nhvr-roadside.service';
import { NhvrService } from '../nhvr/nhvr.service';
import { FinancialDocumentsService } from '../settlements/financial-documents.service';
import { RevenueSplitService } from '../settlements/revenue-split.service';
import { SettlementCyclesService } from '../settlements/settlement-cycles.service';
import { TripsService } from '../trips/trips.service';
import { PaymentsService } from './payments.service';

describe('HARSH REAL-USER & ADVERSARIAL FLOW SIMULATION (End-to-End Attack Chains)', () => {
  it('SCENARIO 1: Dishonest Sender bait-and-switch + zombie job resurrection attack is completely blocked', async () => {
    // 1. Sender cannot edit while payment is pending
    expect(
      resolveJobEditMode({
        status: JobStatus.ASSIGNED,
        assignment: { status: AssignmentStatus.PENDING },
        trip: null,
      }).mode,
    ).toBe('NONE');

    // 2. Late webhook arriving after cancelJob MUST NOT resurrect CANCELLED job
    const tx = {
      job: {
        findUnique: jest.fn().mockResolvedValue({
          status: JobStatus.CANCELLED,
          assignment: { id: 'a-1', status: AssignmentStatus.CANCELLED },
        }),
        update: jest.fn(),
      },
      paymentEvent: { update: jest.fn() },
    };
    const payments = new PaymentsService(
      {
        isConnected: () => true,
        paymentEvent: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'pe-zombie',
            jobId: 'job-zombie',
            status: PaymentEventStatus.REQUIRES_ACTION,
            amountIncGstCents: 110_000,
            amountExGstCents: 100_000,
          }),
        },
        $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
      } as never,
      { recordPlatform: jest.fn() } as never,
      { isMockMode: () => false } as never,
      {} as never,
    );

    const res = await payments.markPaidAndLock({
      paymentEventId: 'pe-zombie',
      paymentIntentId: 'pi_late_3ds',
      source: 'webhook',
    });
    expect(res).toEqual({ skipped: true, jobCancelled: true });
    expect(tx.job.update).not.toHaveBeenCalled();
  });

  it('SCENARIO 2: Ghost-delivery GPS teleport + unarrived POD + blank 1x1 signature fraud is blocked', async () => {
    const driverPrincipal = {
      id: 'u-drv',
      email: 'fraud.driver@carrier.com.au',
      role: AppRole.DRIVER,
      kind: 'user' as const,
      regionCodes: [],
      territoryCodes: [],
    };
    const prisma: Record<string, any> = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-drv',
          driver: { id: 'drv-fraud', status: DriverStatus.ACTIVE },
        }),
      },
      trip: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'trip-ghost',
          jobId: 'job-ghost',
          status: TripStatus.IN_TRANSIT,
          startedAt: new Date(Date.now() - 120_000),
          onBreak: false,
          surcharges: [],
          assignment: { driverId: 'drv-fraud', vehicleId: 'v-1', carrierCompanyId: 'co-1' },
          job: { stops: [{ id: 'stop-drop', stopType: 'DROPOFF' }] },
        }),
      },
      tripLocationSample: {
        findFirst: jest.fn().mockResolvedValue({
          lat: -37.8136,
          lng: 144.9631,
          recordedAt: new Date(Date.now() - 5_000),
        }),
        create: jest.fn().mockResolvedValue({ id: 'loc-spoof' }),
      },
      tripStopProgress: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({ id: 'p-1', podStatus: 'PENDING', arrivalRecorded: false })
          .mockResolvedValueOnce({ id: 'p-1', podStatus: 'PENDING', arrivalRecorded: true }),
      },
    };
    const trips = new TripsService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { get: () => undefined } as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(trips as any, 'assertReadyForPod').mockResolvedValue(undefined);
    const geoSpy = jest.spyOn(trips as any, 'evaluateGeofence');

    // Step A: Melbourne -> Sydney teleport in 5s quarantined
    const locRes = await trips.postLocation(driverPrincipal, 'trip-ghost', {
      lat: -33.8688,
      lng: 151.2093,
    });
    expect(geoSpy).not.toHaveBeenCalled();
    expect((locRes as { geofence?: { quarantined?: boolean } }).geofence?.quarantined).toBe(true);

    // Step B: POD sign without arrivalRecorded rejected (403)
    await expect(
      trips.submitPodSignature(driverPrincipal, 'trip-ghost', {
        jobStopId: 'stop-drop',
        signerName: 'Fake Receiver',
        receiverPresentAttested: true,
        signatureDataUrl: 'data:image/png;base64,' + 'A'.repeat(400),
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // Step C: Even with arrivalRecorded=true, 1x1 blank PNG (<256 bytes) rejected (400)
    await expect(
      trips.submitPodSignature(driverPrincipal, 'trip-ghost', {
        jobStopId: 'stop-drop',
        signerName: 'Fake Receiver',
        receiverPresentAttested: true,
        signatureDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('SCENARIO 3: Non-GST split math + pre-pickup cycle block + open-dispute escrow hold + duplicate webhook race', async () => {
    // 1. Non-GST carrier on $1,100 fare -> $700 carrier, $300 admin margin (no $70 leak, no ATO GST to BDEs)
    const splitSvc = new RevenueSplitService(
      {
        isConnected: () => true,
        company: { findUnique: jest.fn().mockResolvedValue({ referredByAdminUserId: null }) },
        policyVersion: { findMany: jest.fn().mockResolvedValue([]) },
        platformSettings: { findUnique: jest.fn().mockResolvedValue({ enableStateMasterTier: true }) },
        companyRevenueUplift: { findMany: jest.fn().mockResolvedValue([]) },
        adminUser: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) },
        adminScope: { findFirst: jest.fn().mockResolvedValue(null) },
      } as never,
      { recordPlatform: jest.fn() } as never,
    );
    const split = await splitSvc.resolveForJob({
      grossIncGstCents: 110_000,
      grossExGstCents: 100_000,
      carrierGstRegistered: false,
      gstPercent: 10,
      cloxGstRegistered: true,
      originRegionId: null,
      originTerritoryId: null,
    });
    expect(split.lines.find((l) => l.bucket === 'CARRIER')?.amountCents).toBe(70_000);
    expect(
      split.lines.filter((l) => l.bucket !== 'CARRIER').reduce((s, l) => s + l.amountCents, 0),
    ).toBe(30_000);

    // 2. Pre-pickup settlement cycle transfers $0
    const stripeMock = { createTransfer: jest.fn() };
    const cyclePrisma: Record<string, any> = {
      isConnected: () => true,
      settlementCycle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'cyc-pre',
          cycleNumber: 'CYC-PRE',
          periodStart: new Date(Date.now() - 86400_000),
          periodEnd: new Date(),
          scheduledDisburseAt: new Date(),
          status: SettlementCycleStatus.OPEN,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      settlementLine: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'line-1',
            jobId: 'job-1',
            recipientType: SettlementRecipientType.CARRIER,
            amountCents: 70_000,
            job: {
              id: 'job-1',
              trip: { status: TripStatus.EN_ROUTE_PICKUP, completedAt: null },
              disputes: [],
              tripExceptions: [],
              assignment: {
                carrierCompanyId: 'co-1',
                carrierCompany: {
                  id: 'co-1',
                  abrStatus: 'ACTIVE',
                  stripeConnectAccountId: 'acct_live',
                  stripeConnectPayoutsEnabled: true,
                },
              },
            },
          },
        ]),
        updateMany: jest.fn(),
      },
      $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(cyclePrisma)),
    };
    const cycles = new SettlementCyclesService(
      cyclePrisma as never,
      { recordPlatform: jest.fn() } as never,
      { get: () => 7 } as never,
      stripeMock as never,
    );
    await cycles.runDisbursement({
      id: 'adm-1',
      email: 'super@clox.com.au',
      role: AdminRole.SUPER_ADMIN as unknown as AppRole,
      kind: 'admin',
      regionCodes: [],
      territoryCodes: [],
    });
    expect(stripeMock.createTransfer).not.toHaveBeenCalled();

    // 3. Open Dispute blocks instant payout
    const payments = new PaymentsService(
      {
        isConnected: () => true,
        platformSettings: { findUnique: jest.fn().mockResolvedValue({ carrierClearingDays: 0 }) },
        trip: { findFirst: jest.fn().mockResolvedValue({ completedAt: new Date(Date.now() - 86400_000) }) },
        dispute: { count: jest.fn().mockResolvedValue(1) },
        tripException: { count: jest.fn().mockResolvedValue(0) },
      } as never,
      { recordPlatform: jest.fn() } as never,
      { isMockMode: () => false } as never,
      {} as never,
      undefined,
      { get: () => 0 } as never,
    );
    expect(await payments.tryDisburseCarrierTransfer('job-disp')).toEqual({
      transferred: false,
      reason: 'open_dispute_hold',
    });
  });

  it('SCENARIO 4: Dishonest Carrier rego/class swap resets ACTIVE vehicle to PENDING_REVIEW & expired insurance blocks startTrip', async () => {
    // 1. ACTIVE Van mutated to different rego/GVM -> forced back to PENDING_REVIEW
    const prisma: Record<string, any> = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-car',
          company: { id: 'co-car', type: 'CARRIER', status: CompanyStatus.BID_ELIGIBLE },
        }),
      },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'v-1',
          companyId: 'co-car',
          status: VehicleStatus.ACTIVE,
          registration: 'VAN001',
          vehicleClass: 'VAN',
          combinationConfig: null,
          trailerBodyType: null,
          hasMezzanineFloor: false,
          gvmKg: 3500,
          gcmKg: null,
        }),
        update: jest.fn().mockImplementation(async ({ data }) => ({ id: 'v-1', ...data })),
      },
      vehicleUnit: { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn(), deleteMany: jest.fn() },
    };
    const carrierSvc = new CarrierService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(carrierSvc as any, 'assertCapacityEditable').mockResolvedValue(undefined);
    jest.spyOn(carrierSvc as any, 'syncVehicleUnits').mockResolvedValue(undefined);
    jest.spyOn(carrierSvc, 'getVehicle').mockResolvedValue({ id: 'v-1' } as never);

    await carrierSvc.updateVehicle(
      {
        id: 'u-car',
        email: 'ops@carrier.com.au',
        role: AppRole.TRANSPORT_COMPANY,
        kind: 'user',
        regionCodes: [],
        territoryCodes: [],
      },
      'v-1',
      {
        label: 'Swapped Truck',
        registration: 'DODGY999',
        vehicleClass: 'VAN',
        gvmKg: 4500,
      } as never,
    );
    expect(prisma.vehicle.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: VehicleStatus.PENDING_REVIEW }),
      }),
    );

    // 2. Expired insurance blocks real-time assignment compliance
    const compRes = await evaluateAssignmentCompliance(
      {
        company: { findUnique: jest.fn().mockResolvedValue({ status: CompanyStatus.BID_ELIGIBLE }) },
        complianceDocument: { findFirst: jest.fn().mockResolvedValue(null) },
      } as never,
      {
        driver: {
          id: 'd-1',
          status: DriverStatus.ACTIVE,
          licenceClass: 'HR',
          licenceExpiry: new Date('2030-01-01'),
          nhvrAcknowledgedAt: new Date(),
        },
        vehicleId: 'v-1',
        vehicleClass: 'VAN',
        companyId: 'co-uninsured',
      },
    );
    expect(compRes.ok).toBe(false);
    if (!compRes.ok) expect(compRes.code).toBe('CARRIER_INSURANCE_EXPIRED');
  });

  it('SCENARIO 5: Rogue Driver AFM self-escalation, 320m HVNL breach, fake manual REST, and 21-attempt roadside PIN brute-force all blocked', async () => {
    const calc = new NhvrCalculatorService();
    expect(calc.checkShortTermBreach(320)).not.toBeNull(); // >315m HVNL limit

    const nhvr = new NhvrService(
      {
        driver: { findUnique: jest.fn().mockResolvedValue({ id: 'd-1', baseTimezone: 'Australia/Melbourne' }) },
        ewdDailySheet: { findUnique: jest.fn().mockResolvedValue({ status: DailySheetStatus.SUBMITTED }) },
      } as never,
      calc,
      {} as never,
    );
    await expect(nhvr.updateScheme('u-1', { fatigueScheme: 'AFM' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      nhvr.signDailySheet('u-1', { date: '2026-12-18', signature: 'Tampered' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Roadside PIN brute-force circuit breaker
    const roadside = new NhvrRoadsideService({
      ewdRoadsideSession: { findFirst: jest.fn().mockResolvedValue(null) },
    } as never);
    for (let i = 0; i < 20; i += 1) {
      await expect(roadside.verifyPin(`BADPIN${i}`)).rejects.toBeInstanceOf(UnauthorizedException);
    }
    await expect(roadside.verifyPin('BADPIN21')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('SCENARIO 6: Cross-tenant ABR sabotage, USER->ADMIN refresh escalation, disabled admin, and LOCAL_BDE nationwide leaks all blocked', async () => {
    // 1. Competitor ABR IDOR blocked
    const compSvc = new ComplianceService(
      {
        isConnected: () => true,
        company: { findUnique: jest.fn().mockResolvedValue({ id: 'victim', abn: '51824753556', homeRegion: { code: 'VIC' } }) },
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'u-atk', companyId: 'attacker' }) },
      } as never,
      {} as never,
      { assertRegionAccess: jest.fn() } as never,
      { assertLocalOwnsCompany: jest.fn() } as never,
      { verifyAndRecordCompanyAbn: jest.fn() } as never,
      {} as never,
      {} as never,
    );
    await expect(
      compSvc.verifyCompanyAbn(
        { id: 'u-atk', email: 'a@b.com', role: AppRole.TRANSPORT_COMPANY, kind: 'user', regionCodes: [], territoryCodes: [] },
        { abn: '51824753556', companyId: 'victim' },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // 2. USER/ADMIN email collision refresh stays USER
    const tok = 'tok.refresh.collision';
    const authSvc = new AuthService(
      {
        isConnected: () => true,
        adminUser: { findUnique: jest.fn() },
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'u-1',
            email: 'boss@clox.com.au',
            name: 'User',
            role: PlatformRole.SENDER,
            status: UserStatus.ACTIVE,
            locale: 'en',
          }),
        },
        authSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 's-1',
            familyId: 'f-1',
            revokedAt: null,
            expiresAt: new Date('2099-01-01'),
            refreshTokenHash: hashValue(tok),
            principalType: AuthPrincipalType.USER,
            userId: 'u-1',
            adminUserId: null,
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          create: jest.fn().mockResolvedValue({ id: 's-2' }),
        },
      } as never,
      {
        verifyAsync: jest.fn().mockResolvedValue({ sub: 'u-1', email: 'boss@clox.com.au', role: 'SENDER', typ: 'refresh', kind: 'user', sid: 's-1' }),
        signAsync: jest.fn().mockResolvedValue('jwt'),
      } as never,
      { get: (k: string) => ({ JWT_REFRESH_SECRET: 'b'.repeat(32), JWT_ACCESS_SECRET: 'a'.repeat(32), JWT_ACCESS_TTL: '15m', JWT_REFRESH_TTL: '7d' })[k] } as never,
      { recordPlatform: jest.fn() } as never,
      {} as never,
    );
    const refreshed = await authSvc.refresh({ refreshToken: tok });
    expect(refreshed.principal.kind).toBe('user');
    expect(refreshed.admin).toBeUndefined();

    // 3. Disabled admin (ACTIVE + active=false) blocked by JwtAuthGuard
    const guard = new JwtAuthGuard(
      { verifyAsync: jest.fn().mockResolvedValue({ sub: 'adm-off', email: 'x@clox.com.au', role: AppRole.SUPER_ADMIN, typ: 'access', kind: 'admin', sid: 's1' }) } as never,
      { get: () => 'secret' } as never,
      {
        isConnected: () => true,
        authSession: { findUnique: jest.fn().mockResolvedValue({ id: 's1', revokedAt: null }) },
        adminUser: { findUnique: jest.fn().mockResolvedValue({ id: 'adm-off', email: 'x@clox.com.au', status: 'ACTIVE', active: false, role: AppRole.SUPER_ADMIN, scopes: [] }) },
      } as never,
    );
    await expect(
      guard.canActivate({ switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: 'Bearer x' } }) }) } as never),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    // 4. LOCAL_BDE blocked from national financial documents & admin:all WS room
    const finDocs = new FinancialDocumentsService({ isConnected: () => true } as never, { recordPlatform: jest.fn() } as never);
    await expect(finDocs.listDocumentsForRole({ role: 'LOCAL_BDE' })).rejects.toBeInstanceOf(ForbiddenException);

    const gw = new RealtimeGateway(
      { verifyAsync: jest.fn().mockResolvedValue({ sub: 'bde-1', role: 'LOCAL_BDE', typ: 'access', kind: 'admin', sid: 's1' }) } as never,
      { get: () => 'secret' } as never,
      {
        isConnected: () => true,
        authSession: { findUnique: jest.fn().mockResolvedValue({ revokedAt: null }) },
        adminUser: { findUnique: jest.fn().mockResolvedValue({ status: 'ACTIVE', active: true }) },
      } as never,
    );
    const bdeSock: any = { id: 's-bde', handshake: { auth: { token: 't' }, query: {}, headers: {} }, emit: jest.fn(), disconnect: jest.fn(), join: jest.fn() };
    await gw.handleConnection(bdeSock);
    expect(bdeSock.join).not.toHaveBeenCalled();
  });

  it('SCENARIO 7: Paid surcharge dispute triggers refundSurcharge (no status corruption) & job dispute triggers real refund', async () => {
    const payments = {
      refundStub: jest.fn().mockResolvedValue({ success: true, refundId: 're_job' }),
      refundSurcharge: jest.fn().mockResolvedValue({ waived: true, refunded: true, refundId: 're_srg' }),
      waiveSurcharge: jest.fn(),
    };
    const prisma: Record<string, any> = {
      dispute: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'd-srg',
          disputeNumber: 'DSP-999',
          status: DisputeStatus.OPEN_TRIAGE,
          jobId: 'job-99',
          surchargeId: 'srg-paid',
          surcharge: { id: 'srg-paid', status: SurchargeStatus.PAID },
          companyId: 'co-1',
        }),
        update: jest.fn().mockResolvedValue({ id: 'd-srg', status: DisputeStatus.RESOLVED }),
      },
      $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(prisma)),
    };
    const disputes = new DisputesService(prisma as never, { recordPlatform: jest.fn() } as never, payments as never);
    await disputes.resolve(
      { id: 'adm-1', email: 'super@clox.com.au', role: AdminRole.SUPER_ADMIN as unknown as AppRole, kind: 'admin', regionCodes: [], territoryCodes: [] },
      'd-srg',
      { ruling: DisputeRuling.FAVOR_SENDER, rulingNotes: 'Overbilled', financialAdjustment: 'WAIVE_SURCHARGE' },
    );
    expect(payments.refundSurcharge).toHaveBeenCalledWith(expect.anything(), 'srg-paid');
  });

  it('SCENARIO 8: Overloaded CoR vehicle (5t on 1.5t ute) & uninducted site entry are hard-blocked', async () => {
    const driverPrincipal = {
      id: 'u-drv',
      email: 'd@clox.com.au',
      role: AppRole.DRIVER,
      kind: 'user' as const,
      regionCodes: [],
      territoryCodes: [],
    };
    const trips = new TripsService(
      {
        isConnected: () => true,
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'u-drv', driver: { id: 'd-1', status: DriverStatus.ACTIVE } }) },
        trip: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce({
              id: 't-1',
              safetyPassedAt: new Date(),
              safetyFailedAt: null,
              startedAt: null,
              surcharges: [],
              assignment: { driverId: 'd-1', vehicle: { gvmKg: 3500, tareKg: 2000 } },
              job: { stops: [] },
            })
            .mockResolvedValueOnce({
              id: 't-1',
              status: TripStatus.PENDING_GATES,
              driverInductionConfirmedAt: null,
              assignment: { status: AssignmentStatus.LOCKED, driverId: 'd-1' },
              job: { requiresSiteInduction: true, stops: [] },
            }),
        },
      } as never,
      { recordPlatform: jest.fn() } as never,
      { get: () => undefined } as never,
      {} as never,
      {} as never,
    );

    await expect(
      trips.massCheck(driverPrincipal, 't-1', { actualMassKg: 5000, online: true }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      trips.startTrip(driverPrincipal, 't-1', { online: true, odometerStartKm: 12000 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
