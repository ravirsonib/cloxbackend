import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PLATFORM_TIMEZONE } from '../../shared/timezone';
import {
  AdminRole,
  CompanyType,
  PaymentEventStatus,
  PaymentEventType,
  SettlementLineStatus,
  SettlementRecipientType,
  SurchargeKind,
  SurchargeStatus,
  TripStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { pickPrimaryFarePaymentEvent } from '../jobs/assignment-status.util';
import { effectivePlatformGstPercent, splitIncGst } from '../trips/geofence.util';
import { RevenueSplitService } from './revenue-split.service';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { buildCsv } from '../../shared/csv';
import { AppRole, AuditAction, type FinanceQuery } from '../../shared/types';

const FINANCE_EXPORT_ROW_LIMIT = 10_000;

const FINANCE_LEDGER_HEADERS = [
  'date',
  'jobId',
  'jobTitle',
  'entryType',
  'recipientType',
  'companyName',
  'amountExGstCents',
  'gstCents',
  'amountIncGstCents',
  'currency',
  'status',
  'stripeRef',
  'notes',
] as const;

type FinanceLedgerEntryType = 'SETTLEMENT_LINE' | 'SURCHARGE' | 'PAYMENT_EVENT';

type FinanceLedgerRow = {
  date: string;
  jobId: string;
  jobTitle: string;
  entryType: FinanceLedgerEntryType;
  recipientType: string;
  companyName: string;
  amountExGstCents: number;
  gstCents: number;
  amountIncGstCents: number;
  currency: string;
  status: string;
  stripeRef: string;
  notes: string;
};

/** AU GST inclusive → ex + GST (cents). Settlement lines store inclusive cents. */
function splitIncGstCents(
  amountIncGstCents: number,
  gstPercent: number = 10,
): {
  amountExGstCents: number;
  gstCents: number;
  amountIncGstCents: number;
} {
  const split = splitIncGst(amountIncGstCents, gstPercent);
  return {
    amountExGstCents: split.amountExGstCents,
    gstCents: split.amountGstCents,
    amountIncGstCents: split.amountIncGstCents,
  };
}

function formatExportFilename(
  role: string,
  query: FinanceQuery,
  range: { startDate?: Date; endDate: Date },
): string {
  const stamp = (d: Date) => d.toISOString().slice(0, 10);
  if (query.from || query.to) {
    const from = query.from ? stamp(new Date(query.from)) : 'start';
    const to = query.to ? stamp(new Date(query.to)) : stamp(range.endDate);
    return `clox-finance-${role}-${from}-${to}.csv`;
  }
  const period = query.period ?? 'month';
  return `clox-finance-${role}-${period}.csv`;
}

function ledgerRowsToCsv(rows: FinanceLedgerRow[]): string {
  return buildCsv(
    [...FINANCE_LEDGER_HEADERS],
    rows.map((r) => [
      r.date,
      r.jobId,
      r.jobTitle,
      r.entryType,
      r.recipientType,
      r.companyName,
      String(r.amountExGstCents),
      String(r.gstCents),
      String(r.amountIncGstCents),
      r.currency,
      r.status,
      r.stripeRef,
      r.notes,
    ]),
  );
}

function parseDateRange(query: FinanceQuery): { startDate?: Date; endDate: Date } {
  const now = new Date();
  const endDate = query.to ? new Date(query.to) : now;
  if (query.from) {
    return { startDate: new Date(query.from), endDate };
  }
  switch (query.period) {
    case 'today': {
      const start = new Date(now);
      start.setHours(0, 0, 0, 0);
      return { startDate: start, endDate };
    }
    case 'week': {
      const start = new Date(now.getTime() - 7 * 86400000);
      return { startDate: start, endDate };
    }
    case 'month':
    case '30d': {
      const start = new Date(now.getTime() - 30 * 86400000);
      return { startDate: start, endDate };
    }
    case 'quarter': {
      const start = new Date(now.getTime() - 90 * 86400000);
      return { startDate: start, endDate };
    }
    case 'year': {
      const start = new Date(now.getTime() - 365 * 86400000);
      return { startDate: start, endDate };
    }
    case 'all':
      return { endDate };
    default: {
      const start = new Date(now.getTime() - 30 * 86400000);
      return { startDate: start, endDate };
    }
  }
}

@Injectable()
export class FinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly revenueSplit?: RevenueSplitService,
  ) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  private async getCarrierClearingDays(): Promise<number> {
    if (this.prisma?.isConnected()) {
      try {
        const settings = await this.prisma.platformSettings.findUnique({
          where: { id: 'default' },
          select: { carrierClearingDays: true },
        });
        if (settings?.carrierClearingDays != null) {
          return settings.carrierClearingDays;
        }
      } catch {
        // Fallback to env or default
      }
    }
    return this.config?.get<number>('STRIPE_CARRIER_CLEARING_DAYS') ?? 7;
  }

  private async getEffectiveGstPercent(): Promise<number> {
    if (this.prisma?.isConnected?.()) {
      try {
        const settings = await this.prisma.platformSettings?.findUnique?.({
          where: { id: 'default' },
          select: { gstPercent: true, cloxGstRegistered: true },
        });
        return effectivePlatformGstPercent(settings);
      } catch {
        // Fallback to default AU GST
      }
    }
    return 10;
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 1. SUPER-ADMIN GLOBAL FINANCIAL OVERVIEW
  // ───────────────────────────────────────────────────────────────────────────

  async getSuperFinanceOverview(actor: AuthenticatedPrincipal, query: FinanceQuery) {
    this.ensureDatabase();
    if (actor.kind !== 'admin' || actor.role !== AdminRole.SUPER_ADMIN) {
      throw new ForbiddenException('Super Admin required');
    }

    const { startDate, endDate } = parseDateRange(query);
    const dateFilter = startDate ? { gte: startDate, lte: endDate } : { lte: endDate };

    const [
      settlementLines,
      surcharges,
      paymentEvents,
      jobs,
      regions,
      companies,
    ] = await Promise.all([
      // 1. Settlement Lines
      this.prisma.settlementLine.findMany({
        where: {
          createdAt: dateFilter,
          status: { not: SettlementLineStatus.VOID },
        },
        include: {
          job: {
            select: {
              id: true,
              title: true,
              status: true,
              senderCompanyId: true,
              assignment: { select: { carrierCompanyId: true } },
            },
          },
        },
      }),

      // 2. Surcharges
      this.prisma.surcharge.findMany({
        where: {
          createdAt: dateFilter,
        },
        select: {
          id: true,
          kind: true,
          status: true,
          amountIncGstCents: true,
          amountExGstCents: true,
          paidAt: true,
          waivedAt: true,
          jobId: true,
        },
      }),

      // 3. Payment Events (Stripe cashflow)
      this.prisma.paymentEvent.findMany({
        where: {
          createdAt: dateFilter,
        },
        select: {
          id: true,
          type: true,
          status: true,
          amountIncGstCents: true,
          stripePaymentIntentId: true,
          stripeTransferId: true,
        },
      }),

      // 4. Paid / active / completed jobs in period (exclude unpaid DRAFT/BIDDING/CANCELLED estimates)
      this.prisma.job.findMany({
        where: {
          createdAt: dateFilter,
          OR: [
            { status: { in: ['IN_TRANSIT', 'COMPLETED'] } },
            { assignment: { status: { in: ['LOCKED', 'COMPLETED'] } } },
          ],
        },
        select: {
          id: true,
          title: true,
          status: true,
          estimateIncGstCents: true,
          originRegionId: true,
          originTerritoryId: true,
          senderCompanyId: true,
          createdAt: true,
          assignment: {
            select: {
              carrierCompanyId: true,
              status: true,
              proposal: { select: { amountIncGstCents: true } },
            },
          },
          trip: { select: { status: true, completedAt: true } },
        },
      }),

      // 5. Regions
      this.prisma.region.findMany({
        include: { territories: true },
      }),

      // 6. Companies
      this.prisma.company.findMany({
        select: {
          id: true,
          legalName: true,
          tradingName: true,
          email: true,
          type: true,
        },
      }),
    ]);

    const companyMap = new Map(
      companies.map((c) => [c.id, c.tradingName || c.legalName]),
    );

    const jobGrossCents = (j: (typeof jobs)[number]) =>
      j.assignment?.proposal?.amountIncGstCents || j.estimateIncGstCents || 0;

    // ─── Calculate Summary Totals ───
    let gmvCents = 0;
    for (const j of jobs) {
      const gross = jobGrossCents(j);
      if (gross > 0) gmvCents += gross;
    }

    let hqShareCents = 0;
    let hqHoldingCents = 0;
    let carrierPayoutsCents = 0;
    let carrierPaidCents = 0;
    let carrierPendingCents = 0;
    let stateCommissionsCents = 0;
    let localCommissionsCents = 0;

    for (const line of settlementLines) {
      if (line.recipientType === SettlementRecipientType.SUPER_ADMIN) {
        hqShareCents += line.amountCents;
      } else if (line.recipientType === SettlementRecipientType.HQ_HOLDING) {
        hqHoldingCents += line.amountCents;
      } else if (line.recipientType === SettlementRecipientType.CARRIER) {
        carrierPayoutsCents += line.amountCents;
        if (line.status === SettlementLineStatus.PAID) {
          carrierPaidCents += line.amountCents;
        } else {
          carrierPendingCents += line.amountCents;
        }
      } else if (line.recipientType === SettlementRecipientType.STATE_MASTER) {
        stateCommissionsCents += line.amountCents;
      } else if (line.recipientType === SettlementRecipientType.LOCAL_BDE) {
        localCommissionsCents += line.amountCents;
      }
    }

    const platformRevenueCents = hqShareCents + hqHoldingCents;
    const partnerCommissionsCents = stateCommissionsCents + localCommissionsCents;
    const netMarginPercent =
      gmvCents > 0 ? Number(((platformRevenueCents / gmvCents) * 100).toFixed(1)) : 15.0;

    // ─── Cashflow Pipeline from PaymentEvents ───
    let escrowCents = 0;
    let clearingCents = 0;
    let disbursedCents = 0;
    let refundedCents = 0;

    for (const pe of paymentEvents) {
      if (pe.type === PaymentEventType.CHARGE && pe.status === PaymentEventStatus.SUCCEEDED) {
        escrowCents += pe.amountIncGstCents;
      } else if (pe.type === PaymentEventType.TRANSFER && pe.status === PaymentEventStatus.SUCCEEDED) {
        disbursedCents += pe.amountIncGstCents;
      } else if (pe.type === PaymentEventType.REFUND && pe.status === PaymentEventStatus.SUCCEEDED) {
        refundedCents += pe.amountIncGstCents;
      }
    }
    clearingCents = carrierPendingCents;

    // ─── Surcharges Intelligence ───
    let totalSurchargesCents = 0;
    let paidSurchargesCents = 0;
    let pendingSurchargesCents = 0;
    let waivedSurchargesCents = 0;
    let paidSurchargesCount = 0;
    let pendingSurchargesCount = 0;
    let waivedSurchargesCount = 0;

    const byKind = {
      mass: { count: 0, amountCents: 0, paidCents: 0 },
      waiting: { count: 0, amountCents: 0, paidCents: 0 },
    };

    for (const s of surcharges) {
      totalSurchargesCents += s.amountIncGstCents;
      const isMass = s.kind === SurchargeKind.MASS;
      const kindKey = isMass ? 'mass' : 'waiting';

      byKind[kindKey].count++;
      byKind[kindKey].amountCents += s.amountIncGstCents;

      if (s.status === SurchargeStatus.PAID) {
        paidSurchargesCents += s.amountIncGstCents;
        paidSurchargesCount++;
        byKind[kindKey].paidCents += s.amountIncGstCents;
      } else if (s.status === SurchargeStatus.PENDING_PAYMENT) {
        pendingSurchargesCents += s.amountIncGstCents;
        pendingSurchargesCount++;
      } else if (s.status === SurchargeStatus.WAIVED) {
        waivedSurchargesCents += s.amountIncGstCents;
        waivedSurchargesCount++;
      }
    }

    // ─── Company Leaderboard / Performance ───
    const senderSpendMap = new Map<string, { spendCents: number; jobsCount: number; surchargesCents: number }>();
    const carrierEarnMap = new Map<string, { earningsCents: number; paidCents: number; clearingCents: number; tripsCount: number }>();

    for (const j of jobs) {
      if (j.senderCompanyId) {
        const entry = senderSpendMap.get(j.senderCompanyId) || { spendCents: 0, jobsCount: 0, surchargesCents: 0 };
        entry.jobsCount++;
        entry.spendCents += jobGrossCents(j);
        senderSpendMap.set(j.senderCompanyId, entry);
      }
      if (j.assignment?.carrierCompanyId && j.trip?.status === TripStatus.COMPLETED) {
        const cEntry = carrierEarnMap.get(j.assignment.carrierCompanyId) || {
          earningsCents: 0,
          paidCents: 0,
          clearingCents: 0,
          tripsCount: 0,
        };
        cEntry.tripsCount++;
        carrierEarnMap.set(j.assignment.carrierCompanyId, cEntry);
      }
    }

    for (const line of settlementLines) {
      if (line.recipientType === SettlementRecipientType.CARRIER && line.job?.assignment?.carrierCompanyId) {
        const cId = line.job.assignment.carrierCompanyId;
        const cEntry = carrierEarnMap.get(cId) || {
          earningsCents: 0,
          paidCents: 0,
          clearingCents: 0,
          tripsCount: 0,
        };
        cEntry.earningsCents += line.amountCents;
        if (line.status === SettlementLineStatus.PAID) {
          cEntry.paidCents += line.amountCents;
        } else {
          cEntry.clearingCents += line.amountCents;
        }
        carrierEarnMap.set(cId, cEntry);
      }
    }

    const topSenders = Array.from(senderSpendMap.entries())
      .map(([id, stats]) => ({
        id,
        name: companyMap.get(id) || 'Sender',
        spendCents: stats.spendCents,
        jobsCount: stats.jobsCount,
        surchargesCents: stats.surchargesCents,
      }))
      .sort((a, b) => b.spendCents - a.spendCents)
      .slice(0, 10);

    const topCarriers = Array.from(carrierEarnMap.entries())
      .map(([id, stats]) => ({
        id,
        name: companyMap.get(id) || 'Carrier',
        tripsCount: stats.tripsCount,
        earningsCents: stats.earningsCents,
        paidCents: stats.paidCents,
        clearingCents: stats.clearingCents,
      }))
      .sort((a, b) => b.earningsCents - a.earningsCents)
      .slice(0, 10);

    // ─── State / Regional Breakdown ───
    const regionStatsMap = new Map<string, { gmvCents: number; platformRevenueCents: number; stateShareCents: number; localShareCents: number; jobsCount: number }>();
    for (const r of regions) {
      regionStatsMap.set(r.id, {
        gmvCents: 0,
        platformRevenueCents: 0,
        stateShareCents: 0,
        localShareCents: 0,
        jobsCount: 0,
      });
    }

    for (const j of jobs) {
      if (j.originRegionId && regionStatsMap.has(j.originRegionId)) {
        const rStats = regionStatsMap.get(j.originRegionId)!;
        rStats.jobsCount++;
        rStats.gmvCents += jobGrossCents(j);
      }
    }

    for (const line of settlementLines) {
      if (line.regionId && regionStatsMap.has(line.regionId)) {
        const rStats = regionStatsMap.get(line.regionId)!;
        if (line.recipientType === SettlementRecipientType.SUPER_ADMIN || line.recipientType === SettlementRecipientType.HQ_HOLDING) {
          rStats.platformRevenueCents += line.amountCents;
        } else if (line.recipientType === SettlementRecipientType.STATE_MASTER) {
          rStats.stateShareCents += line.amountCents;
        } else if (line.recipientType === SettlementRecipientType.LOCAL_BDE) {
          rStats.localShareCents += line.amountCents;
        }
      }
    }

    const regionalBreakdown = regions.map((r) => {
      const stats = regionStatsMap.get(r.id) || {
        gmvCents: 0,
        platformRevenueCents: 0,
        stateShareCents: 0,
        localShareCents: 0,
        jobsCount: 0,
      };
      return {
        regionCode: r.code,
        regionName: r.name,
        gmvCents: stats.gmvCents,
        platformRevenueCents: stats.platformRevenueCents,
        stateShareCents: stats.stateShareCents,
        localShareCents: stats.localShareCents,
        jobsCount: stats.jobsCount,
      };
    });

    // ─── Timeline Series Generation ───
    const effectiveStart = startDate ?? new Date(endDate.getTime() - 30 * 86400000);
    const totalMs = Math.max(86400000, endDate.getTime() - effectiveStart.getTime());
    const bucketCount = query.period === 'today' ? 6 : query.period === 'week' ? 7 : 8;
    const bucketDurationMs = totalMs / bucketCount;

    const timeline = Array.from({ length: bucketCount }, (_, idx) => {
      const bStart = new Date(effectiveStart.getTime() + idx * bucketDurationMs);
      const bEnd = new Date(effectiveStart.getTime() + (idx + 1) * bucketDurationMs);

      const label =
        query.period === 'today'
          ? `${bStart.getHours()}:00`
          : query.period === 'week'
          ? bStart.toLocaleDateString('en-AU', { timeZone: PLATFORM_TIMEZONE, weekday: 'short' })
          : bStart.toLocaleDateString('en-AU', { timeZone: PLATFORM_TIMEZONE, month: 'short', day: 'numeric' });

      let bGmv = 0;
      for (const j of jobs) {
        if (j.createdAt >= bStart && j.createdAt < bEnd) {
          bGmv += jobGrossCents(j);
        }
      }

      let bPlatform = 0;
      let bCarrier = 0;
      let bPartner = 0;
      for (const l of settlementLines) {
        if (l.createdAt >= bStart && l.createdAt < bEnd) {
          if (l.recipientType === SettlementRecipientType.SUPER_ADMIN || l.recipientType === SettlementRecipientType.HQ_HOLDING) {
            bPlatform += l.amountCents;
          } else if (l.recipientType === SettlementRecipientType.CARRIER) {
            bCarrier += l.amountCents;
          } else if (l.recipientType === SettlementRecipientType.STATE_MASTER || l.recipientType === SettlementRecipientType.LOCAL_BDE) {
            bPartner += l.amountCents;
          }
        }
      }

      return {
        date: bStart.toISOString(),
        label,
        gmvCents: bGmv,
        platformRevenueCents: bPlatform,
        carrierPayoutsCents: bCarrier,
        partnerCommissionsCents: bPartner,
      };
    });

    const clearingDays = await this.getCarrierClearingDays();

    return {
      clearingDays,
      summary: {
        gmvCents,
        platformRevenueCents,
        hqShareCents,
        hqHoldingCents,
        carrierPayoutsCents,
        carrierPaidCents,
        carrierPendingCents,
        partnerCommissionsCents,
        stateCommissionsCents,
        localCommissionsCents,
        netMarginPercent,
        activeJobsCount: jobs.filter((j) => j.status !== 'COMPLETED' && j.status !== 'CANCELLED').length,
        completedJobsCount: jobs.filter((j) => j.status === 'COMPLETED').length,
      },
      surcharges: {
        totalCount: surcharges.length,
        totalAmountCents: totalSurchargesCents,
        paidCount: paidSurchargesCount,
        paidAmountCents: paidSurchargesCents,
        pendingCount: pendingSurchargesCount,
        pendingAmountCents: pendingSurchargesCents,
        waivedCount: waivedSurchargesCount,
        waivedAmountCents: waivedSurchargesCents,
        byKind,
      },
      cashflowPipeline: {
        escrowCents,
        clearingCents,
        disbursedCents,
        refundedCents,
      },
      companies: {
        topSenders,
        topCarriers,
      },
      regionalBreakdown,
      timeline,
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 2. PARTNER ADMIN (STATE MASTER & LOCAL BDE) REVENUE & COMMISSION OVERVIEW
  // ───────────────────────────────────────────────────────────────────────────

  async getPartnerFinance(actor: AuthenticatedPrincipal, query: FinanceQuery) {
    this.ensureDatabase();
    if (actor.kind !== 'admin') {
      throw new ForbiddenException('Admin user required');
    }
    const isState = actor.role === AdminRole.STATE_MASTER;
    const isLocal = actor.role === AdminRole.LOCAL_BDE;
    if (!isState && !isLocal && actor.role !== AdminRole.SUPER_ADMIN) {
      throw new ForbiddenException('Partner admin role required');
    }

    const { startDate, endDate } = parseDateRange(query);
    const dateFilter = startDate ? { gte: startDate, lte: endDate } : { lte: endDate };

    // Get admin scopes
    const adminUser = await this.prisma.adminUser.findUnique({
      where: { id: actor.id },
      include: {
        scopes: { include: { region: true, localTerritory: true } },
      },
    });
    if (!adminUser) throw new NotFoundException('Admin user not found');

    const regionIds = adminUser.scopes.map((s) => s.regionId).filter((id): id is string => Boolean(id));
    const territoryIds = adminUser.scopes.map((s) => s.localTerritoryId).filter((id): id is string => Boolean(id));

    // Lines attributed to this admin user specifically or to their scoped region/territory
    const lines = await this.prisma.settlementLine.findMany({
      where: {
        createdAt: dateFilter,
        status: { not: SettlementLineStatus.VOID },
        OR: [
          { adminUserId: actor.id },
          ...(isState && regionIds.length ? [{ regionId: { in: regionIds }, recipientType: SettlementRecipientType.STATE_MASTER }] : []),
          ...(isLocal && territoryIds.length ? [{ territoryId: { in: territoryIds }, recipientType: SettlementRecipientType.LOCAL_BDE }] : []),
        ],
      },
      include: {
        job: {
          select: {
            id: true,
            title: true,
            status: true,
            estimateIncGstCents: true,
            assignment: {
              select: {
                proposal: { select: { amountIncGstCents: true } },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    let attributedGmvCents = 0;
    let grossCommissionCents = 0;
    let accruedCents = 0;
    let settledCents = 0;
    const gmvCountedJobIds = new Set<string>();

    for (const l of lines) {
      grossCommissionCents += l.amountCents;
      const jobId = l.jobId ?? l.job?.id;
      if (jobId && !gmvCountedJobIds.has(jobId)) {
        gmvCountedJobIds.add(jobId);
        const share = l.sharePercent && l.sharePercent > 0 ? l.sharePercent : null;
        const fromShare =
          share && l.amountCents > 0
            ? Math.round((l.amountCents * 100) / share)
            : 0;
        const agreed =
          l.job?.assignment?.proposal?.amountIncGstCents ||
          l.job?.estimateIncGstCents ||
          0;
        // Prefer reconstructing gross from commission share; fall back to agreed bid / estimate.
        attributedGmvCents += fromShare > 0 ? fromShare : agreed;
      }
      if (l.status === SettlementLineStatus.PAID) {
        settledCents += l.amountCents;
      } else {
        accruedCents += l.amountCents;
      }
    }

    // Book of business referrals
    const referredCompanies = await this.prisma.company.findMany({
      where: { referredByAdminUserId: actor.id },
      select: { id: true, type: true },
    });

    const sendersCount = referredCompanies.filter((c) => c.type === CompanyType.SENDER).length;
    const carriersCount = referredCompanies.filter((c) => c.type === CompanyType.CARRIER).length;

    const scopeLabel = adminUser.scopes
      .map((s) => s.localTerritory?.code || s.region?.code)
      .filter(Boolean)
      .join(', ') || 'Assigned Scope';

    return {
      role: isState ? 'STATE_MASTER' : 'LOCAL_BDE',
      adminName: adminUser.name || 'Admin',
      adminEmail: adminUser.email,
      scopeLabel,
      summary: {
        attributedGmvCents,
        grossCommissionCents,
        accruedCents,
        settledCents,
        activeJobsCount: lines.filter((l) => l.job?.status !== 'COMPLETED' && l.job?.status !== 'CANCELLED').length,
        completedJobsCount: lines.filter((l) => l.job?.status === 'COMPLETED').length,
      },
      bookOfBusiness: {
        sendersCount,
        carriersCount,
        referredSpendCents: 0,
      },
      recentSettlements: lines.map((l) => ({
        id: l.id,
        jobId: l.jobId,
        jobTitle: l.job?.title || 'Shipment',
        amountCents: l.amountCents,
        sharePercent: l.sharePercent || (isState ? 10 : 5),
        status: l.status,
        createdAt: l.createdAt.toISOString(),
        paidAt: l.paidAt ? l.paidAt.toISOString() : null,
      })),
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 3. CARRIER EARNINGS & CLEARING PIPELINE
  // ───────────────────────────────────────────────────────────────────────────

  async getCarrierFinance(actor: AuthenticatedPrincipal, query: FinanceQuery) {
    this.ensureDatabase();
    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      include: {
        company: {
          select: {
            id: true,
            legalName: true,
            tradingName: true,
            stripeConnectAccountId: true,
            stripeConnectPayoutsEnabled: true,
            gstRegistered: true,
          },
        },
      },
    });

    const companyId = user?.companyId || query.companyId;
    if (!companyId) {
      throw new BadRequestException('Carrier company could not be resolved');
    }

    const { startDate, endDate } = parseDateRange(query);
    const dateFilter = startDate ? { gte: startDate, lte: endDate } : { lte: endDate };

    // Fetch carrier assignments and settlement lines
    const [assignments, settlementLines, transfers, paidSurcharges] = await Promise.all([
      this.prisma.assignment.findMany({
        where: {
          carrierCompanyId: companyId,
          createdAt: dateFilter,
        },
        include: {
          job: {
            select: {
              id: true,
              title: true,
              estimateIncGstCents: true,
              status: true,
            },
          },
          proposal: {
            select: {
              amountIncGstCents: true,
              carrierNetIncGstCents: true,
              lockedCarrierPercent: true,
            },
          },
          trip: {
            select: {
              id: true,
              status: true,
              completedAt: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),

      this.prisma.settlementLine.findMany({
        where: {
          recipientType: SettlementRecipientType.CARRIER,
          status: { not: SettlementLineStatus.VOID },
          createdAt: dateFilter,
          job: {
            assignment: { carrierCompanyId: companyId },
          },
        },
        include: {
          job: { select: { id: true, title: true } },
        },
      }),

      this.prisma.paymentEvent.findMany({
        where: {
          type: PaymentEventType.TRANSFER,
          createdAt: dateFilter,
          metadata: {
            path: ['companyId'],
            equals: companyId,
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),

      this.prisma.surcharge.findMany({
        where: {
          status: SurchargeStatus.PAID,
          createdAt: dateFilter,
          job: {
            assignment: { carrierCompanyId: companyId },
          },
        },
        select: {
          jobId: true,
          amountIncGstCents: true,
        },
      }),
    ]);

    let totalEarnedCents = 0;
    let clearingCents = 0;
    let paidOutCents = 0;

    for (const l of settlementLines) {
      totalEarnedCents += l.amountCents;
      if (l.status === SettlementLineStatus.PAID) {
        paidOutCents += l.amountCents;
      } else {
        clearingCents += l.amountCents;
      }
    }

    const completedTripsCount = assignments.filter((a) => a.trip?.status === TripStatus.COMPLETED).length;
    const activeAssignments = assignments.filter(
      (a) => a.trip && a.trip.status !== TripStatus.COMPLETED && a.trip.status !== TripStatus.CANCELLED,
    );
    const activeTripsCount = activeAssignments.length;

    const [clearingDays, effectiveGstPercent] = await Promise.all([
      this.getCarrierClearingDays(),
      this.getEffectiveGstPercent(),
    ]);
    // Resolve this carrier's effective split (national + per-carrier uplift, e.g. 80/20).
    let carrierPercent = 70;
    if (this.revenueSplit) {
      if (typeof this.revenueSplit.resolvePercents === 'function') {
        const resolved = await this.revenueSplit.resolvePercents({
          referredByAdminUserId: null,
          carrierCompanyId: companyId,
          at: new Date(),
        });
        carrierPercent = resolved?.percents?.carrierPercent ?? 70;
      } else {
        const revenueSettings = await this.revenueSplit.getSettings();
        carrierPercent = revenueSettings?.effective.percents.carrierPercent ?? 70;
      }
    }

    const lockedCarrierPctByJobId = new Map<string, number>();
    for (const a of assignments) {
      const pct = (a.proposal as { lockedCarrierPercent?: number | null } | null)?.lockedCarrierPercent;
      if (a.job?.id && pct != null && pct > 0) {
        lockedCarrierPctByJobId.set(a.job.id, pct);
      }
    }

    const paidSurchargesByJobId = new Map<string, number>();
    let surchargesEarnedCents = 0;
    for (const s of paidSurcharges ?? []) {
      const pctForJob = (s.jobId ? lockedCarrierPctByJobId.get(s.jobId) : null) ?? carrierPercent;
      const carrierShare = Math.round((s.amountIncGstCents * pctForJob) / 100);
      surchargesEarnedCents += carrierShare;
      if (s.jobId) {
        paidSurchargesByJobId.set(
          s.jobId,
          (paidSurchargesByJobId.get(s.jobId) ?? 0) + carrierShare,
        );
      }
    }

    /** Prefer settlement/agreed bid — never recompute ledger from sender estimate alone. */
    const carrierLinesByJobId = new Map<
      string,
      Array<(typeof settlementLines)[number]>
    >();
    for (const line of settlementLines) {
      if (!line.jobId) continue;
      const list = carrierLinesByJobId.get(line.jobId) ?? [];
      list.push(line);
      carrierLinesByJobId.set(line.jobId, list);
    }

    const inProgressCents = activeAssignments.reduce((sum, a) => {
      const lines = carrierLinesByJobId.get(a.job.id) ?? [];
      const fromLines = lines.reduce((acc, l) => acc + l.amountCents, 0);
      if (fromLines > 0) return sum + fromLines;
      const lockedNet = (a.proposal as { carrierNetIncGstCents?: number | null } | null)?.carrierNetIncGstCents;
      if (lockedNet != null && lockedNet > 0) return sum + lockedNet;
      const pct =
        (a.proposal as { lockedCarrierPercent?: number | null } | null)?.lockedCarrierPercent ??
        carrierPercent;
      const agreedGross = a.proposal?.amountIncGstCents ?? a.job.estimateIncGstCents ?? 0;
      return sum + Math.round((agreedGross * pct) / 100);
    }, 0);

    const tripLedger = assignments
      .filter(
        (a) =>
          a.trip?.status === TripStatus.COMPLETED ||
          carrierLinesByJobId.has(a.job.id),
      )
      .map((a) => {
        const lines = carrierLinesByJobId.get(a.job.id) ?? [];
        const netFromSettlement = lines.reduce((sum, l) => sum + l.amountCents, 0);
        const lockedNet =
          (a.proposal as { carrierNetIncGstCents?: number | null } | null)?.carrierNetIncGstCents ??
          null;
        const pct =
          (a.proposal as { lockedCarrierPercent?: number | null } | null)?.lockedCarrierPercent ??
          carrierPercent;
        const agreedGross =
          a.proposal?.amountIncGstCents ?? a.job.estimateIncGstCents ?? 0;
        const gross =
          agreedGross > 0
            ? agreedGross
            : pct > 0 && netFromSettlement > 0
              ? Math.round((netFromSettlement * 100) / pct)
              : 0;
        const net =
          netFromSettlement > 0
            ? netFromSettlement
            : lockedNet != null && lockedNet > 0
              ? lockedNet
              : Math.round((gross * pct) / 100);
        const allPaid =
          lines.length > 0 &&
          lines.every((l) => l.status === SettlementLineStatus.PAID);
        return {
          tripId: a.trip?.id || a.id,
          jobId: a.job.id,
          jobTitle: a.job.title || 'Shipment',
          completedAt: a.trip?.completedAt
            ? a.trip.completedAt.toISOString()
            : null,
          grossFareCents: gross,
          carrierNetCents: net,
          surchargesCents: paidSurchargesByJobId.get(a.job.id) ?? 0,
          status: allPaid ? ('PAID' as const) : ('ACCRUED' as const),
        };
      });

    return {
      companyName: user?.company?.tradingName || user?.company?.legalName || 'Carrier',
      payoutsEnabled: Boolean(user?.company?.stripeConnectPayoutsEnabled),
      carrierPercent,
      clearingDays,
      gstPercent: effectiveGstPercent,
      gstRegistered: user?.company?.gstRegistered !== false,
      summary: {
        totalEarnedCents,
        clearingCents,
        paidOutCents,
        inProgressCents,
        surchargesEarnedCents,
        completedTripsCount,
        activeTripsCount,
      },
      recentTransfers: transfers.map((t) => ({
        id: t.id,
        amountCents: t.amountIncGstCents,
        status: t.status,
        stripeTransferId: t.stripeTransferId,
        createdAt: t.createdAt.toISOString(),
      })),
      tripLedger,
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 4. SENDER FREIGHT SPEND & INVOICES
  // ───────────────────────────────────────────────────────────────────────────

  async getSenderFinance(actor: AuthenticatedPrincipal, query: FinanceQuery) {
    this.ensureDatabase();
    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      include: {
        company: {
          select: {
            id: true,
            legalName: true,
            tradingName: true,
            gstRegistered: true,
          },
        },
      },
    });

    const companyId = user?.companyId || query.companyId;
    if (!companyId) {
      throw new BadRequestException('Sender company could not be resolved');
    }

    const { startDate, endDate } = parseDateRange(query);
    const dateFilter = startDate ? { gte: startDate, lte: endDate } : { lte: endDate };

    const [jobs, surcharges] = await Promise.all([
      this.prisma.job.findMany({
        where: {
          senderCompanyId: companyId,
          createdAt: dateFilter,
        },
        include: {
          paymentEvents: {
            where: { type: PaymentEventType.CHARGE },
            select: {
              id: true,
              type: true,
              status: true,
              amountIncGstCents: true,
              stripePaymentIntentId: true,
              createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
          },
          assignment: {
            select: {
              status: true,
              proposal: { select: { amountIncGstCents: true } },
              trip: {
                select: {
                  id: true,
                  taxInvoiceStorageKey: true,
                  podStorageKey: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),

      this.prisma.surcharge.findMany({
        where: {
          job: { senderCompanyId: companyId },
          createdAt: dateFilter,
        },
        select: {
          id: true,
          jobId: true,
          kind: true,
          status: true,
          amountIncGstCents: true,
        },
      }),
    ]);

    const paidSurchargeByJobId = new Map<string, number>();
    let surchargesSpendCents = 0;
    let massCents = 0;
    let waitingCents = 0;
    let pendingSurchargesCents = 0;

    for (const s of surcharges) {
      if (s.status === SurchargeStatus.PAID) {
        surchargesSpendCents += s.amountIncGstCents;
        if (s.kind === SurchargeKind.MASS) massCents += s.amountIncGstCents;
        else waitingCents += s.amountIncGstCents;
        if (s.jobId) {
          paidSurchargeByJobId.set(
            s.jobId,
            (paidSurchargeByJobId.get(s.jobId) ?? 0) + s.amountIncGstCents,
          );
        }
      } else if (s.status === SurchargeStatus.PENDING_PAYMENT) {
        pendingSurchargesCents += s.amountIncGstCents;
      }
    }

    let totalSpendIncGstCents = 0;
    let inEscrowCents = 0;

    const resolveSenderJobFareCents = (j: (typeof jobs)[number]) => {
      const fareCharge = pickPrimaryFarePaymentEvent(j.paymentEvents);
      if (
        fareCharge?.status === PaymentEventStatus.SUCCEEDED &&
        fareCharge.amountIncGstCents > 0
      ) {
        return fareCharge.amountIncGstCents;
      }
      const agreed = j.assignment?.proposal?.amountIncGstCents;
      if (agreed && agreed > 0) return agreed;
      return j.estimateIncGstCents || 0;
    };

    for (const j of jobs) {
      const fareCharge = pickPrimaryFarePaymentEvent(j.paymentEvents);
      const succeededChargeCents =
        fareCharge?.status === PaymentEventStatus.SUCCEEDED &&
        fareCharge.amountIncGstCents > 0
          ? fareCharge.amountIncGstCents
          : 0;
      const refundedCents = (j.paymentEvents ?? [])
        .filter(
          (ev) =>
            ev.type === PaymentEventType.REFUND &&
            ev.status === PaymentEventStatus.SUCCEEDED,
        )
        .reduce((sum, ev) => sum + (ev.amountIncGstCents || 0), 0);
      const netFarePaidCents = Math.max(0, succeededChargeCents - refundedCents);
      if (netFarePaidCents <= 0) {
        continue;
      }
      totalSpendIncGstCents += netFarePaidCents;
      if (
        j.status !== 'COMPLETED' &&
        j.status !== 'CANCELLED' &&
        j.status !== 'DRAFT'
      ) {
        inEscrowCents += netFarePaidCents;
      }
    }

    // Include paid surcharges (e.g. mass / waiting) in total gross spend.
    totalSpendIncGstCents += surchargesSpendCents;

    const effectiveGstPercent = await this.getEffectiveGstPercent();
    const spendSplit = splitIncGst(totalSpendIncGstCents, effectiveGstPercent);
    const totalSpendExGstCents = spendSplit.amountExGstCents;
    const totalGstCents = spendSplit.amountGstCents;

    const jobSpendHistory = jobs.map((j) => {
      const fareCharge = pickPrimaryFarePaymentEvent(j.paymentEvents);
      const baseFareIncGstCents = resolveSenderJobFareCents(j);
      const surchargesIncGstCents = paidSurchargeByJobId.get(j.id) ?? 0;
      const succeeded =
        fareCharge?.status === PaymentEventStatus.SUCCEEDED
          ? fareCharge.amountIncGstCents
          : 0;
      const refundedCents = (j.paymentEvents ?? [])
        .filter(
          (ev) =>
            ev.type === PaymentEventType.REFUND &&
            ev.status === PaymentEventStatus.SUCCEEDED,
        )
        .reduce((sum, ev) => sum + (ev.amountIncGstCents || 0), 0);
      const netPaidCents = Math.max(0, succeeded - refundedCents);
      return {
        jobId: j.id,
        jobRefCode: j.refCode ?? null,
        jobTitle: j.title || 'Shipment',
        poReference: j.poReference ?? null,
        createdAt: j.createdAt.toISOString(),
        status: j.status,
        baseFareIncGstCents,
        surchargesIncGstCents,
        totalPaidCents: netPaidCents + surchargesIncGstCents,
        paymentStatus:
          refundedCents > 0 && netPaidCents === 0
            ? 'REFUNDED'
            : fareCharge?.status || 'PENDING',
        tripId: j.assignment?.trip?.id ?? null,
        hasTaxInvoice: Boolean(j.assignment?.trip?.taxInvoiceStorageKey),
        hasPod: Boolean(j.assignment?.trip?.podStorageKey),
      };
    });

    return {
      companyName: user?.company?.tradingName || user?.company?.legalName || 'Sender',
      gstRegistered: Boolean(user?.company?.gstRegistered),
      gstPercent: effectiveGstPercent,
      summary: {
        totalSpendIncGstCents,
        totalSpendExGstCents,
        totalGstCents,
        surchargesSpendCents,
        inEscrowCents,
        completedJobsCount: jobs.filter((j) => j.status === 'COMPLETED').length,
        activeJobsCount: jobs.filter((j) => j.status !== 'COMPLETED' && j.status !== 'CANCELLED').length,
      },
      surchargesBreakdown: {
        massCents,
        waitingCents,
        pendingCents: pendingSurchargesCents,
      },
      jobSpendHistory,
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 5. PERIOD-FILTERED LEDGER CSV EXPORT (role-scoped)
  // ───────────────────────────────────────────────────────────────────────────

  private assertExportRowBudget(count: number) {
    if (count > FINANCE_EXPORT_ROW_LIMIT) {
      throw new BadRequestException({
        message: `Export exceeds ${FINANCE_EXPORT_ROW_LIMIT} rows. Narrow the date range and try again.`,
        code: 'FINANCE_EXPORT_TOO_LARGE',
        rowCount: count,
        limit: FINANCE_EXPORT_ROW_LIMIT,
      });
    }
  }

  private async auditFinanceExport(
    actor: AuthenticatedPrincipal,
    roleKey: string,
    query: FinanceQuery,
    rowCount: number,
  ) {
    await this.audit.recordPlatform({
      action: AuditAction.FINANCE_LEDGER_EXPORTED,
      actorAdminId: actor.kind === 'admin' ? actor.id : undefined,
      actorUserId: actor.kind === 'user' ? actor.id : undefined,
      entityType: 'FinanceExport',
      entityId: roleKey,
      metadata: {
        role: roleKey,
        period: query.period ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
        rowCount,
      },
    });
  }

  async exportSuperFinanceCsv(
    actor: AuthenticatedPrincipal,
    query: FinanceQuery,
  ): Promise<{ csv: string; filename: string }> {
    this.ensureDatabase();
    if (actor.kind !== 'admin' || actor.role !== AdminRole.SUPER_ADMIN) {
      throw new ForbiddenException('Super Admin required');
    }

    const range = parseDateRange(query);
    const dateFilter = range.startDate
      ? { gte: range.startDate, lte: range.endDate }
      : { lte: range.endDate };

    const [settlementLines, surcharges, paymentEvents, companies] = await Promise.all([
      this.prisma.settlementLine.findMany({
        where: {
          createdAt: dateFilter,
          status: { not: SettlementLineStatus.VOID },
        },
        include: {
          job: {
            select: {
              id: true,
              title: true,
              senderCompanyId: true,
              assignment: { select: { carrierCompanyId: true } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
        take: FINANCE_EXPORT_ROW_LIMIT + 1,
      }),
      this.prisma.surcharge.findMany({
        where: { createdAt: dateFilter },
        include: {
          job: { select: { id: true, title: true, senderCompanyId: true } },
        },
        orderBy: { createdAt: 'asc' },
        take: FINANCE_EXPORT_ROW_LIMIT + 1,
      }),
      this.prisma.paymentEvent.findMany({
        where: { createdAt: dateFilter },
        include: {
          job: { select: { id: true, title: true, senderCompanyId: true } },
        },
        orderBy: { createdAt: 'asc' },
        take: FINANCE_EXPORT_ROW_LIMIT + 1,
      }),
      this.prisma.company.findMany({
        select: { id: true, legalName: true, tradingName: true },
      }),
    ]);

    this.assertExportRowBudget(
      settlementLines.length + surcharges.length + paymentEvents.length,
    );

    const companyMap = new Map(
      companies.map((c) => [c.id, c.tradingName || c.legalName || c.id]),
    );

    const effectiveGstPercent = await this.getEffectiveGstPercent();
    const rows: FinanceLedgerRow[] = [];

    for (const line of settlementLines) {
      const amounts = splitIncGstCents(line.amountCents, effectiveGstPercent);
      const carrierId = line.job?.assignment?.carrierCompanyId;
      const senderId = line.job?.senderCompanyId;
      const companyName =
        line.recipientType === SettlementRecipientType.CARRIER && carrierId
          ? companyMap.get(carrierId) ?? ''
          : senderId
            ? companyMap.get(senderId) ?? ''
            : '';
      rows.push({
        date: line.createdAt.toISOString(),
        jobId: line.jobId ?? line.job?.id ?? '',
        jobTitle: line.job?.title ?? '',
        entryType: 'SETTLEMENT_LINE',
        recipientType: line.recipientType,
        companyName,
        ...amounts,
        currency: line.currency || 'AUD',
        status: line.status,
        stripeRef: '',
        notes: line.sharePercent != null ? `sharePercent=${line.sharePercent}` : '',
      });
    }

    for (const s of surcharges) {
      rows.push({
        date: s.createdAt.toISOString(),
        jobId: s.jobId ?? s.job?.id ?? '',
        jobTitle: s.job?.title ?? '',
        entryType: 'SURCHARGE',
        recipientType: s.kind,
        companyName: s.job?.senderCompanyId
          ? companyMap.get(s.job.senderCompanyId) ?? ''
          : '',
        amountExGstCents: s.amountExGstCents,
        gstCents: s.amountGstCents,
        amountIncGstCents: s.amountIncGstCents,
        currency: s.currency || 'AUD',
        status: s.status,
        stripeRef: '',
        notes: '',
      });
    }

    for (const pe of paymentEvents) {
      rows.push({
        date: pe.createdAt.toISOString(),
        jobId: pe.jobId ?? pe.job?.id ?? '',
        jobTitle: pe.job?.title ?? '',
        entryType: 'PAYMENT_EVENT',
        recipientType: pe.type,
        companyName: pe.job?.senderCompanyId
          ? companyMap.get(pe.job.senderCompanyId) ?? ''
          : '',
        amountExGstCents: pe.amountExGstCents,
        gstCents: pe.amountGstCents,
        amountIncGstCents: pe.amountIncGstCents,
        currency: pe.currency || 'AUD',
        status: pe.status,
        stripeRef: pe.stripePaymentIntentId || pe.stripeTransferId || '',
        notes: '',
      });
    }

    rows.sort((a, b) => a.date.localeCompare(b.date));
    await this.auditFinanceExport(actor, 'super', query, rows.length);
    return {
      csv: ledgerRowsToCsv(rows),
      filename: formatExportFilename('super', query, range),
    };
  }

  async exportPartnerFinanceCsv(
    actor: AuthenticatedPrincipal,
    query: FinanceQuery,
  ): Promise<{ csv: string; filename: string }> {
    this.ensureDatabase();
    if (actor.kind !== 'admin') {
      throw new ForbiddenException('Admin user required');
    }
    const isState = actor.role === AdminRole.STATE_MASTER;
    const isLocal = actor.role === AdminRole.LOCAL_BDE;
    const isSuper = actor.role === AdminRole.SUPER_ADMIN;
    if (!isState && !isLocal && !isSuper) {
      throw new ForbiddenException('Partner admin role required');
    }

    const range = parseDateRange(query);
    const dateFilter = range.startDate
      ? { gte: range.startDate, lte: range.endDate }
      : { lte: range.endDate };

    const adminUser = await this.prisma.adminUser.findUnique({
      where: { id: actor.id },
      include: {
        scopes: { include: { region: true, localTerritory: true } },
      },
    });
    if (!adminUser && !isSuper) {
      throw new NotFoundException('Admin user not found');
    }

    const regionIds =
      adminUser?.scopes.map((s) => s.regionId).filter((id): id is string => Boolean(id)) ??
      [];
    const territoryIds =
      adminUser?.scopes
        .map((s) => s.localTerritoryId)
        .filter((id): id is string => Boolean(id)) ?? [];

    const lines = await this.prisma.settlementLine.findMany({
      where: {
        createdAt: dateFilter,
        status: { not: SettlementLineStatus.VOID },
        ...(isSuper
          ? {
              recipientType: {
                in: [
                  SettlementRecipientType.STATE_MASTER,
                  SettlementRecipientType.LOCAL_BDE,
                ],
              },
            }
          : {
              OR: [
                { adminUserId: actor.id },
                ...(isState && regionIds.length
                  ? [
                      {
                        regionId: { in: regionIds },
                        recipientType: SettlementRecipientType.STATE_MASTER,
                      },
                    ]
                  : []),
                ...(isLocal && territoryIds.length
                  ? [
                      {
                        territoryId: { in: territoryIds },
                        recipientType: SettlementRecipientType.LOCAL_BDE,
                      },
                    ]
                  : []),
              ],
            }),
      },
      include: {
        job: { select: { id: true, title: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: FINANCE_EXPORT_ROW_LIMIT + 1,
    });

    this.assertExportRowBudget(lines.length);

    const effectiveGstPercent = await this.getEffectiveGstPercent();
    const rows: FinanceLedgerRow[] = lines.map((line) => {
      const amounts = splitIncGstCents(line.amountCents, effectiveGstPercent);
      return {
        date: line.createdAt.toISOString(),
        jobId: line.jobId ?? line.job?.id ?? '',
        jobTitle: line.job?.title ?? '',
        entryType: 'SETTLEMENT_LINE' as const,
        recipientType: line.recipientType,
        companyName: '',
        ...amounts,
        currency: line.currency || 'AUD',
        status: line.status,
        stripeRef: '',
        notes: line.sharePercent != null ? `sharePercent=${line.sharePercent}` : '',
      };
    });

    await this.auditFinanceExport(actor, 'partner', query, rows.length);
    return {
      csv: ledgerRowsToCsv(rows),
      filename: formatExportFilename('partner', query, range),
    };
  }

  async exportCarrierFinanceCsv(
    actor: AuthenticatedPrincipal,
    query: FinanceQuery,
  ): Promise<{ csv: string; filename: string }> {
    this.ensureDatabase();

    let companyId = query.companyId;
    if (actor.kind === 'user') {
      const user = await this.prisma.user.findUnique({
        where: { id: actor.id },
        select: { companyId: true },
      });
      companyId = user?.companyId ?? undefined;
    } else if (actor.role !== AdminRole.SUPER_ADMIN) {
      throw new ForbiddenException('Carrier or Super Admin required');
    }
    if (!companyId) {
      throw new BadRequestException('Carrier company could not be resolved');
    }

    const range = parseDateRange(query);
    const dateFilter = range.startDate
      ? { gte: range.startDate, lte: range.endDate }
      : { lte: range.endDate };

    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: { legalName: true, tradingName: true, gstRegistered: true },
    });
    const companyName = company?.tradingName || company?.legalName || companyId;

    const [settlementLines, transfers] = await Promise.all([
      this.prisma.settlementLine.findMany({
        where: {
          recipientType: SettlementRecipientType.CARRIER,
          createdAt: dateFilter,
          status: { not: SettlementLineStatus.VOID },
          job: { assignment: { carrierCompanyId: companyId } },
        },
        include: { job: { select: { id: true, title: true } } },
        orderBy: { createdAt: 'asc' },
        take: FINANCE_EXPORT_ROW_LIMIT + 1,
      }),
      this.prisma.paymentEvent.findMany({
        where: {
          type: PaymentEventType.TRANSFER,
          createdAt: dateFilter,
          metadata: { path: ['companyId'], equals: companyId },
        },
        include: { job: { select: { id: true, title: true } } },
        orderBy: { createdAt: 'asc' },
        take: FINANCE_EXPORT_ROW_LIMIT + 1,
      }),
    ]);

    this.assertExportRowBudget(settlementLines.length + transfers.length);

    const effectiveGstPercent = await this.getEffectiveGstPercent();
    const carrierGstRate = company?.gstRegistered === false ? 0 : effectiveGstPercent;
    const rows: FinanceLedgerRow[] = [];
    for (const line of settlementLines) {
      const amounts = splitIncGstCents(line.amountCents, carrierGstRate);
      rows.push({
        date: line.createdAt.toISOString(),
        jobId: line.jobId ?? line.job?.id ?? '',
        jobTitle: line.job?.title ?? '',
        entryType: 'SETTLEMENT_LINE',
        recipientType: line.recipientType,
        companyName,
        ...amounts,
        currency: line.currency || 'AUD',
        status: line.status,
        stripeRef: '',
        notes: line.sharePercent != null ? `sharePercent=${line.sharePercent}` : '',
      });
    }
    for (const pe of transfers) {
      rows.push({
        date: pe.createdAt.toISOString(),
        jobId: pe.jobId ?? pe.job?.id ?? '',
        jobTitle: pe.job?.title ?? '',
        entryType: 'PAYMENT_EVENT',
        recipientType: pe.type,
        companyName,
        amountExGstCents: pe.amountExGstCents,
        gstCents: pe.amountGstCents,
        amountIncGstCents: pe.amountIncGstCents,
        currency: pe.currency || 'AUD',
        status: pe.status,
        stripeRef: pe.stripeTransferId || pe.stripePaymentIntentId || '',
        notes: '',
      });
    }
    rows.sort((a, b) => a.date.localeCompare(b.date));

    await this.auditFinanceExport(actor, 'carrier', query, rows.length);
    return {
      csv: ledgerRowsToCsv(rows),
      filename: formatExportFilename('carrier', query, range),
    };
  }

  async exportSenderFinanceCsv(
    actor: AuthenticatedPrincipal,
    query: FinanceQuery,
  ): Promise<{ csv: string; filename: string }> {
    this.ensureDatabase();

    let companyId = query.companyId;
    if (actor.kind === 'user') {
      const user = await this.prisma.user.findUnique({
        where: { id: actor.id },
        select: { companyId: true },
      });
      companyId = user?.companyId ?? undefined;
    } else if (actor.role !== AdminRole.SUPER_ADMIN) {
      throw new ForbiddenException('Sender or Super Admin required');
    }
    if (!companyId) {
      throw new BadRequestException('Sender company could not be resolved');
    }

    const range = parseDateRange(query);
    const dateFilter = range.startDate
      ? { gte: range.startDate, lte: range.endDate }
      : { lte: range.endDate };

    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: { legalName: true, tradingName: true, gstRegistered: true },
    });
    const companyName = company?.tradingName || company?.legalName || companyId;

    const [charges, surcharges] = await Promise.all([
      this.prisma.paymentEvent.findMany({
        where: {
          type: PaymentEventType.CHARGE,
          createdAt: dateFilter,
          job: { senderCompanyId: companyId },
        },
        include: { job: { select: { id: true, title: true } } },
        orderBy: { createdAt: 'asc' },
        take: FINANCE_EXPORT_ROW_LIMIT + 1,
      }),
      this.prisma.surcharge.findMany({
        where: {
          createdAt: dateFilter,
          job: { senderCompanyId: companyId },
        },
        include: { job: { select: { id: true, title: true } } },
        orderBy: { createdAt: 'asc' },
        take: FINANCE_EXPORT_ROW_LIMIT + 1,
      }),
    ]);

    this.assertExportRowBudget(charges.length + surcharges.length);

    const rows: FinanceLedgerRow[] = [];
    for (const pe of charges) {
      rows.push({
        date: pe.createdAt.toISOString(),
        jobId: pe.jobId ?? pe.job?.id ?? '',
        jobTitle: pe.job?.title ?? '',
        entryType: 'PAYMENT_EVENT',
        recipientType: pe.type,
        companyName,
        amountExGstCents: pe.amountExGstCents,
        gstCents: pe.amountGstCents,
        amountIncGstCents: pe.amountIncGstCents,
        currency: pe.currency || 'AUD',
        status: pe.status,
        stripeRef: pe.stripePaymentIntentId || '',
        notes: '',
      });
    }
    for (const s of surcharges) {
      rows.push({
        date: s.createdAt.toISOString(),
        jobId: s.jobId ?? s.job?.id ?? '',
        jobTitle: s.job?.title ?? '',
        entryType: 'SURCHARGE',
        recipientType: s.kind,
        companyName,
        amountExGstCents: s.amountExGstCents,
        gstCents: s.amountGstCents,
        amountIncGstCents: s.amountIncGstCents,
        currency: s.currency || 'AUD',
        status: s.status,
        stripeRef: '',
        notes: '',
      });
    }
    rows.sort((a, b) => a.date.localeCompare(b.date));

    await this.auditFinanceExport(actor, 'sender', query, rows.length);
    return {
      csv: ledgerRowsToCsv(rows),
      filename: formatExportFilename('sender', query, range),
    };
  }
}
