import { PaymentEventStatus, PaymentEventType } from '@prisma/client';
import { isGstRegisteredOnDate, isValidAbnChecksum } from '../../shared/abn.util';
import { extractDriverFirstName, MASKED_CARRIER_LABEL } from '../../shared/masking.util';
import {
  allocateAdminPoolOnExGstMargin,
  calculatePrincipalSettlement,
} from './principal-gst.util';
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
});
