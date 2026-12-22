import 'reflect-metadata';
import {
  DriverStatus,
  JobStatus,
  PaymentEventStatus,
  PaymentEventType,
  TripExceptionKind,
  TripExceptionPhase,
  TripExceptionStatus,
  VehicleStatus,
} from '@prisma/client';
import { isGstRegisteredOnDate, isValidAbnChecksum } from '../../shared/abn.util';
import { extractDriverFirstName, MASKED_CARRIER_LABEL } from '../../shared/masking.util';
import {
  buildEstimateBreakdown,
  resolveClassRates,
} from '../jobs/class-pricing.util';
import { DEFAULT_VEHICLE_CLASSES } from '../jobs/job-pricing.util';
import { calculateRateFloor } from '../rate-floor/rate-floor.calc';
import {
  DEFAULT_RATE_FLOOR_LINES,
  DEFAULT_RATE_FLOOR_VERSION_PARAMS,
} from '../rate-floor/rate-floor.defaults';
import { resolveProposalMinBaseCents } from '../matching/proposal-min-base.util';
import { MatchingService } from '../matching/matching.service';
import { JobsService } from '../jobs/jobs.service';
import { FleetProfitService } from '../carrier/fleet-profit.service';
import { ExceptionsService } from '../exceptions/exceptions.service';
import { PaymentsService } from '../payments/payments.service';
import { effectivePlatformGstPercent, splitIncGst } from '../trips/geofence.util';
import { RevenueSplitService } from './revenue-split.service';
import {
  allocateAdminPoolOnExGstMargin,
  calculatePrincipalSettlement,
} from './principal-gst.util';
import {
  applySenderPlatformFee,
  carrierShareOfSettlementGrossCents,
  DEFAULT_CLOX_POOL,
  effectiveRescueCarrierPercent,
  minCarrierNetClearingProposalBase,
  proposalBaseFromTargetCarrierNet,
} from './revenue-split.types';
import {
  AtoReportingService,
  getAuFinancialYearRange,
} from './ato-reporting.service';

