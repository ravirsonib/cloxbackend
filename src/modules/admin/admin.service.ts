import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AdminRole,
  AuditAction,
  LeadType,
  type AdminAuditQuery,
  type AdminBulkLeadInviteInput,
  type AdminCompanyListQuery,
  type AdminCreateLeadInput,
  type AdminDashboardQuery,
  type AdminJobListQuery,
  type AdminLeadExportQuery,
  type AdminLeadListQuery,
  type CreateLeadNoteInput,
  type DisableCompanyInput,
  type PlatformSettingsPatchInput,
  type UpdateLeadInput,
  type VehicleClassCreateInput,
  type VehicleClassDto,
  type VehicleClassUpdateInput,
} from '../../shared/types';
import { DEFAULT_VEHICLE_CLASSES, vehicleClassConfigWriteData } from '../jobs/job-pricing.util';
import {
  buildEstimateBreakdown,
  isEstimateBreakdown,
  resolveClassRates,
  type EstimateBreakdown,
  type LegacyPlatformRateFallback,
} from '../jobs/class-pricing.util';
import { PLATFORM_TIMEZONE } from '../../shared/timezone';
import { effectivePlatformGstPercent, splitIncGst } from '../trips/geofence.util';
import {
  AdminUserStatus,
  AssignmentStatus,
  CompanyStatus,
  CompanyType,
  ComplianceCaseStatus,
  ComplianceDocStatus,
  ComplianceDocType,
  DriverStatus,
  JobStatus,
  Prisma,
  ProposalStatus,
  TripExceptionKind,
  TripExceptionStatus,
  TripStatus,
  UserStatus,
  VehicleMaintenanceCause,
  VehicleStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import {
  DEFAULT_GEOFENCE_POLICY,
  parseGeofencePolicy,
} from '../trips/geofence.util';
import { NotificationsService } from '../notifications/notifications.service';
import {
  applySenderPlatformFee,
  assertNationalPayload,
  CARRIER_PERCENT_FIXED,
  carrierShareOfSettlementGrossCents,
  effectiveCarrierPercent,
  MIN_PLATFORM_PERCENT_DEFAULT,
  REVENUE_SPLIT_POLICY_KEY,
  type RevenueSplitPolicyPayload,
} from '../settlements/revenue-split.types';
import { RevenueSplitService } from '../settlements/revenue-split.service';

const leadListSelect = {
  id: true,
  type: true,
  status: true,
  email: true,
  phone: true,
  companyName: true,
  abn: true,
  state: true,
  territory: true,
  priority: true,
  assigneeId: true,
  locale: true,
  source: true,
  createdAt: true,
  updatedAt: true,
  assignee: {
    select: { id: true, email: true, name: true },
  },
} satisfies Prisma.LeadSelect;

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly revenueSplit?: RevenueSplitService,
  ) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  private buildLeadWhere(query: {
    type?: AdminLeadListQuery['type'];
    status?: AdminLeadListQuery['status'];
    q?: string;
    priority?: boolean;
    from?: string;
    to?: string;
  }): Prisma.LeadWhereInput {
    const where: Prisma.LeadWhereInput = {};

    if (query.type) where.type = query.type;
    if (query.status) where.status = query.status;
    if (query.priority !== undefined) where.priority = query.priority;

    if (query.from || query.to) {
      where.createdAt = {
        ...(query.from ? { gte: new Date(query.from) } : {}),
        ...(query.to ? { lte: new Date(query.to) } : {}),
      };
    }

    if (query.q) {
      where.OR = [
        { email: { contains: query.q, mode: 'insensitive' } },
        { companyName: { contains: query.q, mode: 'insensitive' } },
        { phone: { contains: query.q, mode: 'insensitive' } },
        { abn: { contains: query.q.replace(/\s+/g, ''), mode: 'insensitive' } },
        { state: { contains: query.q, mode: 'insensitive' } },
        { territory: { contains: query.q, mode: 'insensitive' } },
      ];
    }

    return where;
  }

  async getDashboardStats(query?: AdminDashboardQuery) {
    this.ensureDatabase();

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfWeek = new Date(startOfToday);
    startOfWeek.setDate(startOfWeek.getDate() - 6);

    // Determine filter range
    let startDate: Date | undefined;
    let endDate: Date = now;
    const period = query?.period ?? (query?.from ? 'custom' : '30d');

    if (query?.from) {
      startDate = new Date(query.from);
      if (query?.to) {
        endDate = new Date(query.to);
      }
    } else if (period === 'today') {
      startDate = startOfToday;
    } else if (period === 'week') {
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 7);
    } else if (period === 'month') {
      startDate = new Date(now.getFullYear(), now.getMonth(), 1);
    } else if (period === '30d') {
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 30);
    } else if (period === 'year') {
      startDate = new Date(now.getFullYear(), 0, 1);
    } else if (period === 'all') {
      startDate = undefined;
    } else {
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 30);
    }

    const inDateRange = startDate ? { gte: startDate, lte: endDate } : undefined;
    const createdAtFilter = inDateRange ? { createdAt: inDateRange } : {};
    const openedAtFilter = inDateRange ? { openedAt: inDateRange } : {};

    const [
      // Phase 0 compatibility
      totalLeads,
      todayLeads,
      weekLeads,
      byType,
      byStatus,
      recentLeads,
      recentEvents,

      // 1. Senders
      totalSenders,
      activeSenders,
      pendingSenders,
      newSendersInPeriod,

      // 2. Carriers
      totalCarriers,
      activeCarriers,
      pendingCarriers,
      newCarriersInPeriod,

      // 3. Trucks / Vehicles
      totalTrucks,
      activeTrucks,
      pendingTrucks,
      newTrucksInPeriod,
      trucksByClassRaw,
      inTransitTrucksCount,

      // 4. Drivers
      totalDrivers,
      activeDrivers,
      pendingDrivers,
      newDriversInPeriod,
      onTripDriversCount,

      // 5. Receivers & Jobs
      totalJobs,
      jobsInPeriod,
      jobsByStatusRaw,
      jobsAggregate,
      recentJobs,
      recentReceiversRaw,

      // 6. Trips
      totalTrips,
      tripsInPeriod,
      activeTrips,
      completedTrips,
      breakdownTrips,

      // 7. Breakdowns / Trip Exceptions
      totalExceptions,
      exceptionsInPeriod,
      openExceptions,
      resolvedExceptions,
      exceptionsByKindRaw,
      recentExceptionsRaw,

      // 8. Timeline series sources
      timelineJobsRaw,
      timelineTripsRaw,
      timelineExceptionsRaw,
      timelineCompaniesRaw,
    ] = await Promise.all([
      // Leads
      this.prisma.lead.count(),
      this.prisma.lead.count({ where: { createdAt: { gte: startOfToday } } }),
      this.prisma.lead.count({ where: { createdAt: { gte: startOfWeek } } }),
      this.prisma.lead.groupBy({ by: ['type'], _count: { _all: true } }),
      this.prisma.lead.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.lead.findMany({
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: leadListSelect,
      }),
      this.prisma.leadEvent.findMany({
        orderBy: { createdAt: 'desc' },
        take: 10,
        include: {
          actor: { select: { id: true, email: true, name: true } },
          lead: { select: { id: true, type: true, email: true, companyName: true } },
        },
      }),

      // Senders
      this.prisma.company.count({ where: { type: CompanyType.SENDER } }),
      this.prisma.company.count({ where: { type: CompanyType.SENDER, status: CompanyStatus.ACTIVE } }),
      this.prisma.company.count({ where: { type: CompanyType.SENDER, status: CompanyStatus.PENDING_REVIEW } }),
      this.prisma.company.count({ where: { type: CompanyType.SENDER, ...createdAtFilter } }),

      // Carriers
      this.prisma.company.count({ where: { type: CompanyType.CARRIER } }),
      this.prisma.company.count({
        where: {
          type: CompanyType.CARRIER,
          status: { in: [CompanyStatus.ACTIVE, CompanyStatus.BID_ELIGIBLE] },
        },
      }),
      this.prisma.company.count({ where: { type: CompanyType.CARRIER, status: CompanyStatus.PENDING_REVIEW } }),
      this.prisma.company.count({ where: { type: CompanyType.CARRIER, ...createdAtFilter } }),

      // Trucks
      this.prisma.vehicle.count(),
      this.prisma.vehicle.count({ where: { status: VehicleStatus.ACTIVE } }),
      this.prisma.vehicle.count({ where: { status: VehicleStatus.PENDING_REVIEW } }),
      this.prisma.vehicle.count({ where: createdAtFilter }),
      this.prisma.vehicle.groupBy({ by: ['vehicleClass'], _count: { _all: true } }),
      this.prisma.trip.count({
        where: {
          status: { in: [TripStatus.EN_ROUTE_PICKUP, TripStatus.AT_PICKUP, TripStatus.IN_TRANSIT, TripStatus.AT_DROPOFF] },
          assignment: { vehicleId: { not: null } },
        },
      }),

      // Drivers
      this.prisma.driver.count(),
      this.prisma.driver.count({ where: { status: DriverStatus.ACTIVE } }),
      this.prisma.driver.count({ where: { status: DriverStatus.PENDING_REVIEW } }),
      this.prisma.driver.count({ where: createdAtFilter }),
      this.prisma.trip.count({
        where: {
          status: { in: [TripStatus.EN_ROUTE_PICKUP, TripStatus.AT_PICKUP, TripStatus.IN_TRANSIT, TripStatus.AT_DROPOFF] },
          assignment: { driverId: { not: null } },
        },
      }),

      // Jobs
      this.prisma.job.count(),
      this.prisma.job.count({ where: createdAtFilter }),
      this.prisma.job.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.job.aggregate({
        _sum: { estimateIncGstCents: true },
        where: createdAtFilter,
      }),
      this.prisma.job.findMany({
        take: 6,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          title: true,
          status: true,
          pricingModel: true,
          estimateIncGstCents: true,
          receiverName: true,
          createdAt: true,
          senderCompany: { select: { id: true, legalName: true, tradingName: true } },
        },
      }),
      this.prisma.job.findMany({
        where: { receiverName: { not: null } },
        select: { receiverName: true, receiverEmail: true, receiverPhone: true, title: true },
        take: 10,
        orderBy: { createdAt: 'desc' },
      }),

      // Trips
      this.prisma.trip.count(),
      this.prisma.trip.count({ where: createdAtFilter }),
      this.prisma.trip.count({
        where: {
          status: { in: [TripStatus.EN_ROUTE_PICKUP, TripStatus.AT_PICKUP, TripStatus.IN_TRANSIT, TripStatus.AT_DROPOFF] },
        },
      }),
      this.prisma.trip.count({ where: { status: TripStatus.COMPLETED } }),
      this.prisma.trip.count({ where: { status: TripStatus.BREAKDOWN } }),

      // Exceptions & Breakdowns
      this.prisma.tripException.count(),
      this.prisma.tripException.count({ where: openedAtFilter }),
      this.prisma.tripException.count({
        where: {
          status: {
            in: [
              TripExceptionStatus.OPEN,
              TripExceptionStatus.AWAITING_CARRIER,
              TripExceptionStatus.REASSIGN_IN_PROGRESS,
              TripExceptionStatus.AWAITING_SENDER_APPROVAL,
              TripExceptionStatus.ESCALATED,
            ],
          },
        },
      }),
      this.prisma.tripException.count({
        where: {
          status: {
            in: [
              TripExceptionStatus.RESOLVED_REASSIGNED,
              TripExceptionStatus.RESOLVED_CONTINUED,
              TripExceptionStatus.RESOLVED_CANCELLED,
              TripExceptionStatus.RESOLVED_RELISTED,
              TripExceptionStatus.CLOSED,
            ],
          },
        },
      }),
      this.prisma.tripException.groupBy({ by: ['kind'], _count: { _all: true } }),
      this.prisma.tripException.findMany({
        take: 6,
        orderBy: { openedAt: 'desc' },
        select: {
          id: true,
          tripId: true,
          kind: true,
          status: true,
          note: true,
          openedAt: true,
          company: { select: { id: true, legalName: true, tradingName: true } },
        },
      }),

      // Timeline sources
      this.prisma.job.findMany({
        where: inDateRange ? { createdAt: inDateRange } : { createdAt: { gte: new Date(Date.now() - 30 * 86400000) } },
        select: { createdAt: true, estimateIncGstCents: true },
        take: 2000,
      }),
      this.prisma.trip.findMany({
        where: inDateRange ? { createdAt: inDateRange } : { createdAt: { gte: new Date(Date.now() - 30 * 86400000) } },
        select: { createdAt: true },
        take: 2000,
      }),
      this.prisma.tripException.findMany({
        where: inDateRange ? { openedAt: inDateRange } : { openedAt: { gte: new Date(Date.now() - 30 * 86400000) } },
        select: { openedAt: true },
        take: 2000,
      }),
      this.prisma.company.findMany({
        where: inDateRange ? { createdAt: inDateRange } : { createdAt: { gte: new Date(Date.now() - 30 * 86400000) } },
        select: { type: true, createdAt: true },
        take: 2000,
      }),
    ]);

    const typeCounts = Object.fromEntries(
      byType.map((row) => [row.type, row._count._all]),
    ) as Partial<Record<LeadType, number>>;

    // Timeline bucket generation
    const effectiveStart = startDate ?? new Date(now.getTime() - 30 * 86400000);
    const totalMs = Math.max(86400000, endDate.getTime() - effectiveStart.getTime());
    const bucketCount = period === 'today' ? 6 : period === 'week' ? 7 : 8;
    const bucketDurationMs = totalMs / bucketCount;

    const timeline = Array.from({ length: bucketCount }, (_, idx) => {
      const bStart = new Date(effectiveStart.getTime() + idx * bucketDurationMs);
      const bEnd = new Date(effectiveStart.getTime() + (idx + 1) * bucketDurationMs);

      const label =
        period === 'today'
          ? `${bStart.getHours()}:00`
          : period === 'week'
          ? bStart.toLocaleDateString('en-AU', { timeZone: PLATFORM_TIMEZONE, weekday: 'short' })
          : bStart.toLocaleDateString('en-AU', { timeZone: PLATFORM_TIMEZONE, month: 'short', day: 'numeric' });

      let jobs = 0;
      let volumeCents = 0;
      for (const j of timelineJobsRaw) {
        if (j.createdAt >= bStart && j.createdAt < bEnd) {
          jobs++;
          volumeCents += j.estimateIncGstCents ?? 0;
        }
      }

      let trips = 0;
      for (const t of timelineTripsRaw) {
        if (t.createdAt >= bStart && t.createdAt < bEnd) trips++;
      }

      let exceptions = 0;
      for (const e of timelineExceptionsRaw) {
        if (e.openedAt >= bStart && e.openedAt < bEnd) exceptions++;
      }

      let senders = 0;
      let carriers = 0;
      for (const c of timelineCompaniesRaw) {
        if (c.createdAt >= bStart && c.createdAt < bEnd) {
          if (c.type === CompanyType.SENDER) senders++;
          else if (c.type === CompanyType.CARRIER) carriers++;
        }
      }

      return {
        date: bStart.toISOString(),
        label,
        jobs,
        trips,
        exceptions,
        senders,
        carriers,
        volumeCents,
      };
    });

    const exceptionsByKind = {
      breakdown: 0,
      accident: 0,
      traffic: 0,
      driverUnavailable: 0,
      other: 0,
    };
    for (const row of exceptionsByKindRaw) {
      if (row.kind === TripExceptionKind.VEHICLE_BREAKDOWN) exceptionsByKind.breakdown = row._count._all;
      else if (row.kind === TripExceptionKind.ACCIDENT) exceptionsByKind.accident = row._count._all;
      else if (row.kind === TripExceptionKind.TRAFFIC) exceptionsByKind.traffic = row._count._all;
      else if (row.kind === TripExceptionKind.DRIVER_UNAVAILABLE) exceptionsByKind.driverUnavailable = row._count._all;
      else exceptionsByKind.other += row._count._all;
    }

    const jobsByStatus: Record<string, number> = {};
    for (const row of jobsByStatusRaw) {
      jobsByStatus[row.status] = row._count._all;
    }

    const trucksByClass: Record<string, number> = {};
    for (const row of trucksByClassRaw) {
      if (row.vehicleClass) trucksByClass[row.vehicleClass] = row._count._all;
    }

    const uniqueReceiversSet = new Set<string>();
    const recentReceivers: Array<{ name: string | null; email: string | null; phone: string | null; jobTitle?: string | null }> = [];
    for (const r of recentReceiversRaw) {
      const key = r.receiverEmail || r.receiverName || '';
      if (key && !uniqueReceiversSet.has(key)) {
        uniqueReceiversSet.add(key);
        recentReceivers.push({
          name: r.receiverName,
          email: r.receiverEmail,
          phone: r.receiverPhone,
          jobTitle: r.title,
        });
      }
    }

    return {
      period,
      from: startDate?.toISOString(),
      to: endDate.toISOString(),

      // Backward-compatibility
      totals: {
        all: totalLeads,
        today: todayLeads,
        week: weekLeads,
        registrySenders: typeCounts.REGISTRY_SENDER ?? 0,
        registryCarriers: typeCounts.REGISTRY_CARRIER ?? 0,
        eoiStateMasters: typeCounts.EOI_STATE_MASTER ?? 0,
        eoiLocalBdes: typeCounts.EOI_LOCAL_BDE ?? 0,
        investors: typeCounts.INVESTOR ?? 0,
      },
      byStatus: Object.fromEntries(
        byStatus.map((row) => [row.status, row._count._all]),
      ),
      recentLeads,
      recentActivity: recentEvents,

      // Rich Marketplace Analytics
      analytics: {
        senders: {
          total: totalSenders,
          active: activeSenders,
          pending: pendingSenders,
          inPeriod: newSendersInPeriod,
        },
        carriers: {
          total: totalCarriers,
          active: activeCarriers,
          pending: pendingCarriers,
          inPeriod: newCarriersInPeriod,
        },
        trucks: {
          total: totalTrucks,
          active: activeTrucks,
          inTransit: inTransitTrucksCount,
          pending: pendingTrucks,
          inPeriod: newTrucksInPeriod,
          byClass: trucksByClass,
        },
        drivers: {
          total: totalDrivers,
          active: activeDrivers,
          onTrip: onTripDriversCount,
          pending: pendingDrivers,
          inPeriod: newDriversInPeriod,
        },
        receivers: {
          total: uniqueReceiversSet.size,
          inPeriod: recentReceivers.length,
          recent: recentReceivers,
        },
        breakdowns: {
          total: totalExceptions,
          inPeriod: exceptionsInPeriod,
          open: openExceptions,
          resolved: resolvedExceptions,
          byKind: exceptionsByKind,
          recent: recentExceptionsRaw.map((e) => ({
            id: e.id,
            tripId: e.tripId ?? '',
            kind: e.kind,
            status: e.status,
            createdAt: e.openedAt.toISOString(),
            note: e.note,
            companyName: e.company?.tradingName || e.company?.legalName || 'Unknown Carrier',
          })),
        },
        jobs: {
          total: totalJobs,
          inPeriod: jobsInPeriod,
          active: (jobsByStatus[JobStatus.PUBLISHED] ?? 0) + (jobsByStatus[JobStatus.BIDDING] ?? 0),
          assigned: jobsByStatus[JobStatus.ASSIGNED] ?? 0,
          inTransit: jobsByStatus[JobStatus.IN_TRANSIT] ?? 0,
          completed: jobsByStatus[JobStatus.COMPLETED] ?? 0,
          cancelled: jobsByStatus[JobStatus.CANCELLED] ?? 0,
          draft: jobsByStatus[JobStatus.DRAFT] ?? 0,
          totalEstimateCents: jobsAggregate._sum.estimateIncGstCents ?? 0,
          recent: recentJobs.map((j) => ({
            id: j.id,
            title: j.title || 'General Freight',
            status: j.status,
            pricingModel: j.pricingModel,
            estimateIncGstCents: j.estimateIncGstCents ?? 0,
            receiverName: j.receiverName,
            createdAt: j.createdAt.toISOString(),
            companyName: j.senderCompany?.tradingName || j.senderCompany?.legalName || 'Unknown Sender',
          })),
        },
        trips: {
          total: totalTrips,
          inPeriod: tripsInPeriod,
          active: activeTrips,
          completed: completedTrips,
          cancelled: 0,
          breakdown: breakdownTrips,
        },
        timeline,
      },
    };
  }

  async listLeads(query: AdminLeadListQuery) {
    this.ensureDatabase();

    const where = this.buildLeadWhere(query);
    const skip = (query.page - 1) * query.pageSize;

    const [items, total] = await Promise.all([
      this.prisma.lead.findMany({
        where,
        orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: query.pageSize,
        select: leadListSelect,
      }),
      this.prisma.lead.count({ where }),
    ]);

    return {
      items,
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  }

  /**
   * Get full company details including company docs, fleet with vehicle docs, and drivers with driver docs.
   */
  async getCompany(
    id: string,
    admin?: { id: string; role: string },
  ) {
    this.ensureDatabase();

    const company = await this.prisma.company.findUnique({
      where: { id },
      include: {
        homeRegion: { select: { code: true, name: true } },
        referredByAdminUser: {
          select: { id: true, name: true, email: true, role: true },
        },
        users: {
          select: {
            id: true,
            email: true,
            name: true,
            phone: true,
            role: true,
            status: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        },
        complianceDocuments: {
          where: {
            driverId: null,
            vehicleId: null,
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            docType: true,
            status: true,
            originalFilename: true,
            mimeType: true,
            sizeBytes: true,
            expiresAt: true,
            reviewedAt: true,
            reviewNote: true,
            createdAt: true,
          },
        },
        vehicles: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            refCode: true,
            label: true,
            registration: true,
            vehicleClass: true,
            tareKg: true,
            gvmKg: true,
            gcmKg: true,
            status: true,
            disabledAt: true,
            disabledReason: true,
            disabledNote: true,
            createdAt: true,
            complianceDocuments: {
              orderBy: { createdAt: 'desc' },
              select: {
                id: true,
                docType: true,
                status: true,
                originalFilename: true,
                mimeType: true,
                sizeBytes: true,
                expiresAt: true,
                reviewedAt: true,
                reviewNote: true,
                createdAt: true,
              },
            },
          },
        },
        drivers: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            status: true,
            licenceNo: true,
            licenceClass: true,
            licenceExpiry: true,
            reliabilityScore: true,
            disabledAt: true,
            disabledReason: true,
            disabledNote: true,
            createdAt: true,
            user: {
              select: {
                id: true,
                email: true,
                name: true,
                phone: true,
                status: true,
              },
            },
            complianceDocuments: {
              orderBy: { createdAt: 'desc' },
              select: {
                id: true,
                docType: true,
                status: true,
                originalFilename: true,
                mimeType: true,
                sizeBytes: true,
                expiresAt: true,
                reviewedAt: true,
                reviewNote: true,
                createdAt: true,
              },
            },
          },
        },
        complianceCases: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            refCode: true,
            caseType: true,
            status: true,
            decisionNote: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
    });

    if (!company) {
      throw new NotFoundException('Company not found');
    }

    if (admin && admin.role !== AdminRole.SUPER_ADMIN) {
      if (admin.role === AdminRole.STATE_MASTER) {
        const scopes = await this.prisma.adminScope.findMany({
          where: { adminUserId: admin.id, regionId: { not: null } },
          select: { regionId: true },
        });
        const allowedRegions = new Set(scopes.map((s) => s.regionId).filter(Boolean));
        if (!company.homeRegionId || !allowedRegions.has(company.homeRegionId)) {
          throw new ForbiddenException('You can only view companies in your assigned state.');
        }
      } else if (admin.role === AdminRole.LOCAL_BDE) {
        if (company.referredByAdminUserId !== admin.id) {
          throw new ForbiddenException('You can only view companies attributed to your territory.');
        }
      } else {
        throw new ForbiddenException('Insufficient permissions to view this company.');
      }
    }

    const {
      complianceDocuments,
      vehicles,
      drivers,
      users,
      complianceCases,
      ...companyDetails
    } = company;

    return {
      company: companyDetails,
      documents: complianceDocuments,
      vehicles: vehicles.map((v) => ({
        ...v,
        documents: v.complianceDocuments,
      })),
      drivers: drivers.map((d) => ({
        ...d,
        documents: d.complianceDocuments,
      })),
      users,
      complianceCases,
    };
  }

  async listCompanies(query: AdminCompanyListQuery) {
    this.ensureDatabase();

    const companyType = query.type ?? CompanyType.CARRIER;
    const where: Prisma.CompanyWhereInput = {};
    // Marketplace customers only — admin partners live under Ops → Admin partners.
    // Prefer explicit filter; default CARRIER (matches adminCompanyListQuerySchema).
    where.type = companyType;
    if (query.status) where.status = query.status;
    if (query.regionCode) {
      where.homeRegion = { code: query.regionCode.toUpperCase() };
    }
    if (query.q) {
      const q = query.q;
      const abnQ = q.replace(/\s+/g, '');
      where.OR = [
        { refCode: { contains: q, mode: 'insensitive' } },
        { legalName: { contains: q, mode: 'insensitive' } },
        { tradingName: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
        ...(abnQ ? [{ abn: { contains: abnQ, mode: 'insensitive' as const } }] : []),
      ];
    }

    if (query.hasCustomPolicy) {
      const specialIds = await this.findCompanyIdsWithCustomRevenuePolicy(companyType);
      where.id = {
        in: specialIds.length ? specialIds : ['00000000-0000-0000-0000-000000000000'],
      };
    }

    const skip = (query.page - 1) * query.pageSize;
    const openCaseStatuses: ComplianceCaseStatus[] = [
      ComplianceCaseStatus.OPEN,
      ComplianceCaseStatus.INFO_REQUESTED,
      ComplianceCaseStatus.ESCALATED,
    ];

    const [rows, total, nationalCarrierPercent, feeSettings] = await Promise.all([
      this.prisma.company.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: query.pageSize,
        select: {
          id: true,
          refCode: true,
          type: true,
          status: true,
          legalName: true,
          tradingName: true,
          abn: true,
          email: true,
          phone: true,
          suspendedAt: true,
          suspendedReason: true,
          suspendedNote: true,
          statusBeforeSuspend: true,
          reliabilityScore: true,
          createdAt: true,
          updatedAt: true,
          homeRegion: { select: { code: true, name: true } },
          complianceCases: {
            where: { status: { in: openCaseStatuses } },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { id: true, status: true, caseType: true },
          },
          _count: {
            select: {
              users: true,
              vehicles: true,
              drivers: true,
            },
          },
        },
      }),
      this.prisma.company.count({ where }),
      this.loadNationalCarrierPercent(),
      this.loadPlatformFeeSettings(),
    ]);

    const companyIds = rows.map((r) => r.id);
    const revenueByCompany = await this.loadCompanyRevenuePolicyMap(
      companyIds,
      companyType,
      nationalCarrierPercent,
      feeSettings,
    );

    const items = rows.map((row) => {
      const { complianceCases, _count, ...company } = row;
      return {
        ...company,
        openCase: complianceCases[0] ?? null,
        counts: {
          users: _count.users,
          vehicles: _count.vehicles,
          drivers: _count.drivers,
        },
        revenuePolicy: revenueByCompany.get(row.id) ?? {
          hasCustomPolicy: false,
          nationalCarrierPercent,
          nationalFeePercent: feeSettings.senderPlatformFeePercent,
          minPlatformPercent: feeSettings.minPlatformPercent,
        },
      };
    });

    return {
      items,
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  }

  private async loadNationalCarrierPercent(): Promise<number> {
    const row = await this.prisma.policyVersion.findFirst({
      where: { key: REVENUE_SPLIT_POLICY_KEY, publishedAt: { not: null } },
      orderBy: [{ publishedAt: 'desc' }, { version: 'desc' }],
    });
    if (!row) return CARRIER_PERCENT_FIXED;
    try {
      return assertNationalPayload(row.payload as RevenueSplitPolicyPayload).carrierPercent;
    } catch {
      return CARRIER_PERCENT_FIXED;
    }
  }

  private async loadPlatformFeeSettings(): Promise<{
    senderPlatformFeePercent: number;
    minPlatformPercent: number;
  }> {
    const row = await this.prisma.platformSettings.findUnique({
      where: { id: 'default' },
      select: { senderPlatformFeePercent: true, minPlatformPercent: true },
    });
    return {
      senderPlatformFeePercent: row?.senderPlatformFeePercent ?? 0,
      minPlatformPercent: row?.minPlatformPercent ?? MIN_PLATFORM_PERCENT_DEFAULT,
    };
  }

  private async findCompanyIdsWithCustomRevenuePolicy(
    companyType: CompanyType,
  ): Promise<string[]> {
    const now = new Date();
    if (companyType === CompanyType.CARRIER) {
      const rows = await this.prisma.companyRevenueUplift.findMany({
        where: {
          publishedAt: { not: null, lte: now },
          effectiveFrom: { lte: now },
          company: { type: CompanyType.CARRIER },
        },
        orderBy: [{ effectiveFrom: 'desc' }, { publishedAt: 'desc' }],
        select: { companyId: true, bonusPercent: true },
      });
      const latest = new Map<string, number>();
      for (const row of rows) {
        if (!latest.has(row.companyId)) latest.set(row.companyId, row.bonusPercent);
      }
      return [...latest.entries()].filter(([, bonus]) => bonus > 0).map(([id]) => id);
    }

    const rows = await this.prisma.companySenderFeeOverride.findMany({
      where: {
        publishedAt: { not: null, lte: now },
        effectiveFrom: { lte: now },
        company: { type: CompanyType.SENDER },
      },
      orderBy: [{ effectiveFrom: 'desc' }, { publishedAt: 'desc' }],
      select: { companyId: true, inheritNational: true },
    });
    const latest = new Map<string, boolean>();
    for (const row of rows) {
      if (!latest.has(row.companyId)) latest.set(row.companyId, row.inheritNational);
    }
    return [...latest.entries()].filter(([, inherit]) => !inherit).map(([id]) => id);
  }

  private async loadCompanyRevenuePolicyMap(
    companyIds: string[],
    companyType: CompanyType,
    nationalCarrierPercent: number,
    feeSettings: { senderPlatformFeePercent: number; minPlatformPercent: number },
  ) {
    type RevenuePolicy = {
      hasCustomPolicy: boolean;
      nationalCarrierPercent: number;
      nationalFeePercent: number;
      minPlatformPercent: number;
      bonusPercent?: number;
      effectiveCarrierPercent?: number;
      feePercent?: number;
      inheritNational?: boolean;
    };

    const map = new Map<string, RevenuePolicy>();
    if (companyIds.length === 0) return map;

    const now = new Date();
    const base = {
      nationalCarrierPercent,
      nationalFeePercent: feeSettings.senderPlatformFeePercent,
      minPlatformPercent: feeSettings.minPlatformPercent,
    };

    if (companyType === CompanyType.CARRIER) {
      const rows = await this.prisma.companyRevenueUplift.findMany({
        where: {
          companyId: { in: companyIds },
          publishedAt: { not: null, lte: now },
          effectiveFrom: { lte: now },
        },
        orderBy: [{ effectiveFrom: 'desc' }, { publishedAt: 'desc' }],
        select: { companyId: true, bonusPercent: true },
      });
      const latest = new Map<string, number>();
      for (const row of rows) {
        if (!latest.has(row.companyId)) latest.set(row.companyId, row.bonusPercent);
      }
      for (const id of companyIds) {
        const bonusPercent = latest.get(id) ?? 0;
        const effective = effectiveCarrierPercent({
          nationalCarrierPercent,
          bonusPercent,
          minPlatformPercent: feeSettings.minPlatformPercent,
        });
        map.set(id, {
          ...base,
          hasCustomPolicy: bonusPercent > 0,
          bonusPercent,
          effectiveCarrierPercent: effective,
        });
      }
      return map;
    }

    const rows = await this.prisma.companySenderFeeOverride.findMany({
      where: {
        companyId: { in: companyIds },
        publishedAt: { not: null, lte: now },
        effectiveFrom: { lte: now },
      },
      orderBy: [{ effectiveFrom: 'desc' }, { publishedAt: 'desc' }],
      select: { companyId: true, feePercent: true, inheritNational: true },
    });
    const latest = new Map<string, { feePercent: number; inheritNational: boolean }>();
    for (const row of rows) {
      if (!latest.has(row.companyId)) {
        latest.set(row.companyId, {
          feePercent: row.feePercent,
          inheritNational: row.inheritNational,
        });
      }
    }
    for (const id of companyIds) {
      const ov = latest.get(id);
      const hasCustomPolicy = Boolean(ov && !ov.inheritNational);
      map.set(id, {
        ...base,
        hasCustomPolicy,
        feePercent: hasCustomPolicy ? ov!.feePercent : feeSettings.senderPlatformFeePercent,
        inheritNational: ov?.inheritNational ?? true,
      });
    }
    return map;
  }

  /**
   * Soft-disable company (SUSPENDED) with required reason.
   * Cascades users â†’ SUSPENDED, drivers â†’ SUSPENDED, active vehicles â†’ SUSPENDED,
   * revokes sessions, and emails account holders.
   */
  async disableCompany(id: string, input: DisableCompanyInput, actorId: string) {
    this.ensureDatabase();

    const company = await this.prisma.company.findUnique({
      where: { id },
      include: {
        users: { select: { id: true, email: true, status: true } },
        adminUsers: { select: { id: true, email: true } },
      },
    });
    if (!company) {
      throw new NotFoundException('Company not found');
    }
    if (company.status === CompanyStatus.SUSPENDED) {
      throw new BadRequestException('Company is already suspended');
    }
    if (company.status === CompanyStatus.DRAFT) {
      throw new BadRequestException(
        'Draft companies cannot be suspended â€” use permanent delete instead',
      );
    }

    const reason = input.reason.trim();
    const note = input.note?.trim() || null;
    const now = new Date();
    const partnerAdminIds = (company.adminUsers ?? []).map((a) => a.id);

    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.company.update({
        where: { id },
        data: {
          statusBeforeSuspend: company.status,
          status: CompanyStatus.SUSPENDED,
          suspendedAt: now,
          suspendedReason: reason,
          suspendedNote: note,
        },
      });

      const userIds = company.users.map((u) => u.id);

      const usersSuspended = await tx.user.updateMany({
        where: {
          companyId: id,
          status: { in: [UserStatus.ACTIVE, UserStatus.PENDING] },
        },
        data: { status: UserStatus.SUSPENDED },
      });

      const driversSuspended = await tx.driver.updateMany({
        where: {
          OR: [{ companyId: id }, ...(userIds.length ? [{ userId: { in: userIds } }] : [])],
          status: { in: [DriverStatus.ACTIVE, DriverStatus.PENDING_REVIEW] },
        },
        data: { status: DriverStatus.SUSPENDED },
      });

      const vehiclesSuspended = await tx.vehicle.updateMany({
        where: {
          companyId: id,
          status: { in: [VehicleStatus.ACTIVE, VehicleStatus.PENDING_REVIEW] },
        },
        data: { status: VehicleStatus.SUSPENDED },
      });

      if (partnerAdminIds.length) {
        await tx.adminUser.updateMany({
          where: { id: { in: partnerAdminIds } },
          data: { status: AdminUserStatus.SUSPENDED, active: false },
        });
      }

      let sessionsRevoked = 0;
      if (userIds.length) {
        const revoked = await tx.authSession.updateMany({
          where: { userId: { in: userIds }, revokedAt: null },
          data: { revokedAt: now },
        });
        sessionsRevoked += revoked.count;
      }
      if (partnerAdminIds.length) {
        const revoked = await tx.authSession.updateMany({
          where: { adminUserId: { in: partnerAdminIds }, revokedAt: null },
          data: { revokedAt: now },
        });
        sessionsRevoked += revoked.count;
      }

      return {
        company: updated,
        usersSuspended: usersSuspended.count,
        driversSuspended: driversSuspended.count,
        vehiclesSuspended: vehiclesSuspended.count,
        sessionsRevoked,
      };
    });

    await this.audit.recordPlatform({
      action: AuditAction.COMPANY_SUSPENDED,
      actorAdminId: actorId,
      entityType: 'Company',
      entityId: id,
      metadata: {
        reason,
        note,
        previousStatus: company.status,
        companyType: company.type,
        usersSuspended: result.usersSuspended,
        driversSuspended: result.driversSuspended,
        vehiclesSuspended: result.vehiclesSuspended,
        sessionsRevoked: result.sessionsRevoked,
        partnerAdminsSuspended: partnerAdminIds.length,
      },
    });

    const notifyEmails = new Set<string>();
    if (company.email?.trim()) notifyEmails.add(company.email.trim().toLowerCase());
    for (const user of company.users) {
      if (user.email?.trim()) notifyEmails.add(user.email.trim().toLowerCase());
    }
    for (const partner of company.adminUsers ?? []) {
      if (partner.email?.trim()) notifyEmails.add(partner.email.trim().toLowerCase());
    }

    const notifyType =
      company.type === CompanyType.CARRIER
        ? ('CARRIER' as const)
        : company.type === CompanyType.ADMIN_PARTNER
          ? ('ADMIN_PARTNER' as const)
          : ('SENDER' as const);

    await Promise.all(
      [...notifyEmails].map((to) =>
        this.notifications.sendAccountSuspendedEmail({
          to,
          companyName: company.tradingName || company.legalName,
          companyType: notifyType,
          reason,
          note,
        }),
      ),
    );

    return {
      id: result.company.id,
      status: result.company.status,
      statusBeforeSuspend: result.company.statusBeforeSuspend,
      suspendedAt: result.company.suspendedAt,
      suspendedReason: result.company.suspendedReason,
      suspendedNote: result.company.suspendedNote,
      cascade: {
        usersSuspended: result.usersSuspended,
        driversSuspended: result.driversSuspended,
        vehiclesSuspended: result.vehiclesSuspended,
        sessionsRevoked: result.sessionsRevoked,
      },
    };
  }

  async reactivateCompany(id: string, actorId: string) {
    this.ensureDatabase();

    const company = await this.prisma.company.findUnique({
      where: { id },
      include: {
        users: { select: { id: true } },
        adminUsers: { select: { id: true } },
      },
    });
    if (!company) {
      throw new NotFoundException('Company not found');
    }
    if (company.status !== CompanyStatus.SUSPENDED) {
      throw new BadRequestException('Company is not suspended');
    }

    const restoreStatus = company.statusBeforeSuspend ?? CompanyStatus.PENDING_REVIEW;
    const userIds = company.users.map((u) => u.id);
    const partnerAdminIds = (company.adminUsers ?? []).map((a) => a.id);

    const partnerRestore =
      restoreStatus === CompanyStatus.ACTIVE
        ? { status: AdminUserStatus.ACTIVE, active: true }
        : restoreStatus === CompanyStatus.PENDING_REVIEW
          ? { status: AdminUserStatus.PENDING_REVIEW, active: false }
          : { status: AdminUserStatus.PENDING_DOCS, active: false };

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.company.update({
        where: { id },
        data: {
          status: restoreStatus,
          statusBeforeSuspend: null,
          suspendedAt: null,
          suspendedReason: null,
          suspendedNote: null,
        },
      });

      await tx.user.updateMany({
        where: { companyId: id, status: UserStatus.SUSPENDED },
        data: { status: UserStatus.ACTIVE },
      });

      await tx.driver.updateMany({
        where: {
          OR: [{ companyId: id }, ...(userIds.length ? [{ userId: { in: userIds } }] : [])],
          status: DriverStatus.SUSPENDED,
        },
        data: { status: DriverStatus.ACTIVE },
      });

      await tx.vehicle.updateMany({
        where: { companyId: id, status: VehicleStatus.SUSPENDED },
        data: { status: VehicleStatus.ACTIVE },
      });

      if (partnerAdminIds.length) {
        await tx.adminUser.updateMany({
          where: { id: { in: partnerAdminIds }, status: AdminUserStatus.SUSPENDED },
          data: partnerRestore,
        });
      }

      return next;
    });

    await this.audit.recordPlatform({
      action: AuditAction.COMPANY_REACTIVATED,
      actorAdminId: actorId,
      entityType: 'Company',
      entityId: id,
      metadata: { restoredStatus: restoreStatus },
    });

    return {
      id: updated.id,
      status: updated.status,
      statusBeforeSuspend: updated.statusBeforeSuspend,
      suspendedAt: updated.suspendedAt,
      suspendedReason: updated.suspendedReason,
      suspendedNote: updated.suspendedNote,
    };
  }

  async reactivateVehicle(id: string, actorId: string) {
    this.ensureDatabase();

    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id },
      include: {
        company: { select: { id: true, status: true } },
      },
    });
    if (!vehicle) {
      throw new NotFoundException('Vehicle not found');
    }
    if (
      vehicle.status !== VehicleStatus.SUSPENDED &&
      vehicle.status !== VehicleStatus.RETIRED &&
      vehicle.status !== VehicleStatus.MAINTENANCE
    ) {
      throw new BadRequestException('Vehicle is not disabled, retired, or in maintenance');
    }
    if (vehicle.company?.status === CompanyStatus.SUSPENDED) {
      throw new BadRequestException(
        'Reactivate the carrier company before reactivating its vehicles',
      );
    }
    if (vehicle.maintenanceCause === VehicleMaintenanceCause.RWC_EXPIRED) {
      const validRwc = await this.prisma.complianceDocument.findFirst({
        where: {
          vehicleId: id,
          docType: ComplianceDocType.RWC,
          status: ComplianceDocStatus.APPROVED,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        select: { id: true },
      });
      if (!validRwc) {
        throw new BadRequestException(
          'Cannot reactivate a vehicle with an expired RWC/COI. Upload and approve a valid RWC/COI document first.',
        );
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.vehicle.update({
        where: { id },
        data: {
          status: VehicleStatus.ACTIVE,
          disabledAt: null,
          disabledReason: null,
          disabledNote: null,
          maintenanceCause: null,
          maintenanceStartedAt: null,
        },
      });
      if (vehicle.status === VehicleStatus.MAINTENANCE) {
        await tx.vehicleMaintenanceWorkOrder.updateMany({
          where: { vehicleId: id, clearedAt: null },
          data: {
            clearedAt: new Date(),
            clearedNote: 'Reactivated by CLOX Admin',
          },
        });
      }
      return next;
    });

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_VEHICLE_REACTIVATED,
      actorAdminId: actorId,
      entityType: 'Vehicle',
      entityId: id,
      metadata: {
        previousStatus: vehicle.status,
        previousCause: vehicle.maintenanceCause,
        companyId: vehicle.companyId,
      },
    });

    return {
      id: updated.id,
      status: updated.status,
      companyId: updated.companyId,
    };
  }

  /** Permanent delete â€” DRAFT companies only. */
  async deleteCompany(id: string, actorId: string) {
    this.ensureDatabase();

    const company = await this.prisma.company.findUnique({
      where: { id },
      include: {
        users: { select: { id: true, email: true } },
        adminUsers: { select: { id: true, email: true } },
        _count: {
          select: {
            jobsAsSender: true,
            proposals: true,
            assignments: true,
          },
        },
      },
    });
    if (!company) {
      throw new NotFoundException('Company not found');
    }
    if (company.status !== CompanyStatus.DRAFT) {
      throw new BadRequestException(
        'Only draft companies can be permanently deleted. Suspend non-draft companies instead.',
      );
    }
    if (
      company._count.jobsAsSender > 0 ||
      company._count.proposals > 0 ||
      company._count.assignments > 0
    ) {
      throw new BadRequestException(
        'Company has marketplace records and cannot be permanently deleted',
      );
    }

    const userIds = company.users.map((u) => u.id);
    const partnerAdminIds = (company.adminUsers ?? []).map((a) => a.id);

    await this.prisma.$transaction(async (tx) => {
      await tx.driver.deleteMany({
        where: {
          OR: [{ companyId: id }, ...(userIds.length ? [{ userId: { in: userIds } }] : [])],
        },
      });
      if (userIds.length) {
        await tx.user.deleteMany({ where: { id: { in: userIds } } });
      }
      if (partnerAdminIds.length) {
        await tx.authSession.deleteMany({ where: { adminUserId: { in: partnerAdminIds } } });
        await tx.otpChallenge.deleteMany({ where: { adminUserId: { in: partnerAdminIds } } });
        await tx.adminScope.deleteMany({ where: { adminUserId: { in: partnerAdminIds } } });
        await tx.adminUser.deleteMany({ where: { id: { in: partnerAdminIds } } });
      }
      await tx.complianceDocument.deleteMany({ where: { companyId: id } });
      await tx.complianceCase.deleteMany({ where: { companyId: id } });
      await tx.company.delete({ where: { id } });
    });

    await this.audit.recordPlatform({
      action: AuditAction.COMPANY_DELETED,
      actorAdminId: actorId,
      entityType: 'Company',
      entityId: id,
      metadata: {
        type: company.type,
        legalName: company.legalName,
        email: company.email,
        userEmails: company.users.map((u) => u.email),
      },
    });

    return { ok: true as const, id };
  }

  async getLead(id: string) {
    this.ensureDatabase();

    const lead = await this.prisma.lead.findUnique({
      where: { id },
      include: {
        assignee: { select: { id: true, email: true, name: true } },
        notes: {
          orderBy: { createdAt: 'desc' },
          include: {
            author: { select: { id: true, email: true, name: true } },
          },
        },
        events: {
          orderBy: { createdAt: 'desc' },
          include: {
            actor: { select: { id: true, email: true, name: true } },
          },
        },
      },
    });

    if (!lead) {
      throw new NotFoundException('Lead not found');
    }

    return lead;
  }

  async updateLead(id: string, input: UpdateLeadInput, actorId: string) {
    this.ensureDatabase();

    const existing = await this.prisma.lead.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Lead not found');
    }

    if (input.assigneeId) {
      const assignee = await this.prisma.adminUser.findUnique({
        where: { id: input.assigneeId },
      });
      if (!assignee || !assignee.active) {
        throw new NotFoundException('Assignee not found');
      }
    }

    const lead = await this.prisma.lead.update({
      where: { id },
      data: {
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.assigneeId !== undefined ? { assigneeId: input.assigneeId } : {}),
      },
      select: leadListSelect,
    });

    if (input.status !== undefined && input.status !== existing.status) {
      await this.audit.record({
        action: AuditAction.LEAD_STATUS_CHANGED,
        leadId: id,
        actorId,
        metadata: {
          from: existing.status,
          to: input.status,
          priority: input.priority ?? existing.priority,
          assigneeId: input.assigneeId ?? existing.assigneeId,
        },
      });
    } else {
      await this.audit.record({
        action: AuditAction.LEAD_UPDATED,
        leadId: id,
        actorId,
        metadata: {
          ...input,
        },
      });
    }

    return lead;
  }

  async deleteLead(id: string, actorId: string) {
    this.ensureDatabase();

    const existing = await this.prisma.lead.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Lead not found');
    }

    await this.audit.record({
      action: AuditAction.LEAD_DELETED,
      leadId: id,
      actorId,
      metadata: {
        type: existing.type,
        status: existing.status,
        email: existing.email,
        companyName: existing.companyName,
      },
    });

    await this.prisma.lead.delete({ where: { id } });

    return { ok: true as const, id };
  }

  async addNote(id: string, input: CreateLeadNoteInput, actorId: string) {
    this.ensureDatabase();

    const existing = await this.prisma.lead.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Lead not found');
    }

    const note = await this.prisma.leadNote.create({
      data: {
        leadId: id,
        authorId: actorId,
        body: input.body,
      },
      include: {
        author: { select: { id: true, email: true, name: true } },
      },
    });

    await this.audit.record({
      action: AuditAction.LEAD_NOTE_ADDED,
      leadId: id,
      actorId,
      metadata: { noteId: note.id },
    });

    return note;
  }

  async createAdminLead(input: AdminCreateLeadInput, actorId: string) {
    this.ensureDatabase();
    const email = input.email.trim().toLowerCase();
    const lead = await this.prisma.lead.create({
      data: {
        type: input.type as Prisma.LeadCreateInput['type'],
        status: 'NEW',
        email,
        companyName: input.companyName?.trim() || null,
        phone: input.phone?.trim() || null,
        abn: input.abn?.trim() || null,
        state: input.state?.trim().toUpperCase() || null,
        territory: input.territory?.trim() || null,
        source: input.source?.trim() || 'admin-manual-test',
        priority: Boolean(input.priority),
        payload: {
          createdVia: 'admin-portal',
          createdByAdminId: actorId,
        },
      },
    });

    await this.audit.record({
      action: AuditAction.LEAD_CREATED,
      leadId: lead.id,
      actorId,
      metadata: {
        type: lead.type,
        email: lead.email,
        companyName: lead.companyName,
        source: lead.source,
      },
    });

    return lead;
  }

  async sendLeadLaunchInvite(id: string, actorId: string) {
    this.ensureDatabase();
    const lead = await this.prisma.lead.findUnique({ where: { id } });
    if (!lead) {
      throw new NotFoundException('Lead not found');
    }
    if (lead.status === 'REJECTED' || lead.status === 'DUPLICATE') {
      throw new BadRequestException(
        `Cannot send launch invite to a ${lead.status.toLowerCase()} lead.`,
      );
    }

    const delivery = await this.notifications.sendLeadLaunchInviteEmail({
      to: lead.email,
      leadType: lead.type,
      companyName: lead.companyName,
      state: lead.state,
      territory: lead.territory,
    });

    const preserveStatus =
      lead.status === 'ONBOARDED' || lead.status === 'PROVISIONED';
    const nextStatus = preserveStatus ? lead.status : 'INVITED';

    if (nextStatus !== lead.status) {
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: { status: nextStatus },
      });
    }

    await this.audit.record({
      action: AuditAction.LEAD_LAUNCH_INVITE_SENT,
      leadId: lead.id,
      actorId,
      metadata: {
        email: lead.email,
        type: lead.type,
        previousStatus: lead.status,
        nextStatus,
        emailSkipped: delivery.skipped,
        ctaUrl: delivery.ctaUrl,
        subject: delivery.subject,
      },
    });

    return {
      leadId: lead.id,
      email: lead.email,
      type: lead.type,
      status: nextStatus,
      emailSkipped: delivery.skipped,
      ctaUrl: delivery.ctaUrl,
      subject: delivery.subject,
    };
  }

  async sendBulkLeadLaunchInvites(input: AdminBulkLeadInviteInput, actorId: string) {
    this.ensureDatabase();
    const where: Prisma.LeadWhereInput = {};
    if (input.leadIds && input.leadIds.length > 0) {
      where.id = { in: input.leadIds };
    } else {
      if (input.type) where.type = input.type as Prisma.LeadWhereInput['type'];
      if (input.status) where.status = input.status as Prisma.LeadWhereInput['status'];
      if (input.q?.trim()) {
        const q = input.q.trim();
        where.OR = [
          { email: { contains: q, mode: 'insensitive' } },
          { companyName: { contains: q, mode: 'insensitive' } },
          { abn: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q, mode: 'insensitive' } },
        ];
      }
    }

    const candidates = await this.prisma.lead.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      take: 500,
    });

    const skipStatuses = new Set<string>(['ONBOARDED', 'PROVISIONED', 'REJECTED', 'DUPLICATE']);
    if (!input.includeAlreadyInvited) {
      skipStatuses.add('INVITED');
    }

    const eligible = candidates.filter((l) => !skipStatuses.has(l.status));
    const skipped = candidates.length - eligible.length;

    let sent = 0;
    let smtpSkipped = 0;
    let failed = 0;
    const errors: Array<{ leadId: string; email: string; error: string }> = [];

    const BATCH_SIZE = 5;
    for (let i = 0; i < eligible.length; i += BATCH_SIZE) {
      const batch = eligible.slice(i, i + BATCH_SIZE);
      const settled = await Promise.allSettled(
        batch.map((lead) => this.sendLeadLaunchInvite(lead.id, actorId)),
      );
      settled.forEach((outcome, idx) => {
        const lead = batch[idx];
        if (outcome.status === 'fulfilled') {
          sent += 1;
          if (outcome.value.emailSkipped) smtpSkipped += 1;
        } else {
          failed += 1;
          errors.push({
            leadId: lead.id,
            email: lead.email,
            error:
              outcome.reason instanceof Error
                ? outcome.reason.message
                : String(outcome.reason ?? 'Send failed'),
          });
        }
      });
    }

    return {
      totalMatched: candidates.length,
      eligible: eligible.length,
      sent,
      skipped,
      failed,
      emailSkippedCount: smtpSkipped,
      errors: errors.slice(0, 20),
    };
  }

  async exportLeadsCsv(query: AdminLeadExportQuery): Promise<string> {
    this.ensureDatabase();

    const where = this.buildLeadWhere(query);
    const leads = await this.prisma.lead.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        type: true,
        status: true,
        email: true,
        phone: true,
        companyName: true,
        abn: true,
        acn: true,
        state: true,
        territory: true,
        priority: true,
        locale: true,
        source: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const headers = [
      'id',
      'type',
      'status',
      'email',
      'phone',
      'companyName',
      'abn',
      'acn',
      'state',
      'territory',
      'priority',
      'locale',
      'source',
      'createdAt',
      'updatedAt',
    ];

    const lines = [headers.join(',')];
    for (const lead of leads) {
      lines.push(
        [
          lead.id,
          lead.type,
          lead.status,
          lead.email,
          lead.phone ?? '',
          lead.companyName ?? '',
          lead.abn ?? '',
          lead.acn ?? '',
          lead.state ?? '',
          lead.territory ?? '',
          String(lead.priority),
          lead.locale ?? '',
          lead.source ?? '',
          lead.createdAt.toISOString(),
          lead.updatedAt.toISOString(),
        ]
          .map(csvEscape)
          .join(','),
      );
    }

    return `${lines.join('\n')}\n`;
  }

  async listAudit(query: AdminAuditQuery) {
    this.ensureDatabase();

    const where: Prisma.LeadEventWhereInput = {};
    if (query.action) where.action = query.action;
    if (query.leadId) where.leadId = query.leadId;

    const skip = (query.page - 1) * query.pageSize;
    const [items, total] = await Promise.all([
      this.prisma.leadEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: query.pageSize,
        include: {
          actor: { select: { id: true, email: true, name: true } },
          lead: {
            select: {
              id: true,
              type: true,
              email: true,
              companyName: true,
              status: true,
            },
          },
        },
      }),
      this.prisma.leadEvent.count({ where }),
    ]);

    return {
      items,
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  }

  private canHardDeleteJob(status: JobStatus) {
    return (
      status === JobStatus.DRAFT ||
      status === JobStatus.CANCELLED ||
      status === JobStatus.EXPIRED
    );
  }

  private canSoftDeleteJob(status: JobStatus) {
    return (
      status !== JobStatus.CANCELLED &&
      status !== JobStatus.EXPIRED &&
      status !== JobStatus.COMPLETED
    );
  }

  /**
   * True when every DROPOFF POD is FINALIZED but the trip is not finished yet
   * (driver still needs geofence exit / completeTripIfReady).
   */
  private podAwaitingDriverExit(params: {
    tripStatus: string | null | undefined;
    dropoffStopIds: string[];
    stopProgress: Array<{ jobStopId: string; podStatus: string }>;
  }): boolean {
    const status = params.tripStatus;
    if (!status || status === TripStatus.COMPLETED || status === TripStatus.CANCELLED) {
      return false;
    }
    if (params.dropoffStopIds.length < 1) return false;
    const byStop = new Map(params.stopProgress.map((p) => [p.jobStopId, p.podStatus]));
    return params.dropoffStopIds.every((id) => byStop.get(id) === 'FINALIZED');
  }

  async listJobs(query: AdminJobListQuery) {
    this.ensureDatabase();
    const where: Prisma.JobWhereInput = {};
    if (query.status) where.status = query.status as JobStatus;
    if (query.q) {
      const q = query.q;
      where.OR = [
        { refCode: { contains: q, mode: 'insensitive' } },
        { poReference: { contains: q, mode: 'insensitive' } },
        { title: { contains: q, mode: 'insensitive' } },
        { receiverName: { contains: q, mode: 'insensitive' } },
        { receiverEmail: { contains: q, mode: 'insensitive' } },
        { senderCompany: { legalName: { contains: q, mode: 'insensitive' } } },
        { senderCompany: { email: { contains: q, mode: 'insensitive' } } },
        { id: { equals: q } },
      ];
    }

    const skip = (query.page - 1) * query.pageSize;
    const [rows, total] = await Promise.all([
      this.prisma.job.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: query.pageSize,
        select: {
          id: true,
          refCode: true,
          poReference: true,
          status: true,
          title: true,
          pricingModel: true,
          receiverName: true,
          receiverEmail: true,
          estimateIncGstCents: true,
          createdAt: true,
          updatedAt: true,
          publishedAt: true,
          senderCompany: {
            select: { id: true, legalName: true, email: true, type: true },
          },
          assignment: {
            select: {
              id: true,
              status: true,
              lockedAt: true,
              carrierCompany: { select: { id: true, legalName: true } },
            },
          },
          stops: {
            where: { stopType: 'DROPOFF' },
            select: { id: true },
          },
          trip: {
            select: {
              id: true,
              status: true,
              startedAt: true,
              completedAt: true,
              stopProgress: { select: { jobStopId: true, podStatus: true } },
            },
          },
          _count: { select: { proposals: true } },
        },
      }),
      this.prisma.job.count({ where }),
    ]);

    return {
      items: rows.map((j) => {
        const podAwaitingExit = this.podAwaitingDriverExit({
          tripStatus: j.trip?.status,
          dropoffStopIds: j.stops.map((s) => s.id),
          stopProgress: j.trip?.stopProgress ?? [],
        });
        return {
          id: j.id,
          refCode: j.refCode ?? null,
          poReference: j.poReference ?? null,
          status: j.status,
          title: j.title,
          pricingModel: j.pricingModel,
          receiverName: j.receiverName,
          receiverEmail: j.receiverEmail,
          estimateIncGstCents: j.estimateIncGstCents,
          createdAt: j.createdAt,
          updatedAt: j.updatedAt,
          publishedAt: j.publishedAt,
          senderCompany: j.senderCompany,
          assignment: j.assignment,
          trip: j.trip
            ? {
                id: j.trip.id,
                status: j.trip.status,
                startedAt: j.trip.startedAt,
                completedAt: j.trip.completedAt,
                podAwaitingExit,
              }
            : null,
          proposalCount: j._count.proposals,
          canHardDelete: this.canHardDeleteJob(j.status),
          canSoftDelete: this.canSoftDeleteJob(j.status),
        };
      }),
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  }

  async getJob(id: string) {
    this.ensureDatabase();
    const job = await this.prisma.job.findUnique({
      where: { id },
      include: {
        senderCompany: {
          select: {
            id: true,
            legalName: true,
            tradingName: true,
            email: true,
            phone: true,
            type: true,
            status: true,
            referredByAdminUserId: true,
          },
        },
        rateFloorVersion: {
          select: {
            id: true,
            label: true,
          },
        },
        dgDocument: {
          select: {
            id: true,
            docType: true,
            status: true,
            originalFilename: true,
          },
        },
        stops: { orderBy: { sequence: 'asc' } },
        proposals: {
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: {
            id: true,
            status: true,
            amountExGstCents: true,
            amountGstCents: true,
            amountIncGstCents: true,
            carrierNetIncGstCents: true,
            lockedCarrierPercent: true,
            lockedRescueBonusPercent: true,
            lockedFeePercent: true,
            lockedFeeMode: true,
            etaMinutes: true,
            createdAt: true,
            carrierCompany: {
              select: {
                id: true,
                legalName: true,
                tradingName: true,
                email: true,
                gstRegistered: true,
              },
            },
            vehicle: {
              select: { id: true, registration: true, label: true, vehicleClass: true },
            },
            driver: {
              select: {
                id: true,
                user: { select: { email: true, name: true, phone: true } },
              },
            },
            dgDocument: {
              select: {
                id: true,
                docType: true,
                status: true,
                originalFilename: true,
              },
            },
          },
        },
        assignment: {
          include: {
            carrierCompany: {
              select: {
                id: true,
                legalName: true,
                tradingName: true,
                email: true,
                phone: true,
                status: true,
              },
            },
            vehicle: {
              select: {
                id: true,
                registration: true,
                label: true,
                vehicleClass: true,
                status: true,
              },
            },
            driver: {
              select: {
                id: true,
                status: true,
                licenceClass: true,
                user: { select: { email: true, name: true, phone: true } },
              },
            },
            proposal: {
              select: {
                id: true,
                amountIncGstCents: true,
                etaMinutes: true,
                dgDocument: {
                  select: {
                    id: true,
                    docType: true,
                    status: true,
                    originalFilename: true,
                  },
                },
              },
            },
          },
        },
        trip: {
          select: {
            id: true,
            status: true,
            startedAt: true,
            completedAt: true,
            safetyPassedAt: true,
            massCheckOk: true,
            podStorageKey: true,
            taxInvoiceStorageKey: true,
            runSheetStorageKey: true,
            ewdStorageKey: true,
            requiresNhvrEwd: true,
            stopProgress: {
              select: {
                jobStopId: true,
                podStatus: true,
                signedAt: true,
                signerName: true,
                podFinalizedAt: true,
                podPackageStorageKey: true,
                signaturePdfStorageKey: true,
                goodsPhotoRefs: true,
              },
            },
          },
        },
        paymentEvents: {
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: {
            id: true,
            type: true,
            status: true,
            amountIncGstCents: true,
            stripePaymentIntentId: true,
            createdAt: true,
          },
        },
      },
    });
    if (!job) throw new NotFoundException('Job not found');
    const dropoffStopIds = job.stops
      .filter((s) => s.stopType === 'DROPOFF')
      .map((s) => s.id);
    const trip = job.trip
      ? (() => {
          const { stopProgress, ...tripRest } = job.trip;
          const stopById = new Map(stopProgress.map((p) => [p.jobStopId, p]));
          return {
            ...tripRest,
            podAwaitingExit: this.podAwaitingDriverExit({
              tripStatus: job.trip.status,
              dropoffStopIds,
              stopProgress,
            }),
            dropoffs: job.stops
              .filter((s) => s.stopType === 'DROPOFF')
              .map((s) => {
                const p = stopById.get(s.id);
                const photoCount = Array.isArray(p?.goodsPhotoRefs)
                  ? (p!.goodsPhotoRefs as unknown[]).length
                  : 0;
                return {
                  jobStopId: s.id,
                  sequence: s.sequence,
                  suburb: s.suburb,
                  podStatus: p?.podStatus ?? 'PENDING',
                  signedAt: p?.signedAt ?? null,
                  signerName: p?.signerName ?? null,
                  podFinalizedAt: p?.podFinalizedAt ?? null,
                  goodsPhotoCount: photoCount,
                  hasPodPackage: Boolean(p?.podPackageStorageKey),
                  hasSignaturePdf: Boolean(p?.signaturePdfStorageKey),
                };
              }),
          };
        })()
      : null;
    const at = job.publishedAt ?? job.createdAt ?? new Date();
    const nationalCarrierPercent = this.revenueSplit
      ? await this.revenueSplit.nationalCarrierPercent(at)
      : CARRIER_PERCENT_FIXED;
    const senderFeeMeta = this.revenueSplit
      ? await this.revenueSplit.resolveSenderFee({
          baseIncGstCents: job.estimateIncGstCents ?? 0,
          senderCompanyId: job.senderCompanyId,
          at,
        })
      : null;

    let effectiveGstPercent = 10;
    if (isEstimateBreakdown(job.estimateBreakdown)) {
      effectiveGstPercent = job.estimateBreakdown.gstPercent;
    } else {
      try {
        const gstRow = await this.prisma.platformSettings?.findUnique?.({
          where: { id: 'default' },
          select: { gstPercent: true, cloxGstRegistered: true },
        });
        effectiveGstPercent = effectivePlatformGstPercent(gstRow);
      } catch {
        effectiveGstPercent = 10;
      }
    }

    const proposalBreakdowns = await Promise.all(
      job.proposals.map(async (p) => {
        const split = this.revenueSplit
          ? await this.revenueSplit.resolvePercents({
              referredByAdminUserId: job.senderCompany?.referredByAdminUserId ?? null,
              carrierCompanyId: p.carrierCompany.id,
              at: p.createdAt,
            })
          : null;
        const lockedCarrierPct = (p as { lockedCarrierPercent?: number | null }).lockedCarrierPercent;
        const carrierPercent =
          typeof lockedCarrierPct === 'number' &&
          Number.isFinite(lockedCarrierPct) &&
          lockedCarrierPct > 0
            ? Math.trunc(lockedCarrierPct)
            : (split?.percents.carrierPercent ?? nationalCarrierPercent);
        const carrierBonusPercent = split?.carrierBonusPercent ?? 0;
        const platformPercent = Math.max(0, Math.round((100 - carrierPercent) * 100) / 100);
        const lockedFeePct = (p as { lockedFeePercent?: number | null }).lockedFeePercent;
        const lockedFeeMode = (p as { lockedFeeMode?: 'EXCLUSIVE' | 'INCLUSIVE' | null }).lockedFeeMode;
        const senderFee =
          typeof lockedFeePct === 'number' &&
          Number.isFinite(lockedFeePct) &&
          lockedFeeMode != null
            ? applySenderPlatformFee({
                baseIncGstCents: p.amountIncGstCents,
                feePercent: lockedFeePct,
                mode: lockedFeeMode,
              })
            : this.revenueSplit
              ? await this.revenueSplit.resolveSenderFee({
                  baseIncGstCents: p.amountIncGstCents,
                  senderCompanyId: job.senderCompanyId,
                  at: p.createdAt,
                })
              : null;
        const senderFeeIncGstCents = senderFee?.feeIncGstCents ?? 0;
        const totalSenderPayableIncGstCents =
          senderFee?.chargeIncGstCents ?? p.amountIncGstCents;
        const isCarrierGstRegistered = p.carrierCompany.gstRegistered !== false;
        const bidGstPercent =
          p.amountGstCents > 0 ? (effectiveGstPercent > 0 ? effectiveGstPercent : 10) : 0;
        const lockedCarrierNet = (p as { carrierNetIncGstCents?: number | null }).carrierNetIncGstCents;
        const carrierNetIncGstCents =
          typeof lockedCarrierNet === 'number' &&
          Number.isFinite(lockedCarrierNet) &&
          lockedCarrierNet > 0
            ? Math.trunc(lockedCarrierNet)
            : carrierShareOfSettlementGrossCents(totalSenderPayableIncGstCents, carrierPercent, {
                carrierGstRegistered: isCarrierGstRegistered,
                gstPercent: bidGstPercent,
              });
        const carrierGstRate = isCarrierGstRegistered ? bidGstPercent : 0;
        const carrierNetExGstCents = splitIncGst(
          carrierNetIncGstCents,
          carrierGstRate,
        ).amountExGstCents;
        const carrierNetGstCents = Math.max(0, carrierNetIncGstCents - carrierNetExGstCents);
        const senderTotalSplit = splitIncGst(totalSenderPayableIncGstCents, bidGstPercent);
        const netGstPayableToAtoCents = Math.max(
          0,
          senderTotalSplit.amountGstCents - carrierNetGstCents,
        );
        const cloxRevenueExGstCents = Math.max(
          0,
          senderTotalSplit.amountExGstCents - carrierNetExGstCents,
        );
        const platformCommissionIncGstCents = cloxRevenueExGstCents;
        const cloxTotalRevenueIncGstCents = cloxRevenueExGstCents;
        const meetsRateFloor =
          job.rateFloorIncGstCents == null
            ? true
            : p.amountIncGstCents >= job.rateFloorIncGstCents;

        return {
          proposalId: p.id,
          status: p.status,
          carrierCompanyId: p.carrierCompany.id,
          carrierName: p.carrierCompany.tradingName || p.carrierCompany.legalName,
          carrierGstRegistered: isCarrierGstRegistered,
          vehicleClass: p.vehicle?.vehicleClass ?? null,
          vehicleRegistration: p.vehicle?.registration ?? null,
          amountExGstCents: p.amountExGstCents,
          amountGstCents: p.amountGstCents,
          amountIncGstCents: p.amountIncGstCents,
          carrierPercent,
          carrierBonusPercent,
          platformPercent,
          carrierNetExGstCents,
          carrierNetGstCents,
          carrierNetIncGstCents,
          cloxRevenueExGstCents,
          netGstPayableToAtoCents,
          platformCommissionIncGstCents,
          senderFeeMode: senderFee?.mode ?? 'COMMISSION',
          senderFeePercent: senderFee?.feePercent ?? 0,
          senderFeeIncGstCents,
          totalSenderPayableIncGstCents,
          cloxTotalRevenueIncGstCents,
          meetsRateFloor,
        };
      }),
    );

    const estimateBreakdown = await this.resolveEstimateBreakdownForJob(job);

    const pricingBreakdown = {
      pricingModel: job.pricingModel,
      distanceKm: job.routeDistanceKm,
      billableHours: job.billableHours,
      minVehicleClass: job.minVehicleClass,
      pricingVehicleClass: job.pricingVehicleClass ?? job.minVehicleClass ?? job.recommendedVehicleClass,
      nationalCarrierPercent,
      gstPercent: effectiveGstPercent,
      estimate: {
        exGstCents: job.estimateExGstCents,
        gstCents: job.estimateGstCents,
        incGstCents: job.estimateIncGstCents,
        breakdown: estimateBreakdown,
      },
      rateFloor: {
        versionId: job.rateFloorVersionId,
        versionLabel: job.rateFloorVersion?.label ?? null,
        exGstCents: job.rateFloorExGstCents,
        incGstCents: job.rateFloorIncGstCents,
        breakdown:
          job.rateFloorBreakdown && typeof job.rateFloorBreakdown === 'object'
            ? (job.rateFloorBreakdown as Record<string, unknown>)
            : null,
      },
      senderFee: {
        mode: senderFeeMeta?.mode ?? 'COMMISSION',
        feePercent: senderFeeMeta?.feePercent ?? 0,
        isOverride: Boolean(senderFeeMeta?.senderFeeOverrideId),
      },
      proposals: proposalBreakdowns,
    };

    return {
      ...job,
      trip,
      pricingBreakdown,
      canHardDelete: this.canHardDeleteJob(job.status),
      canSoftDelete: this.canSoftDeleteJob(job.status),
    };
  }

  private async resolveEstimateBreakdownForJob(job: {
    pricingModel: string;
    pricingVehicleClass?: string | null;
    minVehicleClass?: string | null;
    recommendedVehicleClass?: string | null;
    routeDistanceKm?: number | null;
    routeDurationMinutes?: number | null;
    routeFatigueBreakMinutes?: number | null;
    billableHours?: number | null;
    estimateIncGstCents?: number | null;
    estimateBreakdown?: unknown;
    rateFloorIncGstCents?: number | null;
    rateFloorBreakdown?: unknown;
  }): Promise<EstimateBreakdown | null> {
    if (isEstimateBreakdown(job.estimateBreakdown)) {
      return job.estimateBreakdown;
    }
    if (
      job.estimateIncGstCents == null ||
      (job.pricingModel !== 'PER_KM' && job.pricingModel !== 'HOURLY')
    ) {
      return null;
    }
    const classCode =
      job.pricingVehicleClass ?? job.minVehicleClass ?? job.recommendedVehicleClass ?? 'UTE';
    let legacy: LegacyPlatformRateFallback = {
      perKmRateCents: 220,
      hourlyRateCents: 12000,
      perKmMinBaseCents: 4500,
      hourlyMinBaseCents: 48000,
      hourlyMinFloorHours: 4,
      gstPercent: 10,
    };
    try {
      const settings = await this.prisma.platformSettings?.findUnique?.({
        where: { id: 'default' },
      });
      if (settings) {
        legacy = {
          perKmRateCents: settings.perKmRateCents,
          hourlyRateCents: settings.hourlyRateCents,
          perKmMinBaseCents: settings.perKmMinBaseCents,
          hourlyMinBaseCents: settings.hourlyMinBaseCents,
          hourlyMinFloorHours: settings.hourlyMinFloorHours,
          gstPercent: effectivePlatformGstPercent(settings),
        };
      }
    } catch {
      // Keep default fallback when settings table/mock is absent.
    }

    let classRow: (typeof DEFAULT_VEHICLE_CLASSES)[number] | null = null;
    try {
      const dbClass = await this.prisma.vehicleClassConfig?.findUnique?.({
        where: { code: classCode },
      });
      if (dbClass) {
        classRow = {
          code: dbClass.code,
          name: dbClass.name,
          rank: dbClass.rank,
          maxChargeableWeightKg: dbClass.maxChargeableWeightKg,
          maxLengthCm: dbClass.maxLengthCm,
          maxWidthCm: dbClass.maxWidthCm,
          maxHeightCm: dbClass.maxHeightCm,
          minLicenceClass: dbClass.minLicenceClass,
          isActive: dbClass.isActive,
          perKmRateCents: dbClass.perKmRateCents,
          hourlyRateCents: dbClass.hourlyRateCents,
          perKmMinBaseCents: dbClass.perKmMinBaseCents,
          hourlyMinBaseCents: dbClass.hourlyMinBaseCents,
          perKmGuidanceMinCents: dbClass.perKmGuidanceMinCents,
          perKmGuidanceMaxCents: dbClass.perKmGuidanceMaxCents,
          hourlyGuidanceMinCents: dbClass.hourlyGuidanceMinCents,
          hourlyGuidanceMaxCents: dbClass.hourlyGuidanceMaxCents,
        };
      }
    } catch {
      // Fall back to DEFAULT_VEHICLE_CLASSES inside resolveClassRates.
    }

    const rates = resolveClassRates(classCode, classRow, legacy);
    const rfBd =
      job.rateFloorBreakdown && typeof job.rateFloorBreakdown === 'object'
        ? (job.rateFloorBreakdown as Record<string, unknown>)
        : null;
    const bodyLoadingPct =
      typeof rfBd?.bodyLoadingPct === 'number' ? rfBd.bodyLoadingPct : 0;
    const labourAddExGstCents =
      typeof rfBd?.labourAddCents === 'number' ? rfBd.labourAddCents : 0;
    const globalFloor =
      job.pricingModel === 'HOURLY' ? legacy.hourlyMinBaseCents : legacy.perKmMinBaseCents;

    const reconstructed = buildEstimateBreakdown({
      pricingModel: job.pricingModel,
      rates,
      distanceKm: job.routeDistanceKm ?? 0,
      billableHours: job.billableHours,
      hourlyMinFloorHours: legacy.hourlyMinFloorHours,
      globalHardFloorCents: globalFloor,
      gstPercent: legacy.gstPercent,
      bodyLoadingPct,
      labourAddExGstCents,
      rateFloorIncGstCents: job.rateFloorIncGstCents ?? null,
      routeDurationMinutes: job.routeDurationMinutes ?? null,
      routeFatigueBreakMinutes: job.routeFatigueBreakMinutes ?? null,
      isReconstructed: true,
    });

    return {
      ...reconstructed,
      storedMismatch: reconstructed.finalIncGstCents !== job.estimateIncGstCents,
    };
  }

  async hardDeleteJob(id: string, actorId: string) {
    this.ensureDatabase();
    const job = await this.prisma.job.findUnique({
      where: { id },
      include: {
        trip: { select: { id: true } },
        assignment: { select: { id: true, proposalId: true } },
      },
    });
    if (!job) throw new NotFoundException('Job not found');
    if (!this.canHardDeleteJob(job.status)) {
      throw new BadRequestException({
        message:
          'Hard delete is only for draft, cancelled, or expired jobs. Use soft delete instead.',
        code: 'JOB_HARD_DELETE_NOT_ALLOWED',
        status: job.status,
      });
    }

    // ATO 5-7 year tax record retention: never hard-delete jobs with succeeded payment events or paid settlement lines.
    const [paidPaymentCount, paidSettlementCount] = await Promise.all([
      this.prisma.paymentEvent.count({
        where: { jobId: id, status: 'SUCCEEDED' },
      }),
      this.prisma.settlementLine.count({
        where: { jobId: id, status: 'PAID' },
      }),
    ]);
    if (paidPaymentCount > 0 || paidSettlementCount > 0) {
      throw new BadRequestException({
        message:
          'Cannot hard-delete a job with recorded payment or settlement history (ATO tax record retention). Keep it archived/cancelled instead.',
        code: 'JOB_HAS_FINANCIAL_RECORDS',
      });
    }

    await this.prisma.$transaction(async (tx) => {
      if (job.trip) {
        await tx.surcharge.deleteMany({ where: { tripId: job.trip.id } });
        await tx.tripLocationSample.deleteMany({ where: { tripId: job.trip.id } });
        await tx.tripStopProgress.deleteMany({ where: { tripId: job.trip.id } });
        await tx.tripException.updateMany({
          where: { tripId: job.trip.id },
          data: { tripId: null },
        });
        await tx.trip.delete({ where: { id: job.trip.id } });
      }
      await tx.tripException.deleteMany({ where: { jobId: id } });
      await tx.surcharge.deleteMany({ where: { jobId: id } });
      if (job.assignment) {
        await tx.assignment.delete({ where: { id: job.assignment.id } });
      }
      await tx.proposal.deleteMany({ where: { jobId: id } });
      await tx.paymentEvent.deleteMany({ where: { jobId: id } });
      await tx.settlementLine.deleteMany({ where: { jobId: id } });
      await tx.job.delete({ where: { id } });
    });

    await this.audit.recordPlatform({
      action: AuditAction.JOB_DELETED,
      actorAdminId: actorId,
      entityType: 'Job',
      entityId: id,
      metadata: {
        previousStatus: job.status,
        title: job.title,
        senderCompanyId: job.senderCompanyId,
        hard: true,
      },
    });

    return { id, deleted: true as const, mode: 'hard' as const };
  }

  async softDeleteJob(id: string, actorId: string) {
    this.ensureDatabase();
    const job = await this.prisma.job.findUnique({
      where: { id },
      include: {
        trip: { select: { id: true, status: true } },
        assignment: { select: { id: true, status: true } },
      },
    });
    if (!job) throw new NotFoundException('Job not found');
    if (!this.canSoftDeleteJob(job.status)) {
      throw new BadRequestException({
        message: 'Job is already closed and cannot be soft-deleted',
        code: 'JOB_SOFT_DELETE_NOT_ALLOWED',
        status: job.status,
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.proposal.updateMany({
        where: { jobId: id, status: ProposalStatus.SUBMITTED },
        data: { status: ProposalStatus.EXPIRED },
      });
      if (
        job.assignment &&
        job.assignment.status !== AssignmentStatus.CANCELLED &&
        job.assignment.status !== AssignmentStatus.COMPLETED
      ) {
        await tx.assignment.update({
          where: { id: job.assignment.id },
          data: { status: AssignmentStatus.CANCELLED },
        });
      }
      if (
        job.trip &&
        job.trip.status !== TripStatus.COMPLETED &&
        job.trip.status !== TripStatus.CANCELLED
      ) {
        await tx.trip.update({
          where: { id: job.trip.id },
          data: { status: TripStatus.CANCELLED },
        });
      }
      await tx.job.update({
        where: { id },
        data: { status: JobStatus.CANCELLED },
      });
    });

    await this.audit.recordPlatform({
      action: AuditAction.JOB_CANCELLED,
      actorAdminId: actorId,
      entityType: 'Job',
      entityId: id,
      metadata: {
        previousStatus: job.status,
        title: job.title,
        soft: true,
      },
    });

    return {
      id,
      deleted: false as const,
      mode: 'soft' as const,
      status: JobStatus.CANCELLED,
    };
  }

  async revealJobCarrier(
    jobId: string,
    reason: string,
    actor: { id: string; email?: string; role?: string },
  ) {
    this.ensureDatabase();
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        title: true,
        assignment: {
          select: {
            id: true,
            carrierCompany: {
              select: {
                id: true,
                legalName: true,
                tradingName: true,
                abn: true,
                email: true,
                phone: true,
                invoiceAddressLine1: true,
                invoiceSuburb: true,
                invoiceState: true,
                invoicePostcode: true,
              },
            },
          },
        },
      },
    });
    if (!job) throw new NotFoundException('Job not found');
    const carrier = job.assignment?.carrierCompany;
    if (!carrier) {
      throw new NotFoundException('No carrier is assigned to this job');
    }

    const revealedAt = new Date().toISOString();
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_IDENTITY_REVEALED,
      actorAdminId: actor.id,
      entityType: 'Job',
      entityId: job.id,
      metadata: {
        jobId: job.id,
        jobTitle: job.title,
        carrierCompanyId: carrier.id,
        carrierAbn: carrier.abn,
        reason,
        actorEmail: actor.email ?? null,
        actorRole: actor.role ?? null,
        revealedAt,
      },
    });

    const address = [
      carrier.invoiceAddressLine1,
      [carrier.invoiceSuburb, carrier.invoiceState, carrier.invoicePostcode]
        .filter(Boolean)
        .join(' '),
    ]
      .filter(Boolean)
      .join(', ');

    return {
      jobId: job.id,
      revealedAt,
      reason,
      carrier: {
        id: carrier.id,
        legalName: carrier.legalName,
        tradingName: carrier.tradingName,
        abn: carrier.abn,
        email: carrier.email,
        phone: carrier.phone,
        address: address || null,
      },
    };
  }

  private async ensurePlatformSettings() {
    return this.prisma.platformSettings.upsert({
      where: { id: 'default' },
      create: { id: 'default' },
      update: {},
    });
  }

  private async loadGeofencePolicySnapshot() {
    const pv = await this.prisma.policyVersion?.findFirst?.({
      where: { key: 'geofence.v1', publishedAt: { not: null } },
      orderBy: { version: 'desc' },
    });
    return parseGeofencePolicy(pv?.payload);
  }

  async getPlatformSettings() {
    this.ensureDatabase();
    const row = await this.ensurePlatformSettings();
    const waitPolicy = await this.loadGeofencePolicySnapshot();
    return {
      id: row.id,
      enableStateMasterTier: (row as any).enableStateMasterTier ?? false,
      rescueDiscountPercent: row.rescueDiscountPercent,
      rescueCarrierBonusPercent: (row as { rescueCarrierBonusPercent?: number }).rescueCarrierBonusPercent ?? 5,
      rescueMinPlatformPercent: (row as { rescueMinPlatformPercent?: number }).rescueMinPlatformPercent ?? 5,
      marketplaceRelistSlaMs: row.marketplaceRelistSlaMs,
      driverUnavailableScoreDelta: row.driverUnavailableScoreDelta,
      carrierMarketplaceReleaseScoreDelta: row.carrierMarketplaceReleaseScoreDelta,
      carrierClearingDays: row.carrierClearingDays ?? 7,
      gstPercent: row.gstPercent ?? 10.0,
      perKmRateCents: (row as any).perKmRateCents ?? 250,
      perKmMinBaseCents: (row as any).perKmMinBaseCents ?? 5000,
      hourlyRateCents: (row as any).hourlyRateCents ?? 8000,
      hourlyMinFloorHours: (row as any).hourlyMinFloorHours ?? 4.0,
      hourlyMinBaseCents: (row as any).hourlyMinBaseCents ?? 20000,
      settlementCycleCadenceDays: (row as any).settlementCycleCadenceDays ?? 14,
      settlementCutoffHour: (row as any).settlementCutoffHour ?? 4,
      senderPlatformFeePercent: (row as any).senderPlatformFeePercent ?? 0,
      senderPlatformFeeMode: (row as any).senderPlatformFeeMode ?? 'EXCLUSIVE',
      minPlatformPercent: (row as any).minPlatformPercent ?? 10,
      freeWaitPickupMinutes: waitPolicy.freeWaitPickupMinutes,
      freeWaitDropMinutes: waitPolicy.freeWaitDropMinutes,
      waitingCentsPerMinuteIncGst: waitPolicy.waitingCentsPerMinuteIncGst,
      cloxLegalName:
        row.cloxLegalName ?? 'Achieve Global Enterprises Pty Ltd, trading as Clox',
      cloxAbn: row.cloxAbn ?? '48 626 269 387',
      cloxGstRegistered: row.cloxGstRegistered ?? true,
      cloxAddress: row.cloxAddress ?? null,
      cloxInvoiceEmail: row.cloxInvoiceEmail ?? null,
      cloxPaymentTermsUrl: row.cloxPaymentTermsUrl ?? null,
      cloxGoverningState: row.cloxGoverningState ?? 'Victoria',
      surchargesIncludedInSplit: row.surchargesIncludedInSplit ?? true,
      serrExportEnabled: row.serrExportEnabled ?? false,
      updatedAt: row.updatedAt,
    };
  }

  async patchPlatformSettings(input: PlatformSettingsPatchInput, actorAdminId: string) {
    this.ensureDatabase();
    await this.ensurePlatformSettings();
    const data: Prisma.PlatformSettingsUpdateInput = {};
    if (input.enableStateMasterTier !== undefined) {
      (data as any).enableStateMasterTier = input.enableStateMasterTier;
    }
    if (input.rescueDiscountPercent !== undefined) {
      data.rescueDiscountPercent = input.rescueDiscountPercent;
    }
    if (input.rescueCarrierBonusPercent !== undefined) {
      data.rescueCarrierBonusPercent = input.rescueCarrierBonusPercent;
    }
    if (input.rescueMinPlatformPercent !== undefined) {
      data.rescueMinPlatformPercent = input.rescueMinPlatformPercent;
    }
    if (input.marketplaceRelistSlaMs !== undefined) {
      data.marketplaceRelistSlaMs = input.marketplaceRelistSlaMs;
    }
    if (input.driverUnavailableScoreDelta !== undefined) {
      data.driverUnavailableScoreDelta = input.driverUnavailableScoreDelta;
    }
    if (input.carrierMarketplaceReleaseScoreDelta !== undefined) {
      data.carrierMarketplaceReleaseScoreDelta = input.carrierMarketplaceReleaseScoreDelta;
    }
    if (input.carrierClearingDays !== undefined) {
      data.carrierClearingDays = input.carrierClearingDays;
    }
    if (input.gstPercent !== undefined) {
      data.gstPercent = input.gstPercent;
    }
    if (input.perKmRateCents !== undefined) {
      (data as any).perKmRateCents = input.perKmRateCents;
    }
    if (input.perKmMinBaseCents !== undefined) {
      (data as any).perKmMinBaseCents = input.perKmMinBaseCents;
    }
    if (input.hourlyRateCents !== undefined) {
      (data as any).hourlyRateCents = input.hourlyRateCents;
    }
    if (input.hourlyMinFloorHours !== undefined) {
      (data as any).hourlyMinFloorHours = input.hourlyMinFloorHours;
    }
    if (input.hourlyMinBaseCents !== undefined) {
      (data as any).hourlyMinBaseCents = input.hourlyMinBaseCents;
    }
    if (input.settlementCycleCadenceDays !== undefined) {
      (data as any).settlementCycleCadenceDays = input.settlementCycleCadenceDays;
    }
    if (input.settlementCutoffHour !== undefined) {
      (data as any).settlementCutoffHour = input.settlementCutoffHour;
    }
    if (input.senderPlatformFeePercent !== undefined) {
      (data as any).senderPlatformFeePercent = input.senderPlatformFeePercent;
    }
    if (input.senderPlatformFeeMode !== undefined) {
      (data as any).senderPlatformFeeMode = input.senderPlatformFeeMode;
    }
    if (input.minPlatformPercent !== undefined) {
      (data as any).minPlatformPercent = input.minPlatformPercent;
    }
    if (input.cloxLegalName !== undefined) {
      data.cloxLegalName = input.cloxLegalName;
    }
    if (input.cloxAbn !== undefined) {
      data.cloxAbn = input.cloxAbn;
    }
    if (input.cloxGstRegistered !== undefined) {
      data.cloxGstRegistered = input.cloxGstRegistered;
    }
    if (input.cloxAddress !== undefined) {
      data.cloxAddress = input.cloxAddress;
    }
    if (input.cloxInvoiceEmail !== undefined) {
      data.cloxInvoiceEmail = input.cloxInvoiceEmail;
    }
    if (input.cloxPaymentTermsUrl !== undefined) {
      data.cloxPaymentTermsUrl = input.cloxPaymentTermsUrl;
    }
    if (input.cloxGoverningState !== undefined) {
      data.cloxGoverningState = input.cloxGoverningState;
    }
    if (input.surchargesIncludedInSplit !== undefined) {
      data.surchargesIncludedInSplit = input.surchargesIncludedInSplit;
    }
    if (input.serrExportEnabled !== undefined) {
      data.serrExportEnabled = input.serrExportEnabled;
    }
    const updated = await this.prisma.platformSettings.update({
      where: { id: 'default' },
      data,
    });

    const hasWaitPatch =
      input.freeWaitPickupMinutes !== undefined ||
      input.freeWaitDropMinutes !== undefined ||
      input.waitingCentsPerMinuteIncGst !== undefined;
    let waitPolicy = await this.loadGeofencePolicySnapshot();
    if (hasWaitPatch && this.prisma.policyVersion?.upsert) {
      const clearSecondsOverride =
        input.freeWaitPickupMinutes !== undefined ||
        input.freeWaitDropMinutes !== undefined;
      const nextPayload = {
        ...DEFAULT_GEOFENCE_POLICY,
        ...waitPolicy,
        ...(clearSecondsOverride ? { freeWaitSecondsOverride: null } : {}),
        ...(input.freeWaitPickupMinutes !== undefined
          ? { freeWaitPickupMinutes: input.freeWaitPickupMinutes }
          : {}),
        ...(input.freeWaitDropMinutes !== undefined
          ? { freeWaitDropMinutes: input.freeWaitDropMinutes }
          : {}),
        ...(input.waitingCentsPerMinuteIncGst !== undefined
          ? { waitingCentsPerMinuteIncGst: input.waitingCentsPerMinuteIncGst }
          : {}),
      };
      await this.prisma.policyVersion.upsert({
        where: { key_version: { key: 'geofence.v1', version: 1 } },
        update: {
          payload: nextPayload as unknown as Prisma.InputJsonValue,
          publishedAt: new Date(),
        },
        create: {
          key: 'geofence.v1',
          version: 1,
          payload: nextPayload as unknown as Prisma.InputJsonValue,
          publishedAt: new Date(),
        },
      });
      waitPolicy = parseGeofencePolicy(nextPayload);
    }

    await this.audit.recordPlatform({
      action: AuditAction.PLATFORM_SETTINGS_UPDATED,
      actorAdminId,
      entityType: 'PlatformSettings',
      entityId: 'default',
      metadata: input,
    });
    return {
      id: updated.id,
      enableStateMasterTier: Boolean((updated as any).enableStateMasterTier),
      rescueDiscountPercent: updated.rescueDiscountPercent,
      rescueCarrierBonusPercent: (updated as { rescueCarrierBonusPercent?: number }).rescueCarrierBonusPercent ?? 5,
      rescueMinPlatformPercent: (updated as { rescueMinPlatformPercent?: number }).rescueMinPlatformPercent ?? 5,
      marketplaceRelistSlaMs: updated.marketplaceRelistSlaMs,
      driverUnavailableScoreDelta: updated.driverUnavailableScoreDelta,
      carrierMarketplaceReleaseScoreDelta: updated.carrierMarketplaceReleaseScoreDelta,
      carrierClearingDays: updated.carrierClearingDays ?? 7,
      gstPercent: updated.gstPercent ?? 10.0,
      perKmRateCents: (updated as any).perKmRateCents ?? 250,
      perKmMinBaseCents: (updated as any).perKmMinBaseCents ?? 5000,
      hourlyRateCents: (updated as any).hourlyRateCents ?? 8000,
      hourlyMinFloorHours: (updated as any).hourlyMinFloorHours ?? 4.0,
      hourlyMinBaseCents: (updated as any).hourlyMinBaseCents ?? 20000,
      settlementCycleCadenceDays: (updated as any).settlementCycleCadenceDays ?? 14,
      settlementCutoffHour: (updated as any).settlementCutoffHour ?? 4,
      senderPlatformFeePercent: (updated as any).senderPlatformFeePercent ?? 0,
      senderPlatformFeeMode: (updated as any).senderPlatformFeeMode ?? 'EXCLUSIVE',
      minPlatformPercent: (updated as any).minPlatformPercent ?? 10,
      freeWaitPickupMinutes: waitPolicy.freeWaitPickupMinutes,
      freeWaitDropMinutes: waitPolicy.freeWaitDropMinutes,
      waitingCentsPerMinuteIncGst: waitPolicy.waitingCentsPerMinuteIncGst,
      updatedAt: updated.updatedAt,
    };
  }

  async listVehicleClasses(): Promise<VehicleClassDto[]> {
    this.ensureDatabase();
    const existing = await this.prisma.vehicleClassConfig.findMany({
      select: { code: true },
    });
    const have = new Set(existing.map((r) => r.code));
    for (const c of DEFAULT_VEHICLE_CLASSES) {
      if (have.has(c.code)) continue;
      await this.prisma.vehicleClassConfig.create({
        data: vehicleClassConfigWriteData(c),
      });
    }
    const rows = await this.prisma.vehicleClassConfig.findMany({
      orderBy: { rank: 'asc' },
    });

    return rows.map((r) => this.mapVehicleClassDto(r));
  }

  private mapVehicleClassDto(r: {
    id: string;
    code: string;
    name: string;
    rank: number;
    maxChargeableWeightKg: number;
    maxLengthCm: number;
    maxWidthCm: number;
    maxHeightCm: number;
    minLicenceClass: string;
    suggestedGvmKg: number;
    suggestedTareKg: number;
    isActive: boolean;
    perKmRateCents?: number | null;
    hourlyRateCents?: number | null;
    perKmMinBaseCents?: number | null;
    hourlyMinBaseCents?: number | null;
    perKmGuidanceMinCents?: number | null;
    perKmGuidanceMaxCents?: number | null;
    hourlyGuidanceMinCents?: number | null;
    hourlyGuidanceMaxCents?: number | null;
    freeWaitPickupMinutes?: number | null;
    freeWaitDropMinutes?: number | null;
    waitingCentsPerMinuteIncGst?: number | null;
    createdAt: Date;
    updatedAt: Date;
  }): VehicleClassDto {
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      rank: r.rank,
      maxChargeableWeightKg: r.maxChargeableWeightKg,
      maxLengthCm: r.maxLengthCm,
      maxWidthCm: r.maxWidthCm,
      maxHeightCm: r.maxHeightCm,
      minLicenceClass: r.minLicenceClass,
      suggestedGvmKg: r.suggestedGvmKg,
      suggestedTareKg: r.suggestedTareKg,
      isActive: r.isActive,
      perKmRateCents: r.perKmRateCents ?? null,
      hourlyRateCents: r.hourlyRateCents ?? null,
      perKmMinBaseCents: r.perKmMinBaseCents ?? null,
      hourlyMinBaseCents: r.hourlyMinBaseCents ?? null,
      perKmGuidanceMinCents: r.perKmGuidanceMinCents ?? null,
      perKmGuidanceMaxCents: r.perKmGuidanceMaxCents ?? null,
      hourlyGuidanceMinCents: r.hourlyGuidanceMinCents ?? null,
      hourlyGuidanceMaxCents: r.hourlyGuidanceMaxCents ?? null,
      freeWaitPickupMinutes: r.freeWaitPickupMinutes ?? null,
      freeWaitDropMinutes: r.freeWaitDropMinutes ?? null,
      waitingCentsPerMinuteIncGst: r.waitingCentsPerMinuteIncGst ?? null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  async createVehicleClass(input: VehicleClassCreateInput, actorAdminId: string): Promise<VehicleClassDto> {
    this.ensureDatabase();
    const existing = await this.prisma.vehicleClassConfig.findUnique({
      where: { code: input.code },
    });
    if (existing) {
      throw new ConflictException(`A vehicle class with code '${input.code}' already exists`);
    }

    const row = await this.prisma.vehicleClassConfig.create({
      data: {
        code: input.code,
        name: input.name,
        rank: input.rank,
        maxChargeableWeightKg: input.maxChargeableWeightKg,
        maxLengthCm: input.maxLengthCm,
        maxWidthCm: input.maxWidthCm,
        maxHeightCm: input.maxHeightCm,
        minLicenceClass: input.minLicenceClass,
        suggestedGvmKg: input.suggestedGvmKg,
        suggestedTareKg: input.suggestedTareKg,
        isActive: input.isActive ?? true,
        perKmRateCents: input.perKmRateCents ?? null,
        hourlyRateCents: input.hourlyRateCents ?? null,
        perKmMinBaseCents: input.perKmMinBaseCents ?? null,
        hourlyMinBaseCents: input.hourlyMinBaseCents ?? null,
        perKmGuidanceMinCents: input.perKmGuidanceMinCents ?? null,
        perKmGuidanceMaxCents: input.perKmGuidanceMaxCents ?? null,
        hourlyGuidanceMinCents: input.hourlyGuidanceMinCents ?? null,
        hourlyGuidanceMaxCents: input.hourlyGuidanceMaxCents ?? null,
        freeWaitPickupMinutes: input.freeWaitPickupMinutes ?? null,
        freeWaitDropMinutes: input.freeWaitDropMinutes ?? null,
        waitingCentsPerMinuteIncGst: input.waitingCentsPerMinuteIncGst ?? null,
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.VEHICLE_CLASS_CREATED,
      actorAdminId,
      entityType: 'VehicleClassConfig',
      entityId: row.id,
      metadata: input,
    });

    return this.mapVehicleClassDto(row);
  }

  async updateVehicleClass(
    id: string,
    input: VehicleClassUpdateInput,
    actorAdminId: string,
  ): Promise<VehicleClassDto> {
    this.ensureDatabase();
    const existing = await this.prisma.vehicleClassConfig.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException('Vehicle class not found');
    }

    const row = await this.prisma.vehicleClassConfig.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.rank !== undefined ? { rank: input.rank } : {}),
        ...(input.maxChargeableWeightKg !== undefined
          ? { maxChargeableWeightKg: input.maxChargeableWeightKg }
          : {}),
        ...(input.maxLengthCm !== undefined ? { maxLengthCm: input.maxLengthCm } : {}),
        ...(input.maxWidthCm !== undefined ? { maxWidthCm: input.maxWidthCm } : {}),
        ...(input.maxHeightCm !== undefined ? { maxHeightCm: input.maxHeightCm } : {}),
        ...(input.minLicenceClass !== undefined ? { minLicenceClass: input.minLicenceClass } : {}),
        ...(input.suggestedGvmKg !== undefined ? { suggestedGvmKg: input.suggestedGvmKg } : {}),
        ...(input.suggestedTareKg !== undefined ? { suggestedTareKg: input.suggestedTareKg } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(input.perKmRateCents !== undefined ? { perKmRateCents: input.perKmRateCents } : {}),
        ...(input.hourlyRateCents !== undefined ? { hourlyRateCents: input.hourlyRateCents } : {}),
        ...(input.perKmMinBaseCents !== undefined
          ? { perKmMinBaseCents: input.perKmMinBaseCents }
          : {}),
        ...(input.hourlyMinBaseCents !== undefined
          ? { hourlyMinBaseCents: input.hourlyMinBaseCents }
          : {}),
        ...(input.perKmGuidanceMinCents !== undefined
          ? { perKmGuidanceMinCents: input.perKmGuidanceMinCents }
          : {}),
        ...(input.perKmGuidanceMaxCents !== undefined
          ? { perKmGuidanceMaxCents: input.perKmGuidanceMaxCents }
          : {}),
        ...(input.hourlyGuidanceMinCents !== undefined
          ? { hourlyGuidanceMinCents: input.hourlyGuidanceMinCents }
          : {}),
        ...(input.hourlyGuidanceMaxCents !== undefined
          ? { hourlyGuidanceMaxCents: input.hourlyGuidanceMaxCents }
          : {}),
        ...(input.freeWaitPickupMinutes !== undefined
          ? { freeWaitPickupMinutes: input.freeWaitPickupMinutes }
          : {}),
        ...(input.freeWaitDropMinutes !== undefined
          ? { freeWaitDropMinutes: input.freeWaitDropMinutes }
          : {}),
        ...(input.waitingCentsPerMinuteIncGst !== undefined
          ? { waitingCentsPerMinuteIncGst: input.waitingCentsPerMinuteIncGst }
          : {}),
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.VEHICLE_CLASS_UPDATED,
      actorAdminId,
      entityType: 'VehicleClassConfig',
      entityId: row.id,
      metadata: input,
    });

    return this.mapVehicleClassDto(row);
  }

  async deleteVehicleClass(
    id: string,
    actorAdminId: string,
  ): Promise<{ success: boolean; deletedCode: string }> {
    this.ensureDatabase();
    const existing = await this.prisma.vehicleClassConfig.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException('Vehicle class not found');
    }

    const vehicleCount = await this.prisma.vehicle.count({
      where: { vehicleClass: existing.code },
    });
    if (vehicleCount > 0) {
      throw new BadRequestException({
        message: `Cannot delete vehicle class '${existing.code}' because it is in use by ${vehicleCount} vehicle(s). Deactivate it instead.`,
        code: 'VEHICLE_CLASS_IN_USE',
      });
    }

    const jobCount = await this.prisma.job.count({
      where: {
        OR: [
          { minVehicleClass: existing.code },
          { recommendedVehicleClass: existing.code },
        ],
      },
    });
    if (jobCount > 0) {
      throw new BadRequestException({
        message: `Cannot delete vehicle class '${existing.code}' because it is referenced by ${jobCount} job(s). Deactivate it instead.`,
        code: 'VEHICLE_CLASS_IN_USE',
      });
    }

    await this.prisma.vehicleClassConfig.delete({
      where: { id },
    });

    await this.audit.recordPlatform({
      action: AuditAction.VEHICLE_CLASS_DELETED,
      actorAdminId,
      entityType: 'VehicleClassConfig',
      entityId: id,
      metadata: { code: existing.code, name: existing.name },
    });

    return { success: true, deletedCode: existing.code };
  }
}

function csvEscape(value: string): string {
  // Neutralize CSV formula injection in spreadsheet apps (Excel / Google Sheets).
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
