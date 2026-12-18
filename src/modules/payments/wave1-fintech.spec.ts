import { BadRequestException } from '@nestjs/common';
import {
  AdminRole,
  AssignmentStatus,
  DisputeStatus,
  JobStatus,
  PaymentEventStatus,
  PaymentEventType,
  SettlementCycleStatus,
  SettlementLineStatus,
  SettlementRecipientType,
  SurchargeStatus,
  TripStatus,
} from '@prisma/client';
import { AppRole, DisputeRuling } from '../../shared/types';
import { RevenueSplitService } from '../settlements/revenue-split.service';
import { SettlementCyclesService } from '../settlements/settlement-cycles.service';
import { DisputesService } from '../disputes/disputes.service';
import { PaymentsService } from './payments.service';

describe('Wave 1 Fintech & Escrow Regression Suite', () => {
  describe('QA-FIN-02: Principal GST unification (no 10% non-GST overpayment, no ATO GST to BDEs)', () => {
    function makeSplitService() {
      const prisma: Record<string, any> = {
        isConnected: () => true,
        company: { findUnique: jest.fn().mockResolvedValue({ referredByAdminUserId: null }) },
        policyVersion: { findMany: jest.fn().mockResolvedValue([]) },
        platformSettings: { findUnique: jest.fn().mockResolvedValue({ enableStateMasterTier: true }) },
        companyRevenueUplift: { findMany: jest.fn().mockResolvedValue([]) },
        adminUser: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) },
        adminScope: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      return new RevenueSplitService(prisma as never, { recordPlatform: jest.fn() } as never);
    }

    it('pays non-GST carrier $700 (ex-GST) on $1,100 job and allocates $300 ex-GST margin to admins', async () => {
      const svc = makeSplitService();
      const res = await svc.resolveForJob({
        grossIncGstCents: 110_000,
        grossExGstCents: 100_000,
        carrierGstRegistered: false,
        gstPercent: 10,
        cloxGstRegistered: true,
        originRegionId: null,
        originTerritoryId: null,
      });

      const carrier = res.lines.find((l) => l.bucket === 'CARRIER')!;
      const adminTotal = res.lines
        .filter((l) => l.bucket !== 'CARRIER')
        .reduce((s, l) => s + l.amountCents, 0);

      expect(carrier.amountCents).toBe(70_000); // NOT 77_000
      expect(adminTotal).toBe(30_000); // Ex-GST margin only; $100 ATO GST untouched
    });

    it('pays GST-registered carrier $770 (inc-GST) on $1,100 job and still allocates $300 ex-GST margin to admins', async () => {
      const svc = makeSplitService();
      const res = await svc.resolveForJob({
        grossIncGstCents: 110_000,
        grossExGstCents: 100_000,
        carrierGstRegistered: true,
        gstPercent: 10,
        cloxGstRegistered: true,
        originRegionId: null,
        originTerritoryId: null,
      });

      const carrier = res.lines.find((l) => l.bucket === 'CARRIER')!;
      const adminTotal = res.lines
        .filter((l) => l.bucket !== 'CARRIER')
        .reduce((s, l) => s + l.amountCents, 0);

      expect(carrier.amountCents).toBe(77_000);
      expect(adminTotal).toBe(30_000); // $30 net ATO GST never paid to BDEs
    });
  });

  describe('QA-FIN-01: SettlementCyclesService pre-pickup, dispute, and ghost-PAID protection', () => {
    const superAdmin = {
      id: 'adm-1',
      email: 'super@clox.com.au',
      role: AdminRole.SUPER_ADMIN as unknown as AppRole,
      kind: 'admin' as const,
      regionCodes: [],
      territoryCodes: [],
    };

    it('never pays pre-pickup or disputed jobs and never marks unconnected LOCAL_BDE PAID', async () => {
      const now = new Date();
      const oldCompleted = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      const stripe = { createTransfer: jest.fn().mockResolvedValue({ id: 'tr_1', mock: true }) };
      const prisma: Record<string, any> = {
        isConnected: () => true,
        settlementCycle: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'cyc-1',
            cycleNumber: 'CYC-2026-01',
            periodStart: new Date(Date.now() - 14 * 86400_000),
            periodEnd: now,
            scheduledDisburseAt: now,
            status: SettlementCycleStatus.OPEN,
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          update: jest.fn().mockResolvedValue({}),
        },
        settlementLine: {
          findMany: jest.fn().mockResolvedValue([
            // 1. Pre-pickup job (trip PENDING_GATES) -> MUST BE SKIPPED
            {
              id: 'line-prepickup',
              jobId: 'job-1',
              recipientType: SettlementRecipientType.CARRIER,
              amountCents: 70_000,
              job: {
                id: 'job-1',
                trip: { status: TripStatus.PENDING_GATES, completedAt: null },
                disputes: [],
                tripExceptions: [],
                assignment: {
                  carrierCompanyId: 'co-1',
                  carrierCompany: {
                    id: 'co-1',
                    abrStatus: 'ACTIVE',
                    stripeConnectAccountId: 'acct_1',
                    stripeConnectPayoutsEnabled: true,
                  },
                },
              },
            },
            // 2. Disputed completed job -> MUST BE SKIPPED
            {
              id: 'line-disputed',
              jobId: 'job-2',
              recipientType: SettlementRecipientType.CARRIER,
              amountCents: 70_000,
              job: {
                id: 'job-2',
                trip: { status: TripStatus.COMPLETED, completedAt: oldCompleted },
                disputes: [{ id: 'disp-1' }],
                tripExceptions: [],
                assignment: {
                  carrierCompanyId: 'co-2',
                  carrierCompany: {
                    id: 'co-2',
                    abrStatus: 'ACTIVE',
                    stripeConnectAccountId: 'acct_2',
                    stripeConnectPayoutsEnabled: true,
                  },
                },
              },
            },
            // 3. Eligible completed cleared job, LOCAL_BDE with NO Stripe Connect -> MUST NOT MARK PAID
            {
              id: 'line-bde-noconnect',
              jobId: 'job-3',
              recipientType: SettlementRecipientType.LOCAL_BDE,
              amountCents: 5_000,
              job: {
                id: 'job-3',
                trip: { status: TripStatus.COMPLETED, completedAt: oldCompleted },
                disputes: [],
                tripExceptions: [],
                assignment: { carrierCompanyId: 'co-3', carrierCompany: null },
              },
              adminUser: { id: 'bde-1', company: { stripeConnectAccountId: null } },
            },
          ]),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        paymentEvent: { create: jest.fn() },
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
      };

      const svc = new SettlementCyclesService(
        prisma as never,
        { recordPlatform: jest.fn() } as never,
        { get: () => 7 } as never,
        stripe as never,
      );

      await svc.runDisbursement(superAdmin);
      expect(stripe.createTransfer).not.toHaveBeenCalled();
      expect(prisma.settlementLine.updateMany).not.toHaveBeenCalled();
      expect(prisma.settlementCycle.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: SettlementCycleStatus.FAILED,
            totalDisbursedCents: 0,
            adminPayoutCents: 0,
            carrierPayoutCents: 0,
          }),
        }),
      );
    });

    it('rejects concurrent runDisbursement when cycle is already PROCESSING', async () => {
      const prisma: Record<string, any> = {
        isConnected: () => true,
        settlementCycle: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'cyc-1',
            status: SettlementCycleStatus.PROCESSING,
          }),
        },
      };
      const svc = new SettlementCyclesService(
        prisma as never,
        { recordPlatform: jest.fn() } as never,
        { get: () => 7 } as never,
        {} as never,
      );
      await expect(svc.runDisbursement(superAdmin)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('QA-FIN-03 & QA-FIN-05: Escrow dispute hold, hashed key, and atomic webhook/cancel guard', () => {
    function makePayments(prismaOverrides: Record<string, unknown> = {}) {
      const prisma: Record<string, any> = {
        isConnected: () => true,
        platformSettings: { findUnique: jest.fn().mockResolvedValue({ carrierClearingDays: 0 }) },
        ...prismaOverrides,
      };
      return new PaymentsService(
        prisma as never,
        { recordPlatform: jest.fn() } as never,
        {
          isMockMode: () => false,
          constructWebhookEvent: jest.fn().mockReturnValue({
            id: 'evt_dup_1',
            type: 'payment_intent.succeeded',
            data: { object: { id: 'pi_1', metadata: { paymentEventId: 'pe_1' } } },
          }),
        } as never,
        {} as never,
        undefined,
        { get: () => 0 } as never,
      );
    }

    it('blocks carrier payout when an open Dispute exists (QA-FIN-03)', async () => {
      const svc = makePayments({
        trip: {
          findFirst: jest.fn().mockResolvedValue({
            completedAt: new Date(Date.now() - 86400_000),
          }),
        },
        dispute: { count: jest.fn().mockResolvedValue(1) },
        tripException: { count: jest.fn().mockResolvedValue(0) },
      });

      const res = await svc.tryDisburseCarrierTransfer('job-disputed');
      expect(res).toEqual({ transferred: false, reason: 'open_dispute_hold' });
    });

    it('deduplicates concurrent Stripe webhooks via P2002 atomic claim (QA-FIN-05)', async () => {
      const svc = makePayments({
        stripeWebhookEvent: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockRejectedValue({ code: 'P2002' }),
        },
      });
      const res = await svc.handleStripeWebhook(Buffer.from('{}'), 'sig');
      expect(res).toEqual({ received: true, duplicate: true });
    });

    it('refuses to resurrect a CANCELLED job in markPaidAndLock (QA-OPS-03 / QA-FIN-05)', async () => {
      const tx = {
        job: {
          findUnique: jest.fn().mockResolvedValue({
            status: JobStatus.CANCELLED,
            assignment: { id: 'asgn-1', status: AssignmentStatus.CANCELLED },
          }),
          update: jest.fn(),
        },
        paymentEvent: { update: jest.fn() },
      };
      const svc = makePayments({
        paymentEvent: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'pe-1',
            jobId: 'job-cancelled',
            status: PaymentEventStatus.REQUIRES_ACTION,
            amountIncGstCents: 110_000,
            amountExGstCents: 100_000,
          }),
        },
        $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
      });

      const res = await svc.markPaidAndLock({
        paymentEventId: 'pe-1',
        paymentIntentId: 'pi_1',
        source: 'webhook',
      });
      expect(res).toEqual({ skipped: true, jobCancelled: true });
      expect(tx.job.update).not.toHaveBeenCalled();
    });
  });

  describe('QA-FIN-06: DisputesService wired to real PaymentsService refunds', () => {
    it('triggers real refundStub when resolving with REFUND_SENDER', async () => {
      const payments = {
        refundStub: jest.fn().mockResolvedValue({ success: true, refundId: 're_123' }),
        refundSurcharge: jest.fn(),
        waiveSurcharge: jest.fn(),
      };
      const prisma: Record<string, any> = {
        dispute: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'd-1',
            disputeNumber: 'DSP-001',
            status: DisputeStatus.OPEN_TRIAGE,
            jobId: 'job-1',
            surchargeId: null,
            surcharge: null,
            companyId: 'co-1',
          }),
          update: jest.fn().mockResolvedValue({ id: 'd-1', status: DisputeStatus.RESOLVED }),
        },
        $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(prisma)),
      };
      const svc = new DisputesService(
        prisma as never,
        { recordPlatform: jest.fn() } as never,
        payments as never,
      );

      await svc.resolve(
        {
          id: 'adm-1',
          email: 'super@clox.com.au',
          role: AdminRole.SUPER_ADMIN as unknown as AppRole,
          kind: 'admin',
          regionCodes: [],
          territoryCodes: [],
        },
        'd-1',
        {
          ruling: DisputeRuling.FAVOR_SENDER,
          rulingNotes: 'Cargo damaged',
          financialAdjustment: 'REFUND_SENDER',
          adjustmentAmountCents: 110_000,
        },
      );

      expect(payments.refundStub).toHaveBeenCalledWith(expect.anything(), 'job-1');
    });

    it('triggers refundSurcharge (not raw status overwrite) when resolving a PAID surcharge in FAVOR_SENDER', async () => {
      const payments = {
        refundStub: jest.fn(),
        refundSurcharge: jest.fn().mockResolvedValue({ waived: true, refunded: true, refundId: 're_s1' }),
        waiveSurcharge: jest.fn(),
      };
      const prisma: Record<string, any> = {
        dispute: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'd-2',
            disputeNumber: 'DSP-002',
            status: DisputeStatus.OPEN_TRIAGE,
            jobId: 'job-2',
            surchargeId: 'srg-1',
            surcharge: { id: 'srg-1', status: SurchargeStatus.PAID },
            companyId: 'co-1',
          }),
          update: jest.fn().mockResolvedValue({ id: 'd-2', status: DisputeStatus.RESOLVED }),
        },
        surcharge: { update: jest.fn() },
        $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(prisma)),
      };
      const svc = new DisputesService(
        prisma as never,
        { recordPlatform: jest.fn() } as never,
        payments as never,
      );

      await svc.resolve(
        {
          id: 'adm-1',
          email: 'super@clox.com.au',
          role: AdminRole.SUPER_ADMIN as unknown as AppRole,
          kind: 'admin',
          regionCodes: [],
          territoryCodes: [],
        },
        'd-2',
        {
          ruling: DisputeRuling.FAVOR_SENDER,
          rulingNotes: 'Invalid detention claim',
          financialAdjustment: 'WAIVE_SURCHARGE',
        },
      );

      expect(payments.refundSurcharge).toHaveBeenCalledWith(expect.anything(), 'srg-1');
    });
  });
});
