import { Injectable, Optional } from '@nestjs/common';
import {
  AssignmentStatus,
  FleetPlusTier,
  SettlementLineStatus,
  SettlementRecipientType,
  TripStatus,
  VehicleCostKind,
  VehicleStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { RevenueSplitService } from '../settlements/revenue-split.service';
import { FleetPlusService } from './fleet-plus.service';

const MARGIN_FLAG_PCT = 15;
const IDLE_FLAG_PCT = 40;
/** Legacy fallback carrier share when neither settlement lines, proposal snapshot, nor policy is available. */
const DEFAULT_CARRIER_NET_SHARE = 0.7;

function dec(n: { toNumber?: () => number } | number | null | undefined): number {
  if (n == null) return 0;
  if (typeof n === 'number') return n;
  if (typeof n.toNumber === 'function') return n.toNumber();
  return Number(n);
}

export type VehicleProfitRow = {
  vehicleId: string;
  registration: string | null;
  label: string | null;
  status: VehicleStatus;
  revenueNetAud: number;
  fuelAud: number;
  wagesAud: number;
  tollsAud: number;
  maintenanceAud: number;
  depreciationAud: number;
  otherCostsAud: number;
  totalCostsAud: number;
  distanceKm: number;
  fuelLiters: number;
  costPerKmAud: number | null;
  fuelLitersPer100Km: number | null;
  profitAud: number;
  lossAud: number;
  marginPct: number | null;
  idlePct: number;
  flaggedLoss: boolean;
  flaggedLowMargin: boolean;
  flaggedHighIdle: boolean;
  maintenanceCause: string | null;
};

@Injectable()
export class FleetProfitService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fleetPlus: FleetPlusService,
    @Optional() private readonly revenueSplit?: RevenueSplitService,
  ) {}

  /**
   * ProfitTrip = CarrierNet − [Fuel + Wages + Tolls + (MaintRate × Distance)]
   * Enterprise: − dailyDepreciation allocated over window.
   */
  calculateTripProfit(input: {
    grossFareAud: number;
    /** Exact carrier net revenue AUD when known from settlement lines or locked proposal snapshot. */
    netAud?: number;
    /** Dynamic carrier share ratio (e.g. 0.80 for 80/20); defaults to 0.70 when omitted. */
    carrierNetShare?: number;
    fuelAud: number;
    wagesAud: number;
    tollsAud: number;
    maintenanceRatePerKm: number;
    distanceKm: number;
    depreciationAud?: number;
  }): { netAud: number; costsAud: number; profitAud: number; marginPct: number | null } {
    const share =
      input.carrierNetShare != null && Number.isFinite(input.carrierNetShare)
        ? input.carrierNetShare
        : DEFAULT_CARRIER_NET_SHARE;
    const netAud =
      input.netAud != null && Number.isFinite(input.netAud)
        ? input.netAud
        : input.grossFareAud * share;
    const maint = input.maintenanceRatePerKm * input.distanceKm;
    const costsAud =
      input.fuelAud + input.wagesAud + input.tollsAud + maint + (input.depreciationAud ?? 0);
    const profitAud = netAud - costsAud;
    const marginPct = netAud > 0 ? (profitAud / netAud) * 100 : null;
    return { netAud, costsAud, profitAud, marginPct };
  }

  async getAnalytics(
    principal: AuthenticatedPrincipal,
    opts?: { from?: string; to?: string },
  ): Promise<{
    entitled: boolean;
    tier: FleetPlusTier | null;
    window: { from: string; to: string };
    summary: {
      vehicleCount: number;
      flaggedCount: number;
      profitableVehicleCount: number;
      lossVehicleCount: number;
      totalRevenueNetAud: number;
      totalCostsAud: number;
      totalProfitAud: number;
      totalLossAud: number;
      avgUtilisationPct: number;
    };
    vehicles: VehicleProfitRow[];
  }> {
    const fp = await this.fleetPlus.getFleetPlus(principal);
    await this.fleetPlus.assertFleetPlus(fp.companyId);
    const companyId = fp.companyId;
    const to = opts?.to ? new Date(opts.to) : new Date();
    const from = opts?.from
      ? new Date(opts.from)
      : new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);
    const windowMs = Math.max(to.getTime() - from.getTime(), 1);

    const vehicles = await this.prisma.vehicle.findMany({
      where: {
        companyId,
        status: { notIn: [VehicleStatus.DRAFT, VehicleStatus.RETIRED] },
      },
      orderBy: { registration: 'asc' },
    });

    const isEnterprise = fp.tier === FleetPlusTier.ENTERPRISE;
    // Resolve this carrier's effective split dynamically (national + CompanyRevenueUplift).
    let dynamicCarrierShare = DEFAULT_CARRIER_NET_SHARE;
    if (this.revenueSplit && typeof this.revenueSplit.resolvePercents === 'function') {
      try {
        const resolved = await this.revenueSplit.resolvePercents({
          referredByAdminUserId: null,
          carrierCompanyId: companyId,
          at: new Date(),
        });
        if (Number.isFinite(resolved?.percents?.carrierPercent) && resolved.percents.carrierPercent > 0) {
          dynamicCarrierShare = resolved.percents.carrierPercent / 100;
        }
      } catch {
        // Fall back to default share when policy cannot be read.
      }
    }

    const rows: VehicleProfitRow[] = [];

    for (const v of vehicles) {
      const assignments = await this.prisma.assignment.findMany({
        where: {
          vehicleId: v.id,
          status: { in: [AssignmentStatus.LOCKED, AssignmentStatus.COMPLETED] },
          createdAt: { gte: from, lte: to },
        },
        include: {
          trip: {
            select: {
              status: true,
              startedAt: true,
              completedAt: true,
              odometerStartKm: true,
              odometerEndKm: true,
            },
          },
          proposal: {
            select: {
              amountIncGstCents: true,
              carrierNetIncGstCents: true,
              lockedCarrierPercent: true,
            },
          },
        },
      });

      const jobIds = assignments
        .map((a) => (a as { jobId?: string | null }).jobId)
        .filter((id): id is string => Boolean(id));
      const settledNetByJobId = new Map<string, number>();
      if (jobIds.length > 0 && typeof this.prisma.settlementLine?.findMany === 'function') {
        const lines = await this.prisma.settlementLine.findMany({
          where: {
            jobId: { in: jobIds },
            recipientType: SettlementRecipientType.CARRIER,
            status: { not: SettlementLineStatus.VOID },
          },
          select: { jobId: true, amountCents: true },
        });
        for (const l of lines) {
          if (!l.jobId) continue;
          settledNetByJobId.set(l.jobId, (settledNetByJobId.get(l.jobId) ?? 0) + l.amountCents);
        }
      }

      let revenueGross = 0;
      let revenueNetAud = 0;
      let distanceKm = 0;
      let busyMs = 0;
      for (const a of assignments) {
        const fareCents = a.proposal?.amountIncGstCents ?? 0;
        revenueGross += fareCents / 100;
        const jobId = (a as { jobId?: string | null }).jobId ?? null;
        const settledCents = jobId ? (settledNetByJobId.get(jobId) ?? 0) : 0;
        const proposalNetCents =
          (a.proposal as { carrierNetIncGstCents?: number | null } | null)?.carrierNetIncGstCents ??
          null;
        const lockedPct =
          (a.proposal as { lockedCarrierPercent?: number | null } | null)?.lockedCarrierPercent ??
          null;
        if (settledCents > 0) {
          revenueNetAud += settledCents / 100;
        } else if (proposalNetCents != null && proposalNetCents > 0) {
          revenueNetAud += proposalNetCents / 100;
        } else {
          const share =
            lockedPct != null && lockedPct > 0 ? lockedPct / 100 : dynamicCarrierShare;
          revenueNetAud += (fareCents / 100) * share;
        }
        const start = a.trip?.odometerStartKm;
        const end = a.trip?.odometerEndKm;
        if (start != null && end != null && end >= start) {
          distanceKm += end - start;
        }
        if (a.trip?.startedAt) {
          const endAt = a.trip.completedAt ?? (a.trip.status === TripStatus.COMPLETED ? to : to);
          busyMs += Math.max(0, endAt.getTime() - a.trip.startedAt.getTime());
        }
      }

      const costs = await this.prisma.vehicleCostEntry.groupBy({
        by: ['kind'],
        where: {
          vehicleId: v.id,
          loggedAt: { gte: from, lte: to },
        },
        _sum: { amountAud: true },
      });
      const fuelLogs = await this.prisma.vehicleFuelLog.aggregate({
        where: { vehicleId: v.id, loggedAt: { gte: from, lte: to } },
        _sum: { amountAud: true, liters: true },
      });

      let fuelAud = dec(fuelLogs._sum.amountAud);
      const fuelLiters = dec(fuelLogs._sum.liters);
      let wagesAud = 0;
      let tollsAud = 0;
      let maintenanceAud = 0;
      let otherCostsAud = 0;
      for (const c of costs) {
        const amt = dec(c._sum.amountAud);
        if (c.kind === VehicleCostKind.FUEL) fuelAud += amt;
        else if (c.kind === VehicleCostKind.WAGE) wagesAud += amt;
        else if (c.kind === VehicleCostKind.TOLL) tollsAud += amt;
        else if (c.kind === VehicleCostKind.MAINTENANCE) maintenanceAud += amt;
        else if (c.kind === VehicleCostKind.OTHER) otherCostsAud += amt;
      }

      const maintRate = dec(v.maintenanceRatePerKm);
      const days = windowMs / (24 * 60 * 60 * 1000);
      let depreciationAud = 0;
      if (isEnterprise && v.purchasePriceAud != null && v.lifecycleMonths && v.lifecycleMonths > 0) {
        const purchase = dec(v.purchasePriceAud);
        const residual = dec(v.residualValueAud);
        const daily = (purchase - residual) / (v.lifecycleMonths * 30);
        depreciationAud = Math.max(0, daily * days);
      }

      const calc = this.calculateTripProfit({
        grossFareAud: revenueGross,
        netAud: revenueNetAud,
        carrierNetShare: dynamicCarrierShare,
        fuelAud,
        wagesAud,
        tollsAud,
        maintenanceRatePerKm: maintRate,
        distanceKm,
        depreciationAud,
      });
      // Include explicit maintenance and other cost entries in profit (on top of rate×distance)
      const totalCostsAud = calc.costsAud + maintenanceAud + otherCostsAud;
      const profitAud = calc.profitAud - maintenanceAud - otherCostsAud;
      const lossAud = profitAud < 0 ? Math.abs(profitAud) : 0;
      const marginPct =
        calc.netAud > 0 ? (profitAud / calc.netAud) * 100 : null;
      const idlePct = Math.max(0, Math.min(100, (1 - busyMs / windowMs) * 100));
      const flaggedLoss = profitAud < 0;
      const flaggedLowMargin = marginPct != null && marginPct < MARGIN_FLAG_PCT;
      const flaggedHighIdle = idlePct > IDLE_FLAG_PCT;

      const costPerKmAud = distanceKm > 0 ? round2(totalCostsAud / distanceKm) : null;
      const fuelLitersPer100Km =
        distanceKm > 0 && fuelLiters > 0 ? round2((fuelLiters / distanceKm) * 100) : null;

      rows.push({
        vehicleId: v.id,
        registration: v.registration,
        label: v.label,
        status: v.status,
        revenueNetAud: round2(calc.netAud),
        fuelAud: round2(fuelAud),
        wagesAud: round2(wagesAud),
        tollsAud: round2(tollsAud),
        maintenanceAud: round2(maintenanceAud + maintRate * distanceKm),
        depreciationAud: round2(depreciationAud),
        otherCostsAud: round2(otherCostsAud),
        totalCostsAud: round2(totalCostsAud),
        distanceKm: round2(distanceKm),
        fuelLiters: round2(fuelLiters),
        costPerKmAud,
        fuelLitersPer100Km,
        profitAud: round2(profitAud),
        lossAud: round2(lossAud),
        marginPct: marginPct == null ? null : round2(marginPct),
        idlePct: round2(idlePct),
        flaggedLoss,
        flaggedLowMargin,
        flaggedHighIdle,
        maintenanceCause: v.maintenanceCause,
      });
    }

    const flaggedCount = rows.filter(
      (r) => r.flaggedLoss || r.flaggedLowMargin || r.flaggedHighIdle,
    ).length;
    const profitableVehicleCount = rows.filter((r) => r.profitAud > 0).length;
    const lossVehicleCount = rows.filter((r) => r.profitAud < 0).length;
    const totalRevenueNetAud = round2(rows.reduce((s, r) => s + r.revenueNetAud, 0));
    const totalCostsAud = round2(rows.reduce((s, r) => s + r.totalCostsAud, 0));
    const totalProfitAud = round2(rows.reduce((s, r) => s + r.profitAud, 0));
    const totalLossAud = round2(rows.reduce((s, r) => s + r.lossAud, 0));
    const avgUtilisationPct =
      rows.length === 0
        ? 0
        : round2(rows.reduce((s, r) => s + (100 - r.idlePct), 0) / rows.length);

    return {
      entitled: fp.entitled,
      tier: fp.tier,
      window: { from: from.toISOString(), to: to.toISOString() },
      summary: {
        vehicleCount: rows.length,
        flaggedCount,
        profitableVehicleCount,
        lossVehicleCount,
        totalRevenueNetAud,
        totalCostsAud,
        totalProfitAud,
        totalLossAud,
        avgUtilisationPct,
      },
      vehicles: rows,
    };
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