describe('Real-World Australian Freight Scenarios — End-to-End Simulation', () => {
  it('Scenario 1: Melbourne VIC Shipper → GST-Registered Carrier Pty Ltd (freight + tail-lift surcharge, masking, ex-GST admin pool)', () => {
    // 1. Carrier ABN validated offline via ATO mod-89 checksum
    expect(isValidAbnChecksum('51 824 753 556')).toBe(true);

    // 2. GST checked on job completion date (not just today)
    const carrierGstOnJobDate = isGstRegisteredOnDate({
      gstEffectiveFrom: '2019-01-01',
      gstEffectiveTo: null,
      onDate: '2026-12-18',
    });
    expect(carrierGstOnJobDate).toBe(true);

    // 3. $1,000 freight + $200 tail-lift surcharge ex-GST, 70/30 split on ex-GST
    const calc = calculatePrincipalSettlement({
      freightExGstCents: 100_000,
      surchargesExGstCents: 20_000,
      carrierPercent: 70,
      gstPercent: 10,
      cloxGstRegistered: true,
      carrierGstRegistered: carrierGstOnJobDate,
      includeSurchargesInSplit: true,
    });

    expect(calc.senderInvoice).toEqual({
      exGstCents: 120_000,
      gstCents: 12_000,
      incGstCents: 132_000, // $1,320.00 inc-GST
    });
    expect(calc.carrierDocumentType).toBe('RCTI');
    expect(calc.carrierPayout).toEqual({
      exGstCents: 84_000,
      gstCents: 8_400,
      incGstCents: 92_400, // $924.00 inc-GST
    });
    // ATO GST payable = $120 - $84 = $36; Clox keeps exact $360 ex-GST margin
    expect(calc.ledger.netGstPayableToAtoCents).toBe(3_600);
    expect(calc.ledger.cloxCashAfterCarrierAndAtoCents).toBe(36_000);

    // 4. Admin pool splits strictly on $360 ex-GST margin (never touches ATO GST)
    const adminSplit = allocateAdminPoolOnExGstMargin(
      calc.ledger.cloxRevenueMarginExGstCents,
      { cloxSuperPercent: 50, cloxStatePercent: 30, cloxLocalPercent: 20 },
    );
    expect(adminSplit).toEqual({
      superExGstCents: 18_000,
      stateExGstCents: 10_800,
      localExGstCents: 7_200,
    });

    // 5. Sender-facing masking: driver first name only, never surname or email
    expect(MASKED_CARRIER_LABEL).toBe('Clox verified carrier');
    expect(extractDriverFirstName('Liam O’Connor')).toBe('Liam');
    expect(extractDriverFirstName('liam@carrier.com.au')).toBe('Assigned driver');
  });

  it('Scenario 2: Regional Owner-Driver (Sole Trader < $75k, NOT GST-registered) gets Payment Statement ($700, $0 GST) & Clox nets same $300', () => {
    const carrierGstOnJobDate = isGstRegisteredOnDate({
      gstEffectiveFrom: null,
      gstEffectiveTo: null,
      onDate: '2026-12-18',
    });
    expect(carrierGstOnJobDate).toBe(false);

    const calc = calculatePrincipalSettlement({
      freightExGstCents: 100_000,
      carrierPercent: 70,
      gstPercent: 10,
      cloxGstRegistered: true,
      carrierGstRegistered: false,
    });

    expect(calc.carrierDocumentType).toBe('PAYMENT_STATEMENT');
    expect(calc.carrierPayout).toEqual({
      exGstCents: 70_000,
      gstCents: 0,
      incGstCents: 70_000,
    });
    // Clox remits full $100 GST to ATO and still keeps exact $300 ex-GST margin
    expect(calc.ledger.netGstPayableToAtoCents).toBe(10_000);
    expect(calc.ledger.cloxCashAfterCarrierAndAtoCents).toBe(30_000);
  });

  it('Scenario 3: Carrier registered for GST on job date, then deregistered later — historical job still treated as GST-registered', () => {
    // Carrier was GST-registered from 2020-07-01 to 2026-11-30
    expect(
      isGstRegisteredOnDate({
        gstEffectiveFrom: '2020-07-01',
        gstEffectiveTo: '2026-11-30',
        onDate: '2026-11-15', // Job completed BEFORE deregistration
      }),
    ).toBe(true);

    expect(
      isGstRegisteredOnDate({
        gstEffectiveFrom: '2020-07-01',
        gstEffectiveTo: '2026-11-30',
        onDate: '2026-12-05', // Job completed AFTER deregistration
      }),
    ).toBe(false);
  });

  it('Scenario 4: Invalid/typo ABN is blocked offline even without ABR_GUID', () => {
    expect(isValidAbnChecksum('12 345 678 901')).toBe(false);
    expect(isValidAbnChecksum('51 824 753 557')).toBe(false);
    expect(isValidAbnChecksum('48 626 269 387')).toBe(true); // Clox real ABN
  });

  it('Scenario 5: Full FY BAS + TPAR reconciliation across mixed GST/non-GST carriers + post-invoice credit reversal', async () => {
    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      platformSettings: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'default',
          cloxLegalName: 'Achieve Global Enterprises Pty Ltd, trading as Clox',
          cloxAbn: '48 626 269 387',
          gstPercent: 10,
          serrExportEnabled: false,
        }),
      },
      financialDocument: {
        findMany: jest
          .fn()
          // Call 1: BAS documents (2 jobs + 1 partial credit adjustment on job-1)
          .mockResolvedValueOnce([
            {
              docType: 'SENDER_TAX_INVOICE',
              amountExGstCents: 120_000,
              gstCents: 12_000,
              amountIncGstCents: 132_000,
            },
            {
              docType: 'CARRIER_RCTI',
              amountExGstCents: 84_000,
              gstCents: 8_400,
              amountIncGstCents: 92_400,
            },
            {
              docType: 'SENDER_TAX_INVOICE',
              amountExGstCents: 100_000,
              gstCents: 10_000,
              amountIncGstCents: 110_000,
            },
            {
              docType: 'CARRIER_PAYMENT_STATEMENT',
              amountExGstCents: 70_000,
              gstCents: 0,
              amountIncGstCents: 70_000,
            },
            {
              docType: 'SENDER_ADJUSTMENT_NOTE',
              amountExGstCents: -20_000,
              gstCents: -2_000,
              amountIncGstCents: -22_000,
            },
            {
              docType: 'CARRIER_RCAN',
              amountExGstCents: -14_000,
              gstCents: -1_400,
              amountIncGstCents: -15_400,
            },
          ])
          // Call 2: TPAR carrier doc lookup
          .mockResolvedValueOnce([
            {
              jobId: 'job-1',
              docNumber: 'CLX-RCTI-000001',
              docType: 'CARRIER_RCTI',
              amountIncGstCents: 92_400,
              gstCents: 8_400,
            },
            {
              jobId: 'job-2',
              docNumber: 'CLX-PAY-000001',
              docType: 'CARRIER_PAYMENT_STATEMENT',
              amountIncGstCents: 70_000,
              gstCents: 0,
            },
          ]),
      },
      paymentEvent: {
        findMany: jest.fn().mockResolvedValue([
          {
            jobId: 'job-1',
            type: PaymentEventType.TRANSFER,
            status: PaymentEventStatus.SUCCEEDED,
            amountIncGstCents: 92_400,
            createdAt: new Date('2026-10-10T00:00:00.000Z'),
            job: {
              id: 'job-1',
              assignment: {
                carrierCompany: {
                  id: 'c-gst',
                  abn: '51824753556',
                  legalName: 'Vic Express Pty Ltd',
                  tradingName: 'Vic Express',
                  email: 'accounts@vicexpress.com.au',
                  phone: '0411222333',
                  gstRegistered: true,
                  abrStatus: 'VERIFIED',
                  invoiceAddressLine1: '5 Freight Way',
                  invoiceSuburb: 'Dandenong',
                  invoiceState: 'VIC',
                  invoicePostcode: '3175',
                },
              },
            },
          },
          {
            jobId: 'job-1',
            type: PaymentEventType.TRANSFER_REVERSAL,
            status: PaymentEventStatus.SUCCEEDED,
            amountIncGstCents: 15_400, // credit adjustment reversal
            createdAt: new Date('2026-10-18T00:00:00.000Z'),
            job: {
              id: 'job-1',
              assignment: {
                carrierCompany: {
                  id: 'c-gst',
                  abn: '51824753556',
                  legalName: 'Vic Express Pty Ltd',
                  tradingName: 'Vic Express',
                  email: 'accounts@vicexpress.com.au',
                  phone: '0411222333',
                  gstRegistered: true,
                  abrStatus: 'VERIFIED',
                  invoiceAddressLine1: '5 Freight Way',
                  invoiceSuburb: 'Dandenong',
                  invoiceState: 'VIC',
                  invoicePostcode: '3175',
                },
              },
            },
          },
          {
            jobId: 'job-2',
            type: PaymentEventType.TRANSFER,
            status: PaymentEventStatus.SUCCEEDED,
            amountIncGstCents: 70_000,
            createdAt: new Date('2026-11-05T00:00:00.000Z'),
            job: {
              id: 'job-2',
              assignment: {
                carrierCompany: {
                  id: 'c-sole',
                  abn: '48626269387',
                  legalName: 'Gurpreet Singh Transport',
                  tradingName: null,
                  email: 'gurpreet@example.com.au',
                  phone: '0499888777',
                  gstRegistered: false,
                  abrStatus: 'VERIFIED',
                  invoiceAddressLine1: '12 Highway Rd',
                  invoiceSuburb: 'Ballarat',
                  invoiceState: 'VIC',
                  invoicePostcode: '3350',
                },
              },
            },
          },
        ]),
      },
    };

    const reporting = new AtoReportingService(prisma as never, {
      recordPlatform: jest.fn(),
    } as never);
    const fy = getAuFinancialYearRange(2026);

    // 1. BAS check: Sales ex-GST = 1200 + 1000 - 200 = $2,000; GST collected = $200
    //    Carrier RCTI GST credits = $84 - $14 = $70; Net GST payable to ATO = $130
    const bas = await reporting.getBasReport(fy);
    expect(bas.totalSalesExGstCents).toBe(200_000);
    expect(bas.gstCollectedCents).toBe(20_000);
    expect(bas.gstCreditsOnRctiCents).toBe(7_000);
    expect(bas.netGstPayableToAtoCents).toBe(13_000);

    // 2. TPAR check: Vic Express ($924 - $154 = $770, GST $70) + Gurpreet ($700, GST $0) = $1,470
    const tpar = await reporting.generatePayeeReport({
      reportType: 'TPAR',
      ...fy,
    });
    expect(tpar.reconciliation.reconciled).toBe(true);
    expect(tpar.reconciliation.varianceCents).toBe(0);
    expect(tpar.reconciliation.tparTotalGrossIncGstCents).toBe(147_000);
    expect(tpar.reconciliation.totalGstCents).toBe(7_000);
    expect(tpar.warnings).toHaveLength(0);
  });

  it('Scenario 6 (AUS Real-World): Melbourne → Albury (325 km) 4T Rigid load bid by repositioning 12T Rigid at 85/15 — no price explosion', () => {
    const legacy = {
      perKmRateCents: 250,
      hourlyRateCents: 8000,
      perKmMinBaseCents: 5000,
      hourlyMinBaseCents: 20000,
      hourlyMinFloorHours: 4,
      gstPercent: 10,
    };
    const jobClassRow = DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'RIGID_3_4T')!;
    const jobRates = resolveClassRates('RIGID_3_4T', jobClassRow, legacy);
    const jobFloorLine = DEFAULT_RATE_FLOOR_LINES.find((l) => l.vehicleClassCode === 'RIGID_3_4T')!;

    // 1. Hard cost-recovery floor for 325 km RIGID_3_4T ($1.33/km ex-GST)
    const hardFloor = calculateRateFloor({
      pricingModel: 'PER_KM',
      distanceKm: 325,
      line: jobFloorLine,
      version: DEFAULT_RATE_FLOOR_VERSION_PARAMS,
      gstPercent: 10,
    });
    expect(hardFloor.floorExGstCents).toBe(43_225); // $432.25 ex GST
    expect(hardFloor.floorIncGstCents).toBe(47_548); // $475.48 inc GST

    // 2. Sender estimate on recalibrated RIGID_3_4T ($3.85/km ex GST)
    const estimate = buildEstimateBreakdown({
      pricingModel: 'PER_KM',
      rates: jobRates,
      distanceKm: 325,
      billableHours: null,
      hourlyMinFloorHours: 4,
      globalHardFloorCents: 5000,
      gstPercent: 10,
      rateFloorIncGstCents: hardFloor.floorIncGstCents,
    });
    expect(estimate.finalIncGstCents).toBe(137_638); // $1,376.38 inc GST

    // 3. Carrier with larger 12T Rigid (repositioning on Hume Hwy) sees floor anchored to RIGID_3_4T hard floor (NOT 12T market midpoint!)
    const bigTruckClassRow = DEFAULT_VEHICLE_CLASSES.find((c) => c.code === 'RIGID_12_14')!;
    const bigTruckQuoteInc = Math.round(325 * bigTruckClassRow.perKmRateCents! * 1.1);
    const enforcedMinGross = resolveProposalMinBaseCents({
      globalFloorCents: 5_500,
      classQuoteIncGstCents: bigTruckQuoteInc, // ignored when published hard floor exists
      hardFloorIncGstCents: hardFloor.floorIncGstCents,
      estimateIncGstCents: estimate.finalIncGstCents,
      rescueDiscountPercent: null,
    });
    expect(enforcedMinGross).toBe(47_548);

    const minCarrierNet = minCarrierNetClearingProposalBase({
      minBaseIncGstCents: enforcedMinGross,
      carrierPercent: 85,
      feePercent: 0,
      feeMode: 'EXCLUSIVE',
    });
    expect(minCarrierNet).toBe(40_416); // $404.16 inc GST — well below sender's $1,376.38 estimate!

    // 4. Carrier bids $1,150.00 inc GST take-home competitively
    const priced = proposalBaseFromTargetCarrierNet({
      targetNetIncGstCents: 115_000,
      carrierPercent: 85,
      feePercent: 0,
      feeMode: 'EXCLUSIVE',
    });
    expect(priced.baseIncGstCents).toBe(135_294); // $1,352.94 inc GST — right below sender's $1,376.38 estimate!
    expect(priced.netIncGstCents).toBe(115_000);

    // 5. Principal GST settlement matches carrier's exact $1,150.00 RCTI payout
    const settlement = calculatePrincipalSettlement({
      freightExGstCents: Math.round(priced.baseIncGstCents / 1.1),
      carrierPercent: 85,
      gstPercent: 10,
      cloxGstRegistered: true,
      carrierGstRegistered: true,
    });
    expect(settlement.carrierDocumentType).toBe('RCTI');
    // ATO document-level GST rounding never under-pays carrier's $1,150.00 typed bid (±1¢)
    expect(settlement.carrierPayout.incGstCents).toBeGreaterThanOrEqual(115_000);
    expect(settlement.carrierPayout.incGstCents).toBeLessThanOrEqual(115_001);
    expect(settlement.ledger.cloxCashAfterCarrierAndAtoCents).toBe(
      settlement.ledger.cloxRevenueMarginExGstCents,
    );
  });

  it('Scenario 7 (AUS Real-World): Melbourne → Sydney Linehaul (880 km) monotonic Semi vs Rigid vs B-Double rates + diesel fuel index', () => {
    const rateFor = (code: string) =>
      DEFAULT_VEHICLE_CLASSES.find((c) => c.code === code)!.perKmRateCents!;
    const est880Inc = (code: string) => Math.round(880 * rateFor(code) * 1.1);

    // Strictly monotonic: 12T Rigid ($4,259) < Semi ($4,356) < B-Double ($5,808)
    expect(est880Inc('RIGID_12_14')).toBe(425_920);
    expect(est880Inc('SEMI')).toBe(435_600);
    expect(est880Inc('BDOUBLE')).toBe(580_800);
    expect(est880Inc('RIGID_12_14')).toBeLessThan(est880Inc('SEMI'));
    expect(est880Inc('SEMI')).toBeLessThan(est880Inc('BDOUBLE'));

    // Semi hard floor at reference diesel (211.4 c/L) vs diesel spike (240 c/L)
    const semiFloorLine = DEFAULT_RATE_FLOOR_LINES.find((l) => l.vehicleClassCode === 'SEMI')!;
    const floorRef = calculateRateFloor({
      pricingModel: 'PER_KM',
      distanceKm: 880,
      line: semiFloorLine,
      version: DEFAULT_RATE_FLOOR_VERSION_PARAMS,
      gstPercent: 10,
    });
    const floorSpike = calculateRateFloor({
      pricingModel: 'PER_KM',
      distanceKm: 880,
      line: semiFloorLine,
      version: DEFAULT_RATE_FLOOR_VERSION_PARAMS,
      gstPercent: 10,
      fuel: {
        dieselCpl: 240,
        referenceDieselCpl: 211.4,
        litresPerKm: semiFloorLine.litresPerKm,
      },
    });
    expect(floorRef.floorIncGstCents).toBe(246_840); // $2,468.40 inc GST
    expect(floorSpike.floorIncGstCents).toBeGreaterThan(floorRef.floorIncGstCents);

    // Carrier bids $3,400 net at 85/15 -> Sender pays $4,000.00 (realistic Melb–Syd semi rate!)
    const bid = proposalBaseFromTargetCarrierNet({
      targetNetIncGstCents: 340_000,
      carrierPercent: 85,
      feePercent: 0,
      feeMode: 'EXCLUSIVE',
    });
    expect(bid.baseIncGstCents).toBe(400_000);
    expect(bid.netIncGstCents).toBe(340_000);
  });

  it('Scenario 8 (AUS Real-World): Non-GST Sole Trader Owner-Driver on 4h Saturday Metro Ute Job (85/15) gets exact $350.00 Payment Statement', () => {
    const uteFloorLine = DEFAULT_RATE_FLOOR_LINES.find((l) => l.vehicleClassCode === 'UTE')!;
    // Saturday 150% labour-only uplift: $56 + $34.40 * 0.5 = $73.20/hr -> 4h = $292.80 ex GST = $322.08 inc GST
    const satFloor = calculateRateFloor({
      pricingModel: 'HOURLY',
      billableHours: 4,
      line: uteFloorLine,
      version: DEFAULT_RATE_FLOOR_VERSION_PARAMS,
      gstPercent: 10,
      labour: { periodCode: 'SATURDAY', multiplier: 1.5, labourRateHrCents: 3440 },
    });
    expect(satFloor.floorExGstCents).toBe(29_280);
    expect(satFloor.floorIncGstCents).toBe(32_208);

    // Unregistered sole trader types $350.00 take-home (no GST)
    const priced = proposalBaseFromTargetCarrierNet({
      targetNetIncGstCents: 35_000,
      carrierPercent: 85,
      feePercent: 0,
      feeMode: 'EXCLUSIVE',
      carrierGstRegistered: false,
      gstPercent: 10,
    });
    expect(priced.baseIncGstCents).toBeGreaterThanOrEqual(satFloor.floorIncGstCents);
    expect(priced.netIncGstCents).toBe(35_000);

    // Principal settlement pays exact $350.00 (no -9.1% shortfall!) and remits full GST to ATO
    const settlement = calculatePrincipalSettlement({
      freightExGstCents: Math.round(priced.baseIncGstCents / 1.1),
      carrierPercent: 85,
      gstPercent: 10,
      cloxGstRegistered: true,
      carrierGstRegistered: false,
    });
    expect(settlement.carrierDocumentType).toBe('PAYMENT_STATEMENT');
    expect(settlement.carrierPayout.gstCents).toBe(0);
    expect(settlement.carrierPayout.incGstCents).toBe(35_000);
    expect(settlement.ledger.cloxCashAfterCarrierAndAtoCents).toBe(
      settlement.ledger.cloxRevenueMarginExGstCents,
    );
  });

  it('Scenario 9 (AUS Real-World): Pre-Trip Sick-Call → Fixed-Fare Rescue (+10% from CLOX at 85/15 → 95%) & Self-Rescue Farming Blocked', async () => {
    // 1. Held fare $2,500 inc GST; normal split 85/15; rescue bonus +10%, rescueMinPlatform 5% -> 95% carrier / 5% CLOX
    const rescueSplit = effectiveRescueCarrierPercent({
      baseCarrierPercent: 85,
      rescueBonusPercent: 10,
      rescueMinPlatformPercent: 5,
    });
    expect(rescueSplit).toEqual({ effectiveCarrierPercent: 95, appliedRescueBonusPercent: 10 });

    const fixedRescuePayout = carrierShareOfSettlementGrossCents(250_000, 95, {
      carrierGstRegistered: true,
      gstPercent: 10,
    });
    expect(fixedRescuePayout).toBe(237_500); // $2,375.00 inc GST to Rescue Carrier 2; Sender pays $0 extra!

    // 2. Principal settlement on reused $2,500 fare with lockedCarrierPercent=95
    const settlement = calculatePrincipalSettlement({
      freightExGstCents: Math.round(250_000 / 1.1), // $2,272.73 ex GST
      carrierPercent: 95,
      gstPercent: 10,
      cloxGstRegistered: true,
      carrierGstRegistered: true,
    });
    expect(settlement.carrierPayout.incGstCents).toBe(237_500);
    expect(settlement.ledger.cloxRevenueMarginExGstCents).toBe(11_364); // 5% ex GST = $113.64 (covers Stripe fees!)
    const adminPool = allocateAdminPoolOnExGstMargin(
      settlement.ledger.cloxRevenueMarginExGstCents,
      DEFAULT_CLOX_POOL,
    );
    expect(adminPool.superExGstCents + adminPool.stateExGstCents + adminPool.localExGstCents).toBe(
      11_364,
    );

    // 3. Carrier 1 (who abandoned the job) cannot self-rescue to steal the +10% bonus
    const abandonedJob = {
      id: 'job-aus-rescue',
      status: JobStatus.BIDDING,
      pricingModel: 'PER_KM' as const,
      pricingVehicleClass: 'SEMI',
      minVehicleClass: 'SEMI',
      requiresDg: false,
      requiresReefer: false,
      requiresOversize: false,
      chargeableWeightKg: 18_000,
      routeDistanceKm: 500,
      routeDurationMinutes: 360,
      routeFatigueBreakMinutes: 15,
      billableHours: null,
      estimateIncGstCents: 250_000,
      marketplacePriority: true,
      rescueCarrierBonusPercent: 10,
      rescuedFromExceptionId: 'ex-sick-1',
      pickupAt: new Date(),
      publishedAt: new Date(),
      originRegion: { code: 'VIC' },
      stops: [{ stopType: 'PICKUP', suburb: 'Dandenong', state: 'VIC' }],
      proposals: [],
    };
    const prisma = {
      isConnected: () => true,
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-c1',
          companyId: 'carrier-1',
          company: {
            id: 'carrier-1',
            status: 'BID_ELIGIBLE',
            type: 'CARRIER',
            serviceRegionCodes: ['VIC'],
            capabilities: [],
            homeRegion: { code: 'VIC' },
            vehicles: [{ vehicleClass: 'SEMI', status: VehicleStatus.ACTIVE }],
          },
        }),
      },
      job: { findMany: jest.fn().mockResolvedValue([abandonedJob]) },
      tripException: {
        findMany: jest.fn().mockResolvedValue([{ jobId: 'job-aus-rescue', companyId: 'carrier-1' }]),
      },
    };
    const matching = new MatchingService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      { getBidEligibility: jest.fn().mockResolvedValue({ canBid: true, goNoGo: {} }) } as never,
      { getMinBaseCents: jest.fn().mockResolvedValue(5000) } as never,
    );
    const boardForAbandoner = await matching.listBoard({
      id: 'u-c1',
      email: 'ops@carrier1.com.au',
      role: 'TRANSPORT_COMPANY',
      kind: 'user',
      regionCodes: [],
      territoryCodes: [],
    });
    expect(boardForAbandoner.jobs).toHaveLength(0);
  });

  it('Scenario 10 (AUS Real-World): Split drops 85/15 → 75/25 + 3% fee added mid-bidding; existing open bid stays locked', () => {
    // 1. Carrier bids $1,700 net when split is 85/15 and sender fee is 0%
    const bidAt85 = proposalBaseFromTargetCarrierNet({
      targetNetIncGstCents: 170_000,
      carrierPercent: 85,
      feePercent: 0,
      feeMode: 'EXCLUSIVE',
    });
    expect(bidAt85.baseIncGstCents).toBe(200_000); // $2,000.00 sender total

    // 2. Super Admin later changes national split to 75/25 and exclusive fee to 3%,
    //    but Proposal locked { lockedCarrierPercent: 85, lockedFeePercent: 0, lockedFeeMode: 'EXCLUSIVE' }
    const senderChargeAtAccept = applySenderPlatformFee({
      baseIncGstCents: bidAt85.baseIncGstCents,
      feePercent: 0, // lockedFeePercent (not live 3%!)
      mode: 'EXCLUSIVE',
    });
    expect(senderChargeAtAccept.chargeIncGstCents).toBe(200_000);

    const settlement = calculatePrincipalSettlement({
      freightExGstCents: Math.round(senderChargeAtAccept.chargeIncGstCents / 1.1),
      carrierPercent: 85, // lockedCarrierPercent (not live 75%!)
      gstPercent: 10,
      cloxGstRegistered: true,
      carrierGstRegistered: true,
    });
    expect(settlement.carrierPayout.incGstCents).toBe(170_000); // Exact $1,700.00 protected!
  });

  it('Scenario 11 (AUS Real-World): Mid-Trip Hume Hwy Breakdown blocks carrier auto-relist (requires intra-fleet or Ops)', async () => {
    const prisma = {
      isConnected: () => true,
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'u-c1', companyId: 'carrier-1' }) },
      tripException: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ex-hume-mid',
          jobId: 'job-hume',
          assignmentId: 'asg-1',
          tripId: 'trip-1',
          companyId: 'carrier-1',
          reportedByUserId: 'drv-1',
          kind: TripExceptionKind.VEHICLE_BREAKDOWN,
          phase: TripExceptionPhase.MID_TRIP,
          status: TripExceptionStatus.AWAITING_CARRIER,
          reasonCode: null,
          note: 'Turbo failed near Seymour VIC',
          gpsLat: -37.025,
          gpsLng: 145.14,
          photoDocumentId: null,
          openedAt: new Date(),
          escalatedAt: null,
          resolvedAt: null,
          resolutionNote: null,
          job: { id: 'job-hume', title: 'Melbourne → Sydney', marketplacePriority: false },
          assignment: { vehicle: null, driver: null },
        }),
      },
    };
    const exceptions = new ExceptionsService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      {} as never,
      { get: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      exceptions.releaseToMarketplace(
        {
          id: 'u-c1',
          email: 'ops@carrier1.com.au',
          role: 'TRANSPORT_COMPANY',
          kind: 'user',
          regionCodes: [],
          territoryCodes: [],
        },
        'ex-hume-mid',
        { note: 'Try releasing mid-trip' },
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'MID_TRIP_REQUIRES_OPS' }),
    });
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 12 — NestJS DI runtime token guard (RevenueSplitService)
  // Regression guard for inline `import('...').RevenueSplitService` erasing DI
  // metadata to `Object` and silently disabling live split & sender fees.
  // ---------------------------------------------------------------------------
  it('Scenario 12: MatchingService, JobsService, and FleetProfitService emit RevenueSplitService as runtime DI paramtype', () => {
    const matchingParams =
      (Reflect.getMetadata('design:paramtypes', MatchingService) as unknown[] | undefined) ?? [];
    const jobsParams =
      (Reflect.getMetadata('design:paramtypes', JobsService) as unknown[] | undefined) ?? [];
    const fleetProfitParams =
      (Reflect.getMetadata('design:paramtypes', FleetProfitService) as unknown[] | undefined) ?? [];

    expect(matchingParams).toContain(RevenueSplitService);
    expect(jobsParams).toContain(RevenueSplitService);
    expect(fleetProfitParams).toContain(RevenueSplitService);
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 13 — Dynamic sender platform fee disclosure on route-estimate
  // Verifies previewRoute reads live PlatformSettings / per-sender override
  // (EXCLUSIVE, INCLUSIVE, 0%) via RevenueSplitService — never hardcoded.
  // ---------------------------------------------------------------------------
  it('Scenario 13: JobsService.previewRoute discloses dynamic senderFee from PlatformSettings and sender override', async () => {
    const resolveSenderFee = jest
      .fn()
      .mockResolvedValueOnce({
        baseIncGstCents: 200_000,
        feeIncGstCents: 4_000,
        chargeIncGstCents: 204_000,
        feePercent: 2,
        mode: 'EXCLUSIVE',
        senderFeeOverrideId: null,
      })
      .mockResolvedValueOnce({
        baseIncGstCents: 200_000,
        feeIncGstCents: 5_825,
        chargeIncGstCents: 200_000,
        feePercent: 3,
        mode: 'INCLUSIVE',
        senderFeeOverrideId: 'ov-sender-1',
      });

    const prisma = {
      isConnected: () => true,
      platformSettings: {
        findUnique: jest.fn().mockResolvedValue({
          gstPercent: 10,
          perKmRateCents: 250,
          perKmMinBaseCents: 5000,
          hourlyRateCents: 8000,
          hourlyMinFloorHours: 4,
          hourlyMinBaseCents: 20000,
        }),
      },
      vehicleClassConfig: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co-sender-1' }) },
    };

    const jobsService = new JobsService(
      prisma as never,
      { recordPlatform: jest.fn() } as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      { resolveSenderFee } as never,
    );

    const routeInput = {
      pricingModel: 'PER_KM' as const,
      vehicleClass: 'UTE',
      stops: [
        { sequence: 1, stopType: 'PICKUP' as const, addressLine: '1 Collins St', lat: -37.8136, lng: 144.9631, suburb: 'Melbourne', state: 'VIC', postcode: '3000' },
        { sequence: 2, stopType: 'DROPOFF' as const, addressLine: '100 Pall Mall', lat: -36.757, lng: 144.2794, suburb: 'Bendigo', state: 'VIC', postcode: '3550' },
      ],
    };

    // Guest preview (no principal) -> senderCompanyId = null -> national 2% EXCLUSIVE
    const guestPreview = await jobsService.previewRoute(routeInput);
    expect(guestPreview.senderFee).toEqual({
      feePercent: 2,
      mode: 'EXCLUSIVE',
      feeIncGstCents: 4_000,
      chargeIncGstCents: 204_000,
    });
    expect(resolveSenderFee).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ senderCompanyId: null }),
    );

    // Authenticated sender -> senderCompanyId = 'co-sender-1' -> 3% INCLUSIVE override
    const senderPreview = await jobsService.previewRoute(routeInput, {
      id: 'u-sender-1',
      email: 'sender@example.com.au',
      role: 'SENDER',
      kind: 'user',
      regionCodes: [],
      territoryCodes: [],
    });
    expect(senderPreview.senderFee).toEqual({
      feePercent: 3,
      mode: 'INCLUSIVE',
      feeIncGstCents: 5_825,
      chargeIncGstCents: 200_000,
    });
    expect(resolveSenderFee).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ senderCompanyId: 'co-sender-1' }),
    );
  });

  it('Scenario 14: Platform GST setting & cloxGstRegistered toggle propagate dynamically across splits and checkout preview', async () => {
    // 1. effectivePlatformGstPercent single choke-point
    expect(effectivePlatformGstPercent({ gstPercent: 10, cloxGstRegistered: true })).toBe(10);
    expect(effectivePlatformGstPercent({ gstPercent: 15, cloxGstRegistered: true })).toBe(15);
    expect(effectivePlatformGstPercent({ gstPercent: 0, cloxGstRegistered: true })).toBe(0);
    expect(effectivePlatformGstPercent({ gstPercent: 10, cloxGstRegistered: false })).toBe(0);
    expect(effectivePlatformGstPercent({ gstPercent: 15, cloxGstRegistered: false })).toBe(0);
    expect(effectivePlatformGstPercent(null)).toBe(10);
    expect(effectivePlatformGstPercent(undefined)).toBe(10);

    // 2. splitIncGst honours 10%, 15%, and 0%
    expect(splitIncGst(110_000, 10)).toEqual({
      amountExGstCents: 100_000,
      amountGstCents: 10_000,
      amountIncGstCents: 110_000,
    });
    expect(splitIncGst(115_000, 15)).toEqual({
      amountExGstCents: 100_000,
      amountGstCents: 15_000,
      amountIncGstCents: 115_000,
    });
    expect(splitIncGst(110_000, 0)).toEqual({
      amountExGstCents: 110_000,
      amountGstCents: 0,
      amountIncGstCents: 110_000,
    });

    // 3. PaymentsService.previewProposalCharge returns dynamic gstPercent, chargeExGstCents, chargeGstCents
    const platformSettingsFindUnique = jest
      .fn()
      .mockResolvedValueOnce({ gstPercent: 15, cloxGstRegistered: true })
      .mockResolvedValueOnce({ gstPercent: 10, cloxGstRegistered: false });

    const prisma = {
      isConnected: () => true,
      platformSettings: { findUnique: platformSettingsFindUnique },
      user: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co-sender-1' }) },
      job: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'job-gst-1',
          senderCompanyId: 'co-sender-1',
          proposals: [
            {
              id: 'prop-gst-1',
              amountIncGstCents: 115_000,
              createdAt: new Date('2026-12-20T00:00:00Z'),
            },
          ],
        }),
      },
      paymentEvent: { findFirst: jest.fn().mockResolvedValue(null) },
    };

    const resolveSenderFee = jest.fn().mockResolvedValue({
      baseIncGstCents: 115_000,
      feeIncGstCents: 0,
      chargeIncGstCents: 115_000,
      feePercent: 0,
      mode: 'EXCLUSIVE',
      senderFeeOverrideId: null,
    });

    const paymentsService = new PaymentsService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      { resolveSenderFee } as never,
    );

    const senderPrincipal = {
      id: 'u-sender-1',
      email: 'sender@example.com.au',
      role: 'SENDER' as const,
      kind: 'user' as const,
      regionCodes: [],
      territoryCodes: [],
    };

    // When platform GST is 15% and CLOX is GST-registered
    const preview15 = await paymentsService.previewProposalCharge(
      senderPrincipal,
      'job-gst-1',
      'prop-gst-1',
    );
    expect(preview15.gstPercent).toBe(15);
    expect(preview15.chargeExGstCents).toBe(100_000);
    expect(preview15.chargeGstCents).toBe(15_000);

    // When CLOX is NOT GST-registered (overrides gstPercent=10 -> 0%)
    const previewUnreg = await paymentsService.previewProposalCharge(
      senderPrincipal,
      'job-gst-1',
      'prop-gst-1',
    );
    expect(previewUnreg.gstPercent).toBe(0);
    expect(previewUnreg.chargeExGstCents).toBe(115_000);
    expect(previewUnreg.chargeGstCents).toBe(0);
  });
});
