import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AssignmentStatus,
  CompanyType,
  ComplianceDocStatus,
  ComplianceDocType,
  DriverStatus,
  JobStatus,
  NotificationType,
  PaymentEventStatus,
  PaymentEventType,
  PlatformRole,
  ProposalStatus,
  TripExceptionStatus,
  TripStatus,
  VehicleStatus,
} from '@prisma/client';
import {
  assertUnitsComplete,
  defaultCombinationConfigForClass,
  formatUnitRoles,
  pickBestRwcDocForUnit,
  RWC_BID_READY_STATUSES,
  type CombinationConfigCode,
  type VehicleUnitRoleCode,
} from '../carrier/vehicle-units.util';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { AuditAction, type ProposalSubmitInput } from '../../shared/types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CarrierService } from '../carrier/carrier.service';
import { JobsService } from '../jobs/jobs.service';
import { RateFloorService } from '../rate-floor/rate-floor.service';
import { exGstToIncGstCents } from '../rate-floor/rate-floor.calc';
import { inferJobBodyCode } from '../rate-floor/rate-floor.body';
import { applyGstCents } from '../jobs/class-pricing.util';
import { effectivePlatformGstPercent } from '../trips/geofence.util';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RevenueSplitService } from '../settlements/revenue-split.service';
import {
  assertAssignmentCompliance,
  evaluateDriverLicenceFields,
} from '../jobs/assignment-gates';
import { buildStopLoadProfile } from '../jobs/job-stop-load.util';
import {
  assertCrewNotBusyElsewhere,
  assertDriverAvailabilityForWindow,
  calculateJobExecutionWindow,
  checkDriverAvailabilityForWindow,
} from './driver-schedule.util';
import {
  DEFAULT_VEHICLE_CLASSES,
  gstSplitFromIncCents,
  isVehicleAdequateForJob,
  isVehicleClassAdequate,
  loadVehicleClassMaps,
  type VehicleClassSpec,
} from '../jobs/job-pricing.util';
import {
  carrierShareOfSettlementGrossCents,
  effectiveRescueCarrierPercent,
  expectedCarrierNetFromProposalBase,
  minCarrierNetClearingProposalBase,
  proposalBaseFromTargetCarrierNet,
  RESCUE_MIN_PLATFORM_PERCENT_DEFAULT,
  type SenderPlatformFeeMode,
} from '../settlements/revenue-split.types';
import { evaluateCarrierJobMatch } from './matching.eligibility';
import { resolveProposalMinBaseCents } from './proposal-min-base.util';

@Injectable()
export class MatchingService {
  private readonly logger = new Logger(MatchingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly carrierService: CarrierService,
    private readonly jobsService: JobsService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly inbox?: InAppNotificationsService,
    @Optional() private readonly revenueSplit?: RevenueSplitService,
    @Optional() private readonly rateFloor?: RateFloorService,
  ) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  private async getActiveVehicleClasses(): Promise<VehicleClassSpec[]> {
    if (typeof this.jobsService?.getActiveVehicleClasses === 'function') {
      return this.jobsService.getActiveVehicleClasses();
    }
    return DEFAULT_VEHICLE_CLASSES;
  }

  private async getPlatformGstPercent(): Promise<number> {
    try {
      const settings = await this.prisma.platformSettings.findUnique({
        where: { id: 'default' },
        select: { gstPercent: true, cloxGstRegistered: true },
      });
      return effectivePlatformGstPercent(settings);
    } catch {
      return 10.0;
    }
  }

  private async getRescueMinPlatformPercent(): Promise<number> {
    if (this.revenueSplit && typeof this.revenueSplit.getRescueSettings === 'function') {
      const s = await this.revenueSplit.getRescueSettings();
      return s.rescueMinPlatformPercent;
    }
    try {
      const row = await this.prisma.platformSettings?.findUnique?.({
        where: { id: 'default' },
        select: { rescueMinPlatformPercent: true },
      });
      return row?.rescueMinPlatformPercent ?? RESCUE_MIN_PLATFORM_PERCENT_DEFAULT;
    } catch {
      return RESCUE_MIN_PLATFORM_PERCENT_DEFAULT;
    }
  }

  /** Latest captured, unrefunded fare charge for a marketplace rescue re-list (fixed-fare reuse). */
  private async findPriorHeldCharge(jobId: string): Promise<{
    id: string;
    amountIncGstCents: number;
  } | null> {
    try {
      const row = await this.prisma.paymentEvent?.findFirst?.({
        where: {
          jobId,
          type: PaymentEventType.CHARGE,
          status: PaymentEventStatus.SUCCEEDED,
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, amountIncGstCents: true, createdAt: true },
      });
      if (!row || row.amountIncGstCents <= 0) return null;
      // Never reuse a charge that has already been refunded.
      const refund = await this.prisma.paymentEvent?.findFirst?.({
        where: {
          jobId,
          type: PaymentEventType.REFUND,
          status: PaymentEventStatus.SUCCEEDED,
          ...(row.createdAt ? { createdAt: { gte: row.createdAt } } : {}),
        },
        select: { id: true },
      });
      if (refund) return null;
      return { id: row.id, amountIncGstCents: row.amountIncGstCents };
    } catch {
      return null;
    }
  }

  /** Carrier company IDs that previously released each job to marketplace (prevents self-rescue bonus farming). */
  private async findReleasedCarrierIdsByJob(
    jobIds: string[],
  ): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (jobIds.length === 0) return out;
    try {
      const rows = await this.prisma.tripException?.findMany?.({
        where: {
          jobId: { in: jobIds },
          status: TripExceptionStatus.RESOLVED_RELISTED,
        },
        select: { jobId: true, companyId: true },
      });
      for (const r of rows ?? []) {
        if (!r.jobId || !r.companyId) continue;
        let set = out.get(r.jobId);
        if (!set) {
          set = new Set<string>();
          out.set(r.jobId, set);
        }
        set.add(r.companyId);
      }
    } catch {
      // Fallback when tripException table/mock is absent.
    }
    return out;
  }

  /**
   * Live hard floor for the bid vehicle class, falling back to job snapshot.
   */
  private async resolveHardFloorForBid(params: {
    job: {
      id: string;
      routeDistanceKm: number | null;
      billableHours: number | null;
      pickupAt: Date | null;
      dropoffWindowStart?: string | null;
      dropoffWindowEnd?: string | null;
      requiresReefer: boolean;
      requiresDg: boolean;
      requiresMezzanineFloor?: boolean | null;
      isBackhaul?: boolean | null;
      loadTypeSubtypes?: string[];
      siteFacility?: string | null;
      deadWeightKg?: number | null;
      requiredTrailerBodyType?: string | null;
      rateFloorIncGstCents?: number | null;
      rateFloorExGstCents?: number | null;
      rateFloorVersionId?: string | null;
      rateFloorBreakdown?: unknown;
      stops?: Array<{ stopType: string; state?: string | null }>;
    };
    vehicleClass: string;
    pricingModel: 'PER_KM' | 'HOURLY';
    /** Set true for advisory larger-truck cost checks so a job-level override does not mask it. */
    ignoreJobOverride?: boolean;
  }): Promise<{
    hardFloorInc: number | null;
    hardFloorEx: number | null;
    hardFloorVersionId: string | null;
    hardFloorBreakdown: Record<string, unknown> | null;
  }> {
    let hardFloorInc: number | null =
      !params.ignoreJobOverride &&
      params.job.rateFloorIncGstCents != null &&
      params.job.rateFloorIncGstCents > 0
        ? params.job.rateFloorIncGstCents
        : null;
    let hardFloorEx: number | null = !params.ignoreJobOverride
      ? (params.job.rateFloorExGstCents ?? null)
      : null;
    let hardFloorVersionId: string | null = !params.ignoreJobOverride
      ? (params.job.rateFloorVersionId ?? null)
      : null;
    let hardFloorBreakdown: Record<string, unknown> | null = !params.ignoreJobOverride
      ? ((params.job.rateFloorBreakdown as Record<string, unknown> | null) ?? null)
      : null;
    if (this.rateFloor) {
      try {
        const pickupStop =
          params.job.stops?.find((s) => s.stopType === 'PICKUP') ??
          params.job.stops?.[0] ??
          null;
        const resolvedBodyCode = inferJobBodyCode({
          vehicleClassCode: params.vehicleClass,
          loadTypeSubtypes: params.job.loadTypeSubtypes,
          siteFacility: params.job.siteFacility,
          deadWeightKg: params.job.deadWeightKg,
          requiredTrailerBodyType: params.job.requiredTrailerBodyType,
        });
        const floor = await this.rateFloor.calculate({
          vehicleClassCode: params.vehicleClass,
          pricingModel: params.pricingModel,
          distanceKm: params.job.routeDistanceKm ?? 0,
          billableHours: params.job.billableHours,
          at: params.job.pickupAt,
          pickupState: pickupStop?.state ?? null,
          bodyCode: resolvedBodyCode,
          requiresReefer: params.job.requiresReefer,
          requiresDg: params.job.requiresDg,
          requiresMezzanineFloor: Boolean(params.job.requiresMezzanineFloor),
          backhaul: params.job.isBackhaul,
          jobId: params.ignoreJobOverride ? null : params.job.id,
        });
        hardFloorInc = floor.floorIncGstCents;
        hardFloorEx = floor.floorExGstCents;
        hardFloorVersionId = floor.versionId;
        hardFloorBreakdown = floor.breakdown;
      } catch (err) {
        // Fail closed when vehicle class or published version is missing (QA-FIN-13).
        const resp = (err as { getResponse?: () => unknown })?.getResponse?.();
        const code =
          typeof resp === 'object' && resp !== null && 'code' in resp
            ? String((resp as { code?: unknown }).code)
            : '';
        if (
          code === 'RATE_FLOOR_CLASS_MISSING' ||
          (code === 'RATE_FLOOR_VERSION_MISSING' && hardFloorInc == null)
        ) {
          throw err;
        }
        // Keep job snapshot for transient non-policy calc errors.
      }
    }
    return { hardFloorInc, hardFloorEx, hardFloorVersionId, hardFloorBreakdown };
  }

  /**
   * Carrier-facing bid minimum for a job + vehicle (same formula as submitProposal).
   */
  async previewBidMinimum(
    principal: AuthenticatedPrincipal,
    jobId: string,
    vehicleId: string,
  ) {
    this.ensureDatabase();
    const eligibility = await this.carrierService.getBidEligibility(principal);
    if (!eligibility.canBid) {
      throw new ForbiddenException({
        message: 'Carrier cannot preview bid minimum until bid-eligible',
        code: 'CARRIER_NOT_BID_ELIGIBLE',
        goNoGo: eligibility.goNoGo,
      });
    }
    const user = await this.requireCarrierCompany(principal);
    const company = user.company!;
    const job = await this.jobsService.assertJobOpenForBidding(jobId);
    const vehicle = await this.prisma.vehicle.findFirst({
      where: {
        id: vehicleId,
        companyId: company.id,
        status: VehicleStatus.ACTIVE,
      },
      select: { id: true, vehicleClass: true },
    });
    if (!vehicle?.vehicleClass) {
      throw new BadRequestException({
        message: 'Active vehicle with class required',
        code: 'VEHICLE_NOT_ACTIVE',
      });
    }
    const vehicleClass = vehicle.vehicleClass;
    const pricingModel = job.pricingModel === 'HOURLY' ? 'HOURLY' : 'PER_KM';
    // Anchor enforced floor to the job's required vehicle class so carriers using
    // larger/repositioning trucks are not forced above the job's fair minimum.
    const floorVehicleClass =
      job.pricingVehicleClass?.trim() || job.minVehicleClass?.trim() || vehicleClass;
    const floorResolved = await this.resolveHardFloorForBid({
      job,
      vehicleClass: floorVehicleClass,
      pricingModel,
    });
    const gstPercent = await this.getPlatformGstPercent();
    const globalFloorEx = await this.jobsService.getMinBaseCents(pricingModel);
    const globalFloorInc = applyGstCents(globalFloorEx, gstPercent);
    const minBidIncGstCents = resolveProposalMinBaseCents({
      globalFloorCents: globalFloorInc,
      hardFloorIncGstCents: floorResolved.hardFloorInc,
      estimateIncGstCents: job.estimateIncGstCents,
      rescueDiscountPercent: job.rescueDiscountPercent,
    });

    const carrierGstRegistered =
      (company as { gstRegistered?: boolean | null }).gstRegistered !== false;
    const baseCarrierPercent = this.revenueSplit
      ? (
          await this.revenueSplit.resolvePercents({
            referredByAdminUserId: null,
            carrierCompanyId: company.id,
            at: new Date(),
          })
        ).percents.carrierPercent
      : 70;
    const jobRescueBonusRaw =
      (job as { rescueCarrierBonusPercent?: number | null }).rescueCarrierBonusPercent ?? 0;
    const isRescueJob = Boolean(
      job.marketplacePriority ||
        (job as { rescuedFromExceptionId?: string | null }).rescuedFromExceptionId ||
        jobRescueBonusRaw > 0,
    );
    if (isRescueJob) {
      const releasedBy = await this.findReleasedCarrierIdsByJob([job.id]);
      if (releasedBy.get(job.id)?.has(company.id)) {
        throw new ForbiddenException({
          message:
            'You cannot re-bid on a job your company released to the marketplace for rescue.',
          code: 'RESCUE_SELF_REBID_BLOCKED',
        });
      }
    }
    const rescueMinPlatformPercent = isRescueJob
      ? await this.getRescueMinPlatformPercent()
      : RESCUE_MIN_PLATFORM_PERCENT_DEFAULT;
    const rescueSplit = effectiveRescueCarrierPercent({
      baseCarrierPercent,
      rescueBonusPercent: isRescueJob ? jobRescueBonusRaw : 0,
      rescueMinPlatformPercent,
    });
    const carrierPercent = rescueSplit.effectiveCarrierPercent;
    const priorCharge = isRescueJob ? await this.findPriorHeldCharge(job.id) : null;

    if (priorCharge) {
      const fixedRescuePayoutCents = carrierShareOfSettlementGrossCents(
        priorCharge.amountIncGstCents,
        carrierPercent,
        { carrierGstRegistered, gstPercent },
      );
      return {
        jobId: job.id,
        vehicleId: vehicle.id,
        vehicleClass,
        floorVehicleClass,
        isFixedFareRescue: true,
        rescueCarrierBonusPercent: rescueSplit.appliedRescueBonusPercent,
        fixedRescuePayoutCents,
        minBidIncGstCents: priorCharge.amountIncGstCents,
        minBidNetToCarrierCents: fixedRescuePayoutCents,
        rateFloorIncGstCents: floorResolved.hardFloorInc,
        rateFloorVersionId: floorResolved.hardFloorVersionId,
        selectedVehicleFloorIncGstCents: null,
        selectedVehicleFloorNetToCarrierCents: null,
        carrierPercent,
        carrierGstRegistered,
        feePercent: 0,
        feeMode: 'INCLUSIVE' as const,
      };
    }

    let feePercent = 0;
    let feeMode: SenderPlatformFeeMode = 'EXCLUSIVE';
    if (this.revenueSplit) {
      const fee = await this.revenueSplit.resolveSenderFee({
        baseIncGstCents: minBidIncGstCents || 10_000,
        senderCompanyId: job.senderCompanyId,
      });
      feePercent = fee.feePercent;
      feeMode = fee.mode;
    }
    const minBidNetToCarrierCents = minCarrierNetClearingProposalBase({
      minBaseIncGstCents: minBidIncGstCents,
      carrierPercent,
      feePercent,
      feeMode,
      carrierGstRegistered,
      gstPercent,
    });

    // Optional non-blocking advisory when the carrier selects a larger truck class
    // whose own cost-recovery floor exceeds the job's enforced floor.
    let selectedVehicleFloorIncGstCents: number | null = null;
    let selectedVehicleFloorNetToCarrierCents: number | null = null;
    if (vehicleClass.toUpperCase() !== floorVehicleClass.toUpperCase()) {
      try {
        const selectedFloor = await this.resolveHardFloorForBid({
          job,
          vehicleClass,
          pricingModel,
          ignoreJobOverride: true,
        });
        if (
          selectedFloor.hardFloorInc != null &&
          selectedFloor.hardFloorInc > minBidIncGstCents
        ) {
          selectedVehicleFloorIncGstCents = selectedFloor.hardFloorInc;
          selectedVehicleFloorNetToCarrierCents = minCarrierNetClearingProposalBase({
            minBaseIncGstCents: selectedFloor.hardFloorInc,
            carrierPercent,
            feePercent,
            feeMode,
            carrierGstRegistered,
            gstPercent,
          });
        }
      } catch {
        // Advisory only — never block preview if the larger class has no floor line.
      }
    }

    return {
      jobId: job.id,
      vehicleId: vehicle.id,
      vehicleClass,
      floorVehicleClass,
      isFixedFareRescue: false,
      rescueCarrierBonusPercent: rescueSplit.appliedRescueBonusPercent,
      fixedRescuePayoutCents: null,
      minBidIncGstCents,
      minBidNetToCarrierCents,
      rateFloorIncGstCents: floorResolved.hardFloorInc,
      rateFloorVersionId: floorResolved.hardFloorVersionId,
      selectedVehicleFloorIncGstCents,
      selectedVehicleFloorNetToCarrierCents,
      carrierPercent,
      carrierGstRegistered,
      feePercent,
      feeMode,
    };
  }

  private async requireCarrierCompany(principal: AuthenticatedPrincipal) {
    if (principal.kind !== 'user' || principal.role !== 'TRANSPORT_COMPANY') {
      throw new ForbiddenException('Carrier required');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: {
        company: {
          include: {
            vehicles: true,
            drivers: true,
            homeRegion: true,
            referredByAdminUser: {
              select: {
                scopes: {
                  select: {
                    region: { select: { code: true } },
                    localTerritory: {
                      select: { region: { select: { code: true } } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!user?.company || user.company.type !== CompanyType.CARRIER) {
      throw new NotFoundException('Carrier company not found');
    }
    return user;
  }

  async listBoard(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const eligibility = await this.carrierService.getBidEligibility(principal);
    if (!eligibility.canBid) {
      throw new ForbiddenException({
        message: 'Carrier cannot view job board until bid-eligible',
        code: 'CARRIER_NOT_BID_ELIGIBLE',
        goNoGo: eligibility.goNoGo,
      });
    }
    const user = await this.requireCarrierCompany(principal);
    const company = user.company!;

    const jobs = await this.prisma.job.findMany({
      where: { status: { in: [JobStatus.BIDDING, JobStatus.PUBLISHED] } },
      include: {
        stops: { orderBy: { sequence: 'asc' }, take: 4 },
        dgDocument: { select: { id: true, originalFilename: true } },
        originRegion: true,
        rateFloorVersion: { select: { id: true, label: true } },
        proposals: {
          where: {
            carrierCompanyId: company.id,
            status: ProposalStatus.SUBMITTED,
          },
          select: {
            id: true,
            amountIncGstCents: true,
            carrierNetIncGstCents: true,
            shortlistedAt: true,
          },
          take: 1,
        },
      },
      orderBy: [{ marketplacePriority: 'desc' }, { publishedAt: 'desc' }],
      take: 50,
    });

    const vehicleClasses = await this.getActiveVehicleClasses();
    const evaluated = jobs
      .map((j) => ({ job: j, match: evaluateCarrierJobMatch(company, j, vehicleClasses) }))
      .filter((entry) => entry.match.eligible || entry.match.nearMatch)
      .sort((a, b) => Number(b.match.eligible) - Number(a.match.eligible));
    const candidateVisible = evaluated.map((e) => e.job);
    const candidateRescueIds = candidateVisible
      .filter((j) =>
        Boolean(
          j.marketplacePriority ||
            (j as { rescuedFromExceptionId?: string | null }).rescuedFromExceptionId ||
            ((j as { rescueCarrierBonusPercent?: number | null }).rescueCarrierBonusPercent ?? 0) > 0,
        ),
      )
      .map((j) => j.id);
    // Block self-rescue bonus farming: hide rescue jobs released by this same carrier company.
    const releasedByJob = await this.findReleasedCarrierIdsByJob(candidateRescueIds);
    const visible = candidateVisible.filter(
      (j) => !releasedByJob.get(j.id)?.has(company.id),
    );
    const matchByJobId = new Map(evaluated.map((e) => [e.job.id, e.match]));
    const reliabilityScore = company.reliabilityScore ?? 100;
    const reliabilityTier =
      reliabilityScore >= 90
        ? 'EXCELLENT'
        : reliabilityScore >= 75
          ? 'GOOD'
          : reliabilityScore >= 60
            ? 'FAIR'
            : 'CRITICAL';

    const carrierPercent = this.revenueSplit
      ? await this.revenueSplit.nationalCarrierPercent()
      : 70;
    // Apply this carrier's uplift for board net hints when present.
    const effectiveCarrierPercent = this.revenueSplit
      ? (
          await this.revenueSplit.resolvePercents({
            referredByAdminUserId: null,
            carrierCompanyId: company.id,
            at: new Date(),
          })
        ).percents.carrierPercent
      : carrierPercent;

    // Fee settings for board net (P7: net from expected settlement gross).
    let boardFeePercent = 0;
    let boardFeeMode: SenderPlatformFeeMode = 'EXCLUSIVE';
    if (this.revenueSplit) {
      const feeProbe = await this.revenueSplit.resolveSenderFee({
        baseIncGstCents: 10_000,
        senderCompanyId: null,
      });
      boardFeePercent = feeProbe.feePercent;
      boardFeeMode = feeProbe.mode;
    }

    const gstPercent = await this.getPlatformGstPercent();
    const carrierGstRegistered =
      (company as { gstRegistered?: boolean | null }).gstRegistered !== false;
    const globalFloorByModel = new Map<'PER_KM' | 'HOURLY', number>();

    // Batch-load active per-job floor overrides + held rescue charges (zero N+1).
    const activeOverrideByJobId = new Map<string, number>();
    const priorChargeByJobId = new Map<string, number>();
    const visibleJobIds = visible.map((j) => j.id);
    const rescueJobIds = visible
      .filter((j) =>
        Boolean(
          j.marketplacePriority ||
            (j as { rescuedFromExceptionId?: string | null }).rescuedFromExceptionId ||
            ((j as { rescueCarrierBonusPercent?: number | null }).rescueCarrierBonusPercent ?? 0) > 0,
        ),
      )
      .map((j) => j.id);
    const rescueMinPlatformPercent =
      rescueJobIds.length > 0
        ? await this.getRescueMinPlatformPercent()
        : RESCUE_MIN_PLATFORM_PERCENT_DEFAULT;
    if (visibleJobIds.length > 0) {
      try {
        const overrides = await this.prisma.rateFloorOverride?.findMany?.({
          where: {
            jobId: { in: visibleJobIds },
            expiresAt: { gt: new Date() },
          },
          orderBy: { createdAt: 'desc' },
          select: { jobId: true, floorExGstCentsOverride: true },
        });
        for (const ov of overrides ?? []) {
          if (!activeOverrideByJobId.has(ov.jobId)) {
            activeOverrideByJobId.set(
              ov.jobId,
              exGstToIncGstCents(ov.floorExGstCentsOverride, gstPercent),
            );
          }
        }
      } catch {
        // Fallback to job snapshots when override table/mock is absent.
      }
    }
    if (rescueJobIds.length > 0) {
      try {
        const charges = await this.prisma.paymentEvent?.findMany?.({
          where: {
            jobId: { in: rescueJobIds },
            type: PaymentEventType.CHARGE,
            status: PaymentEventStatus.SUCCEEDED,
          },
          orderBy: { createdAt: 'desc' },
          select: { jobId: true, amountIncGstCents: true, createdAt: true },
        });
        const refunds = await this.prisma.paymentEvent?.findMany?.({
          where: {
            jobId: { in: rescueJobIds },
            type: PaymentEventType.REFUND,
            status: PaymentEventStatus.SUCCEEDED,
          },
          select: { jobId: true, createdAt: true },
        });
        const latestRefundAtByJobId = new Map<string, number>();
        for (const rf of refunds ?? []) {
          if (!rf.jobId) continue;
          const ts = rf.createdAt instanceof Date ? rf.createdAt.getTime() : Number.POSITIVE_INFINITY;
          const prev = latestRefundAtByJobId.get(rf.jobId) ?? -1;
          if (ts > prev) latestRefundAtByJobId.set(rf.jobId, ts);
        }
        for (const ch of charges ?? []) {
          if (!ch.jobId || ch.amountIncGstCents <= 0 || priorChargeByJobId.has(ch.jobId)) {
            continue;
          }
          const refundTs = latestRefundAtByJobId.get(ch.jobId);
          const chargeTs = ch.createdAt instanceof Date ? ch.createdAt.getTime() : 0;
          if (refundTs != null && refundTs >= chargeTs) {
            continue; // Charge was refunded — never reuse as held rescue fare.
          }
          priorChargeByJobId.set(ch.jobId, ch.amountIncGstCents);
        }
      } catch {
        // Fallback when paymentEvent mock is absent.
      }
    }

    const jobsOut = await Promise.all(
      visible.map(async (j) => {
        const jobRescueBonusRaw =
          (j as { rescueCarrierBonusPercent?: number | null }).rescueCarrierBonusPercent ?? 0;
        const isRescueJob = Boolean(
          j.marketplacePriority ||
            (j as { rescuedFromExceptionId?: string | null }).rescuedFromExceptionId ||
            jobRescueBonusRaw > 0,
        );
        const rescueSplit = effectiveRescueCarrierPercent({
          baseCarrierPercent: effectiveCarrierPercent,
          rescueBonusPercent: isRescueJob ? jobRescueBonusRaw : 0,
          rescueMinPlatformPercent,
        });
        const jobCarrierPercent = rescueSplit.effectiveCarrierPercent;
        const heldChargeIncGstCents = isRescueJob ? (priorChargeByJobId.get(j.id) ?? null) : null;
        const isFixedFareRescue = heldChargeIncGstCents != null && heldChargeIncGstCents > 0;

        // Legacy rescueDiscountPercent only applies when a rescue job has neither a
        // held priorCharge nor a rescueCarrierBonusPercent (backward compat).
        const discount =
          !isFixedFareRescue && jobRescueBonusRaw <= 0 ? (j.rescueDiscountPercent ?? 0) : 0;
        const discountedEstimate =
          j.estimateIncGstCents != null && discount > 0
            ? Math.round((j.estimateIncGstCents * (100 - discount)) / 100)
            : j.estimateIncGstCents;
        const myProposal = j.proposals[0] as
          | { amountIncGstCents: number; carrierNetIncGstCents?: number | null }
          | undefined;
        const myBidIncGstCents = myProposal?.amountIncGstCents ?? null;

        let feePercent = boardFeePercent;
        let feeMode = boardFeeMode;
        if (!isFixedFareRescue && this.revenueSplit && j.senderCompanyId) {
          const fee = await this.revenueSplit.resolveSenderFee({
            baseIncGstCents: discountedEstimate ?? myBidIncGstCents ?? 10_000,
            senderCompanyId: j.senderCompanyId,
          });
          feePercent = fee.feePercent;
          feeMode = fee.mode;
        }

        const fixedRescuePayoutCents = isFixedFareRescue
          ? carrierShareOfSettlementGrossCents(heldChargeIncGstCents!, jobCarrierPercent, {
              carrierGstRegistered,
              gstPercent,
            })
          : null;

        const estimateNetToCarrierCents = isFixedFareRescue
          ? fixedRescuePayoutCents
          : discountedEstimate != null
            ? expectedCarrierNetFromProposalBase({
                baseIncGstCents: discountedEstimate,
                carrierPercent: jobCarrierPercent,
                feePercent,
                feeMode,
                carrierGstRegistered,
                gstPercent,
              })
            : null;
        // Honor locked bid-time carrierNetIncGstCents snapshot when alreadyBid so
        // later commission % changes never alter a carrier's submitted payout display.
        const myNetToCarrierCents =
          myProposal?.carrierNetIncGstCents != null && myProposal.carrierNetIncGstCents > 0
            ? myProposal.carrierNetIncGstCents
            : myBidIncGstCents != null
              ? expectedCarrierNetFromProposalBase({
                  baseIncGstCents: myBidIncGstCents,
                  carrierPercent: jobCarrierPercent,
                  feePercent,
                  feeMode,
                  carrierGstRegistered,
                  gstPercent,
                })
              : null;

        const pricingModel = j.pricingModel === 'HOURLY' ? 'HOURLY' : 'PER_KM';
        if (!globalFloorByModel.has(pricingModel)) {
          const globalEx = await this.jobsService.getMinBaseCents(pricingModel);
          globalFloorByModel.set(pricingModel, applyGstCents(globalEx, gstPercent));
        }
        const overrideFloorInc = activeOverrideByJobId.get(j.id) ?? null;
        const hardFloorInc =
          overrideFloorInc != null && overrideFloorInc > 0
            ? overrideFloorInc
            : j.rateFloorIncGstCents != null && j.rateFloorIncGstCents > 0
              ? j.rateFloorIncGstCents
              : null;
        const minBidIncGstCents = isFixedFareRescue
          ? heldChargeIncGstCents!
          : resolveProposalMinBaseCents({
              globalFloorCents: globalFloorByModel.get(pricingModel) ?? 0,
              hardFloorIncGstCents: hardFloorInc,
              estimateIncGstCents: j.estimateIncGstCents,
              rescueDiscountPercent: discount > 0 ? discount : null,
            });
        const minBidNetToCarrierCents = isFixedFareRescue
          ? fixedRescuePayoutCents!
          : minCarrierNetClearingProposalBase({
              minBaseIncGstCents: minBidIncGstCents,
              carrierPercent: jobCarrierPercent,
              feePercent,
              feeMode,
              carrierGstRegistered,
              gstPercent,
            });
        return {
          id: j.id,
          refCode: j.refCode ?? null,
          title: j.title,
          status: j.status,
          matchStatus: matchByJobId.get(j.id)?.eligible ? ('READY' as const) : ('NEAR_MATCH' as const),
          nearMatchReason: matchByJobId.get(j.id)?.nearMatchReason ?? null,
          pricingModel: j.pricingModel,
          minVehicleClass: j.minVehicleClass,
          requiresDg: j.requiresDg,
          dgDocumentId: j.dgDocumentId ?? null,
          dgDocumentFilename: j.dgDocument?.originalFilename ?? null,
          requiresReefer: j.requiresReefer,
          requiresOversize: j.requiresOversize,
          requiredTrailerBodyType: j.requiredTrailerBodyType ?? null,
          requiresMezzanineFloor: Boolean(j.requiresMezzanineFloor),
          deadWeightKg: j.deadWeightKg,
          lengthCm: j.lengthCm,
          widthCm: j.widthCm,
          heightCm: j.heightCm,
          chargeableWeightKg: j.chargeableWeightKg,
          routeDistanceKm: j.routeDistanceKm,
          routeDurationMinutes: j.routeDurationMinutes,
          routeFatigueBreakMinutes: j.routeFatigueBreakMinutes,
          billableHours: j.billableHours,
          estimateIncGstCents: j.estimateIncGstCents,
          /** Guide net from sender estimate (pre-bid). */
          estimateNetToCarrierCents,
          /** Carrier's submitted bid gross (inc GST), when alreadyBid. */
          myBidIncGstCents,
          /** Carrier net from their bid — use this for “your earnings” once bid exists. */
          myNetToCarrierCents,
          /** Prefer bid net when present so board matches settlement base. */
          displayNetToCarrierCents: myNetToCarrierCents ?? estimateNetToCarrierCents,
          marketplacePriority: j.marketplacePriority,
          rescueDiscountPercent: j.rescueDiscountPercent,
          rescueCarrierBonusPercent: rescueSplit.appliedRescueBonusPercent,
          isFixedFareRescue,
          fixedRescuePayoutCents,
          /** Effective min proposal base (hard floor, or held charge on fixed-fare rescue). */
          minBidIncGstCents,
          /** Carrier-facing minimum payout (net). */
          minBidNetToCarrierCents,
          siteManeuverability: j.siteManeuverability,
          siteFacility: j.siteFacility,
          hasSiteInduction: Boolean(
            j.requiresSiteInduction ||
              j.siteInductionUrl ||
              j.stops.some((s) => Boolean(s.siteInductionUrl)),
          ),
          siteInductionMode: j.siteInductionMode ?? 'REQUIRED_AFTER_AWARD',
          isShortlisted: j.proposals.some((p) => Boolean((p as { shortlistedAt?: Date | null }).shortlistedAt)),
          // Client spec (#4): hide induction link on public board for BOTH modes; reveal only if this carrier is shortlisted.
          siteInductionUrl: j.proposals.some((p) =>
            Boolean((p as { shortlistedAt?: Date | null }).shortlistedAt),
          )
            ? (j.siteInductionUrl ?? null)
            : null,
          siteInductionNotes: j.proposals.some((p) =>
            Boolean((p as { shortlistedAt?: Date | null }).shortlistedAt),
          )
            ? (j.siteInductionNotes ?? null)
            : null,
          pickupAt: j.pickupAt,
          dropoffWindowStart: j.dropoffWindowStart ?? null,
          dropoffWindowEnd: j.dropoffWindowEnd ?? null,
          publishedAt: j.publishedAt,
          alreadyBid: j.proposals.length > 0,
          loadProfile: (() => {
            const profile = buildStopLoadProfile(
              j.stops.map((s) => ({
                sequence: s.sequence,
                stopType: s.stopType,
                weightKg: (s as { weightKg?: number | null }).weightKg ?? null,
              })),
            );
            if (!profile.hasStopWeights) return null;
            return {
              peakOnboardKg: profile.peakOnboardKg,
              totalPickupKg: profile.totalPickupKg,
              segments: profile.segments.map((seg) => ({
                sequence: seg.sequence,
                stopType: seg.stopType,
                weightKg: seg.weightKg,
                onboardKgAfter: seg.onboardKgAfter,
              })),
            };
          })(),
          stops: j.stops.map((s) => ({
            sequence: s.sequence,
            stopType: s.stopType,
            addressLine: s.addressLine,
            suburb: s.suburb,
            state: s.state,
            postcode: s.postcode,
            weightKg: (s as { weightKg?: number | null }).weightKg ?? null,
          })),
          stopsSummary: j.stops
            .map((s) =>
              s.addressLine
                ? `${s.stopType}: ${s.addressLine}, ${s.suburb ?? ''} ${s.state ?? ''} ${s.postcode ?? ''}`.trim()
                : `${s.stopType}:${s.suburb ?? ''}`,
            )
            .join(' → '),
        };
      }),
    );

    return {
      netPayoutHint: !carrierGstRegistered
        ? 'Amounts show your payout (no GST — ABN not GST-registered).'
        : gstPercent > 0
          ? 'Amounts show your payout (inc GST).'
          : 'Amounts show your payout (no GST — platform GST is 0%).',
      gstPercent,
      carrierPercent: effectiveCarrierPercent,
      nationalCarrierPercent: carrierPercent,
      carrierGstRegistered,
      carrierReliabilityScore: reliabilityScore,
      carrierReliabilityTier: reliabilityTier,
      jobs: jobsOut,
    };
  }

  async submitProposal(principal: AuthenticatedPrincipal, input: ProposalSubmitInput) {
    this.ensureDatabase();
    const eligibility = await this.carrierService.getBidEligibility(principal);
    if (!eligibility.canBid) {
      throw new ForbiddenException({
        message: eligibility.goNoGo.connectReady
          ? 'Carrier cannot bid'
          : 'Carrier cannot bid until Stripe payouts are ready. Open Carrier onboarding → Payouts.',
        code: 'CARRIER_NOT_BID_ELIGIBLE',
        goNoGo: eligibility.goNoGo,
        href: '/carrier/onboarding',
      });
    }
    const user = await this.requireCarrierCompany(principal);
    const company = user.company!;
    const job = await this.jobsService.assertJobOpenForBidding(input.jobId);
    const vehicleClasses = await this.getActiveVehicleClasses();

    if (
      !evaluateCarrierJobMatch(company, job, vehicleClasses, new Date(), {
        skipEquipmentAndDriver: true,
      }).eligible
    ) {
      throw new ForbiddenException({
        message: 'Job not eligible for this carrier (region / DG / REEFER / OVERSIZE / vehicle class)',
        code: 'JOB_NOT_ELIGIBLE',
      });
    }

    const vehicle = await this.prisma.vehicle.findFirst({
      where: {
        id: input.vehicleId,
        companyId: company.id,
        status: VehicleStatus.ACTIVE,
      },
      include: { units: { orderBy: { role: 'asc' } } },
    });
    if (!vehicle) {
      throw new BadRequestException({
        message: 'Active vehicle required',
        code: 'VEHICLE_NOT_ACTIVE',
      });
    }
    if (!vehicle.vehicleClass) {
      throw new BadRequestException({
        message: 'Vehicle class required for bidding',
        code: 'VEHICLE_CLASS_REQUIRED',
      });
    }
    const vehicleClass = vehicle.vehicleClass;
    if (
      !isVehicleAdequateForJob(
        vehicleClass,
        job.minVehicleClass,
        job.chargeableWeightKg,
        vehicleClasses,
      )
    ) {
      throw new BadRequestException({
        message: `Vehicle class ${vehicleClass} undersized for min ${job.minVehicleClass}`,
        code: 'VEHICLE_CLASS_UNDERSIZE',
      });
    }

    if (job.requiredTrailerBodyType && vehicle.trailerBodyType !== job.requiredTrailerBodyType) {
      const label = job.requiredTrailerBodyType.replace(/_/g, ' ');
      throw new BadRequestException({
        message: `This job requires a ${label} trailer. Add or update this equipment in your Fleet to bid.`,
        code: 'TRAILER_BODY_MISMATCH',
        requiredTrailerBodyType: job.requiredTrailerBodyType,
      });
    }

    if (job.requiresMezzanineFloor && !vehicle.hasMezzanineFloor) {
      throw new BadRequestException({
        message:
          'This job requires a Mezzanine Floor (mezz decks) trailer. Add or update this equipment in your Fleet to bid.',
        code: 'MEZZANINE_FLOOR_REQUIRED',
      });
    }

    const rwcNow = new Date();
    const rwcDocs = await this.prisma.complianceDocument.findMany({
      where: {
        vehicleId: vehicle.id,
        docType: ComplianceDocType.RWC,
      },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        status: true,
        expiresAt: true,
        vehicleUnitId: true,
      },
    });
    const combinationConfig = (vehicle.combinationConfig ??
      defaultCombinationConfigForClass(vehicleClass)) as CombinationConfigCode;
    const unitRows =
      vehicle.units && vehicle.units.length > 0
        ? vehicle.units
        : [
            {
              id: null as string | null,
              role: 'POWERED' as const,
              registration: vehicle.registration,
            },
          ];
    const unitInputs = unitRows.map((u) => {
      const role = u.role as VehicleUnitRoleCode;
      const doc = pickBestRwcDocForUnit(rwcDocs, u.id, role, rwcNow);
      const effectiveRego = u.registration?.trim()
        ? u.registration
        : role === 'POWERED'
          ? vehicle.registration
          : null;
      return {
        role,
        registration: effectiveRego,
        rwc: doc
          ? { status: String(doc.status), expiresAt: doc.expiresAt }
          : null,
      };
    });
    const unitsReady = assertUnitsComplete(
      vehicleClass,
      combinationConfig,
      unitInputs,
      rwcNow,
      RWC_BID_READY_STATUSES,
    );
    if (!unitsReady.ok) {
      const onlyMissingRego =
        unitsReady.missingRoles.length === 0 &&
        unitsReady.missingRwc.length === 0 &&
        unitsReady.expiredRwc.length === 0 &&
        unitsReady.missingRegistration.length > 0;
      if (onlyMissingRego) {
        throw new BadRequestException({
          message: `This vehicle cannot bid until a registration plate is entered for: ${formatUnitRoles(unitsReady.missingRegistration)}. Update the vehicle in Fleet Management.`,
          code: 'VEHICLE_UNIT_REGISTRATION_MISSING',
          missingRegistration: unitsReady.missingRegistration,
        });
      }
      if (unitsReady.expiredRwc.length > 0 && unitsReady.missingRwc.length === 0 && unitsReady.missingRoles.length === 0) {
        throw new BadRequestException({
          message: `This vehicle cannot bid because Roadworthy / COI has expired for: ${formatUnitRoles(unitsReady.expiredRwc)}. Upload a renewed certificate in Fleet Management.`,
          code: 'VEHICLE_RWC_UNITS_NOT_APPROVED',
          expiredRwc: unitsReady.expiredRwc,
          missingRegistration: unitsReady.missingRegistration,
        });
      }
      const unapprovedRoles = [
        ...unitsReady.missingRoles,
        ...unitsReady.missingRwc,
        ...unitsReady.expiredRwc,
      ];
      throw new BadRequestException({
        message: `This vehicle cannot bid until CLOX Ops has approved Roadworthy / COI for: ${formatUnitRoles(unapprovedRoles)}.`,
        code: 'VEHICLE_RWC_UNITS_NOT_APPROVED',
        missingRoles: unitsReady.missingRoles,
        missingRwc: unitsReady.missingRwc,
        expiredRwc: unitsReady.expiredRwc,
        missingRegistration: unitsReady.missingRegistration,
      });
    }

    const executionWindow = calculateJobExecutionWindow(job);
    const complianceCheckAt =
      executionWindow.windowEnd.getTime() > Date.now()
        ? executionWindow.windowEnd
        : new Date();

    const driver = await this.prisma.driver.findFirst({
      where: { id: input.driverId, companyId: company.id, status: DriverStatus.ACTIVE },
    });
    if (!driver) throw new BadRequestException('Active driver required');
    await assertAssignmentCompliance(
      this.prisma,
      {
        driver,
        vehicleId: vehicle.id,
        vehicleClass: vehicle.vehicleClass,
      },
      'badRequest',
      complianceCheckAt,
    );

    await assertDriverAvailabilityForWindow(this.prisma, {
      driverId: driver.id,
      windowStart: executionWindow.windowStart,
      windowEnd: executionWindow.windowEnd,
      excludeJobId: job.id,
    });
    await assertCrewNotBusyElsewhere(this.prisma, {
      vehicleId: vehicle.id,
      driverId: driver.id,
      excludeJobId: job.id,
      windowStart: executionWindow.windowStart,
      windowEnd: executionWindow.windowEnd,
    });

    // Carrier types take-home (net). Convert → proposal base so fee-then-split ledger matches,
    // and lock the split/fee terms on Proposal so later PlatformSettings changes never alter this bid.
    const gstRatePercent = await this.getPlatformGstPercent();
    const carrierGstRegistered =
      (company as { gstRegistered?: boolean | null }).gstRegistered !== false;
    const resolvedSplit = this.revenueSplit
      ? await this.revenueSplit.resolvePercents({
          referredByAdminUserId: null,
          carrierCompanyId: company.id,
          at: new Date(),
        })
      : null;
    const baseCarrierPercent = resolvedSplit?.percents.carrierPercent ?? 70;
    const jobRescueBonusRaw =
      (job as { rescueCarrierBonusPercent?: number | null }).rescueCarrierBonusPercent ?? 0;
    const isRescueJob = Boolean(
      job.marketplacePriority ||
        (job as { rescuedFromExceptionId?: string | null }).rescuedFromExceptionId ||
        jobRescueBonusRaw > 0,
    );
    if (isRescueJob) {
      const releasedBy = await this.findReleasedCarrierIdsByJob([job.id]);
      if (releasedBy.get(job.id)?.has(company.id)) {
        throw new ForbiddenException({
          message:
            'You cannot re-bid on a job your company released to the marketplace for rescue.',
          code: 'RESCUE_SELF_REBID_BLOCKED',
        });
      }
    }
    const rescueMinPlatformPercent = isRescueJob
      ? await this.getRescueMinPlatformPercent()
      : RESCUE_MIN_PLATFORM_PERCENT_DEFAULT;
    const rescueSplit = effectiveRescueCarrierPercent({
      baseCarrierPercent,
      rescueBonusPercent: isRescueJob ? jobRescueBonusRaw : 0,
      rescueMinPlatformPercent,
    });
    const carrierPercent = rescueSplit.effectiveCarrierPercent;
    const appliedRescueBonusPercent = rescueSplit.appliedRescueBonusPercent;
    const priorCharge = isRescueJob ? await this.findPriorHeldCharge(job.id) : null;

    const carrierNetIncGstCents = input.amountIncGstCents;
    let feePercent = 0;
    let feeMode: SenderPlatformFeeMode = 'EXCLUSIVE';
    let grossIncGstCents: number;
    let expectedNetIncGstCents: number;
    let settlementGrossIncGstCents: number;

    if (priorCharge) {
      // Fixed-fare rescue offer: locked to held priorCharge + CLOX rescue bonus so
      // acceptWithPriorCharge reuses the captured charge cleanly with zero mismatch.
      const fixedRescuePayoutCents = carrierShareOfSettlementGrossCents(
        priorCharge.amountIncGstCents,
        carrierPercent,
        { carrierGstRegistered, gstPercent: gstRatePercent },
      );
      if (
        !Number.isFinite(carrierNetIncGstCents) ||
        Math.abs(carrierNetIncGstCents - fixedRescuePayoutCents) > 1
      ) {
        const expectedAud = (fixedRescuePayoutCents / 100).toFixed(2);
        const taxSuffix = carrierGstRegistered ? 'inc GST' : 'no GST';
        throw new BadRequestException({
          message: `Rescue load payout is fixed at A$${expectedAud} ${taxSuffix} (held fare + CLOX rescue bonus).`,
          code: 'RESCUE_FIXED_FARE_MISMATCH',
          fixedRescuePayoutCents,
          heldChargeIncGstCents: priorCharge.amountIncGstCents,
          rescueCarrierBonusPercent: appliedRescueBonusPercent,
        });
      }
      grossIncGstCents = priorCharge.amountIncGstCents;
      settlementGrossIncGstCents = priorCharge.amountIncGstCents;
      expectedNetIncGstCents = fixedRescuePayoutCents;
      // No additional sender fee on reused priorCharge — total stays exact priorCharge.
      feePercent = 0;
      feeMode = 'INCLUSIVE';
    } else {
      if (this.revenueSplit) {
        const fee = await this.revenueSplit.resolveSenderFee({
          baseIncGstCents: 10_000,
          senderCompanyId: job.senderCompanyId,
        });
        feePercent = fee.feePercent;
        feeMode = fee.mode;
      }
      const priced = proposalBaseFromTargetCarrierNet({
        targetNetIncGstCents: carrierNetIncGstCents,
        carrierPercent,
        feePercent,
        feeMode,
        carrierGstRegistered,
        gstPercent: gstRatePercent,
      });
      if (
        !Number.isFinite(priced.baseIncGstCents) ||
        priced.baseIncGstCents <= 0 ||
        !Number.isFinite(priced.netIncGstCents) ||
        priced.netIncGstCents <= 0
      ) {
        throw new BadRequestException({
          message: carrierGstRegistered
            ? 'Bid amount must be a positive payout (inc GST)'
            : 'Bid amount must be a positive payout (no GST)',
          code: 'BID_AMOUNT_INVALID',
        });
      }
      grossIncGstCents = priced.baseIncGstCents;
      settlementGrossIncGstCents = priced.settlementGrossIncGstCents;
      expectedNetIncGstCents = priced.netIncGstCents;

      const pricingModel = job.pricingModel === 'HOURLY' ? 'HOURLY' : 'PER_KM';
      // Enforce hard floor for the job's required class (same formula as previewBidMinimum).
      const floorVehicleClass =
        job.pricingVehicleClass?.trim() || job.minVehicleClass?.trim() || vehicleClass;
      const floorResolved = await this.resolveHardFloorForBid({
        job,
        vehicleClass: floorVehicleClass,
        pricingModel,
      });
      const globalFloorEx = await this.jobsService.getMinBaseCents(pricingModel);
      const globalFloorInc = applyGstCents(globalFloorEx, gstRatePercent);
      const hardFloorInc = floorResolved.hardFloorInc;
      const hardFloorEx = floorResolved.hardFloorEx;
      const hardFloorVersionId = floorResolved.hardFloorVersionId;
      const hardFloorBreakdown = floorResolved.hardFloorBreakdown;
      const minBase = resolveProposalMinBaseCents({
        globalFloorCents: globalFloorInc,
        hardFloorIncGstCents: hardFloorInc,
        estimateIncGstCents: job.estimateIncGstCents,
        rescueDiscountPercent:
          jobRescueBonusRaw <= 0 ? job.rescueDiscountPercent : null,
      });

      if (grossIncGstCents < minBase) {
        const minNet = minCarrierNetClearingProposalBase({
          minBaseIncGstCents: minBase,
          carrierPercent,
          feePercent,
          feeMode,
          carrierGstRegistered,
          gstPercent: gstRatePercent,
        });
        const minAud = (minNet / 100).toFixed(2);
        const taxSuffix = carrierGstRegistered ? 'inc GST' : 'no GST';
        const belowHardFloor =
          hardFloorInc != null && grossIncGstCents < hardFloorInc;
        if (belowHardFloor && this.rateFloor && hardFloorVersionId && hardFloorEx != null) {
          const fuelIndexId =
            typeof hardFloorBreakdown?.fuelIndexId === 'string'
              ? hardFloorBreakdown.fuelIndexId
              : null;
          await this.rateFloor.recordCheck({
            jobId: job.id,
            actorUserId: user.id,
            versionId: hardFloorVersionId,
            fuelIndexId,
            inputs: {
              vehicleClassCode: floorVehicleClass,
              selectedVehicleClass: vehicleClass,
              pricingModel,
              distanceKm: job.routeDistanceKm ?? 0,
              billableHours: job.billableHours,
              offeredIncGstCents: grossIncGstCents,
              offeredNetIncGstCents: carrierNetIncGstCents,
              carrierPercent,
              carrierGstRegistered,
              feePercent,
              feeMode,
            },
            breakdown: hardFloorBreakdown ?? {},
            floorExGstCents: hardFloorEx,
            floorIncGstCents: hardFloorInc!,
            offeredIncGstCents: grossIncGstCents,
            result: 'REJECT',
          });
        }
        throw new BadRequestException({
          message: belowHardFloor
            ? `Bid below hard floor (your payout min A$${minAud} ${taxSuffix})`
            : `Bid below minimum (your payout min A$${minAud} ${taxSuffix})`,
          code: belowHardFloor ? 'PRICE_BELOW_FLOOR' : 'BID_BELOW_MIN_BASE',
          floorVehicleClass,
          minBaseCents: minBase,
          minNetIncGstCents: minNet,
          floorExGstCents: hardFloorEx,
          floorIncGstCents: hardFloorInc,
          floorNetIncGstCents:
            hardFloorInc != null
              ? minCarrierNetClearingProposalBase({
                  minBaseIncGstCents: hardFloorInc,
                  carrierPercent,
                  feePercent,
                  feeMode,
                  carrierGstRegistered,
                  gstPercent: gstRatePercent,
                })
              : null,
          versionId: hardFloorVersionId,
        });
      }
    }

    let resolvedDgDocumentId: string | null = null;
    if (job.requiresDg) {
      const dgDocs = await this.prisma.complianceDocument.findMany({
        where: {
          companyId: company.id,
          docType: ComplianceDocType.DG_LICENCE,
          status: {
            in: [
              ComplianceDocStatus.UPLOADED,
              ComplianceDocStatus.UNDER_REVIEW,
              ComplianceDocStatus.APPROVED,
            ],
          },
        },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, vehicleId: true, driverId: true },
      });
      const hasPerVehicleDg = dgDocs.some((d) => Boolean(d.vehicleId));
      const vehicleDgDoc = dgDocs.find((d) => d.vehicleId === vehicle.id) ?? null;
      const companyDgDoc = dgDocs.find((d) => !d.vehicleId && !d.driverId) ?? null;
      const hasPerDriverDg = dgDocs.some((d) => Boolean(d.driverId));
      if (hasPerDriverDg) {
        const driverDgDoc = dgDocs.find((d) => d.driverId === driver.id) ?? null;
        if (!driverDgDoc) {
          throw new BadRequestException({
            message: 'Only a Dangerous Goods (DG) licensed driver can be assigned to a DG job',
            code: 'DRIVER_NOT_DG_ELIGIBLE',
          });
        }
      }

      if (input.dgDocumentId) {
        const explicitDoc = await this.prisma.complianceDocument.findFirst({
          where: { id: input.dgDocumentId, companyId: company.id },
          select: { id: true, vehicleId: true },
        });
        if (!explicitDoc) {
          throw new BadRequestException('Selected DG document does not belong to this carrier');
        }
        if (explicitDoc.vehicleId && explicitDoc.vehicleId !== vehicle.id) {
          throw new BadRequestException('DG document does not match the selected vehicle');
        }
        resolvedDgDocumentId = explicitDoc.id;
      } else if (hasPerVehicleDg) {
        if (!vehicleDgDoc) {
          throw new BadRequestException({
            message: 'Only a Dangerous Goods (DG) licensed vehicle can bid on a DG job',
            code: 'VEHICLE_NOT_DG_ELIGIBLE',
          });
        }
        resolvedDgDocumentId = vehicleDgDoc.id;
      } else {
        resolvedDgDocumentId = vehicleDgDoc?.id ?? companyDgDoc?.id ?? null;
      }
    }

    const amounts = gstSplitFromIncCents(grossIncGstCents, gstRatePercent);
    // Re-check duplicate inside the same transaction to shrink double-submit race window.
    const proposal = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.proposal.findFirst({
        where: {
          jobId: job.id,
          carrierCompanyId: company.id,
          status: ProposalStatus.SUBMITTED,
        },
        select: { id: true },
      });
      if (existing) {
        throw new BadRequestException({
          message: 'Already submitted a proposal for this job',
          code: 'BID_ALREADY_SUBMITTED',
        });
      }
      const created = await tx.proposal.create({
        data: {
          jobId: job.id,
          carrierCompanyId: company.id,
          vehicleId: vehicle.id,
          driverId: driver.id,
          dgDocumentId: resolvedDgDocumentId,
          driverInducted: Boolean(
            job.siteInductionUrl &&
              job.siteInductionMode === 'SHORTLIST_FIRST' &&
              input.driverInducted,
          ),
          inductionReference:
            job.siteInductionUrl &&
            job.siteInductionMode === 'SHORTLIST_FIRST' &&
            input.driverInducted
              ? input.inductionReference?.trim() || null
              : null,
          etaMinutes: input.etaMinutes,
          status: ProposalStatus.SUBMITTED,
          carrierNetIncGstCents: expectedNetIncGstCents,
          lockedCarrierPercent: carrierPercent,
          lockedRescueBonusPercent: appliedRescueBonusPercent,
          lockedFeePercent: feePercent,
          lockedFeeMode: feeMode,
          lockedPolicyVersionId: resolvedSplit?.policyVersionId ?? null,
          lockedCarrierUpliftId: resolvedSplit?.carrierUpliftId ?? null,
          ...amounts,
        },
      });
      if (job.status === JobStatus.PUBLISHED) {
        await tx.job.update({
          where: { id: job.id },
          data: { status: JobStatus.BIDDING },
        });
      }
      return created;
    });

    await this.audit.recordPlatform({
      action: AuditAction.PROPOSAL_SUBMITTED,
      actorUserId: user.id,
      entityType: 'Proposal',
      entityId: proposal.id,
      metadata: {
        jobId: job.id,
        amountIncGstCents: grossIncGstCents,
        carrierNetIncGstCents,
        expectedNetIncGstCents,
        settlementGrossIncGstCents,
        carrierPercent,
        rescueCarrierBonusPercent: appliedRescueBonusPercent,
        isFixedFareRescue: Boolean(priorCharge),
        feePercent,
        feeMode,
      },
    });

    try {
      const jobNotify = await this.prisma.job.findUnique({
        where: { id: job.id },
        select: {
          id: true,
          title: true,
          senderCompany: {
            select: {
              email: true,
              users: {
                where: { role: PlatformRole.SENDER },
                select: { id: true, email: true },
                take: 10,
              },
            },
          },
        },
      });
      const jobLabel = jobNotify?.title || job.id.slice(0, 8);
      const senderUserIds =
        jobNotify?.senderCompany?.users.map((u) => u.id).filter(Boolean) ?? [];
      if (this.inbox && senderUserIds.length > 0) {
        void this.inbox.notifyUsersLocalized({
          userIds: senderUserIds,
          type: NotificationType.BID_RECEIVED,
          titleKey: 'bid.received.title',
          bodyKey: 'bid.received.body',
          vars: {
            jobTitle: jobLabel,
            amount: (proposal.amountIncGstCents / 100).toFixed(2),
          },
          href: `/jobs/${job.id}`,
          entityType: 'Proposal',
          entityId: proposal.id,
        });
      }
      if (this.notifications) {
        const senderEmails = [
          ...(jobNotify?.senderCompany?.users.map((u) => u.email) ?? []),
          ...(jobNotify?.senderCompany?.email
            ? [jobNotify.senderCompany.email]
            : []),
        ];
        if (senderEmails.length > 0) {
          await this.notifications.notifyProposalSubmitted({
            senderEmails,
            jobId: job.id,
            jobTitle: jobNotify?.title ?? '',
            amountIncGstCents: proposal.amountIncGstCents,
            etaMinutes: proposal.etaMinutes,
          });
        }
      }
    } catch (err) {
      this.logger.warn(
        `Bid notify failed for proposal ${proposal.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    return {
      id: proposal.id,
      jobId: job.id,
      status: proposal.status,
      /** Proposal freight base (sender sees this before exclusive fee top-up). */
      amountIncGstCents: proposal.amountIncGstCents,
      /** Carrier take-home after fee-then-split — matches typed payout. */
      netToCarrierCents: expectedNetIncGstCents,
      settlementGrossIncGstCents,
      carrierPercent,
      rescueCarrierBonusPercent: appliedRescueBonusPercent,
      isFixedFareRescue: Boolean(priorCharge),
      carrierGstRegistered,
      feePercent,
      feeMode,
      etaMinutes: proposal.etaMinutes,
      vehicleId: proposal.vehicleId,
      driverId: proposal.driverId,
    };
  }

  async withdrawProposal(principal: AuthenticatedPrincipal, proposalId: string) {
    this.ensureDatabase();
    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new NotFoundException('Carrier company not found');

    const proposal = await this.prisma.proposal.findFirst({
      where: {
        id: proposalId,
        carrierCompanyId: user.companyId,
      },
      include: {
        job: {
          include: {
            assignment: true,
          },
        },
      },
    });
    if (!proposal) throw new NotFoundException('Proposal not found');

    if (proposal.status !== ProposalStatus.SUBMITTED) {
      throw new BadRequestException(`Cannot withdraw proposal with status ${proposal.status}`);
    }

    if (
      proposal.job.assignment &&
      proposal.job.assignment.proposalId === proposal.id &&
      proposal.job.assignment.status === AssignmentStatus.LOCKED
    ) {
      throw new BadRequestException('Cannot withdraw proposal after it has been awarded and locked');
    }

    const withdrawn = await this.prisma.proposal.updateMany({
      where: { id: proposal.id, status: ProposalStatus.SUBMITTED },
      data: { status: ProposalStatus.WITHDRAWN },
    });
    if (withdrawn.count !== 1) {
      throw new ConflictException('Proposal is no longer SUBMITTED and cannot be withdrawn');
    }
    const updated = { ...proposal, status: ProposalStatus.WITHDRAWN };

    await this.audit.recordPlatform({
      action: AuditAction.PROPOSAL_WITHDRAWN,
      actorUserId: user.id,
      entityType: 'Proposal',
      entityId: proposal.id,
      metadata: {
        jobId: proposal.jobId,
        vehicleId: proposal.vehicleId,
        driverId: proposal.driverId,
      },
    });

    return {
      id: updated.id,
      jobId: updated.jobId,
      status: updated.status,
    };
  }

  async withdrawProposalByJobId(principal: AuthenticatedPrincipal, jobId: string) {
    this.ensureDatabase();
    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new NotFoundException('Carrier company not found');

    const proposal = await this.prisma.proposal.findFirst({
      where: {
        jobId,
        carrierCompanyId: user.companyId,
        status: ProposalStatus.SUBMITTED,
      },
    });
    if (!proposal) {
      throw new NotFoundException('No active submitted proposal found for this job');
    }

    return this.withdrawProposal(principal, proposal.id);
  }

  async checkFleetDriversAvailabilityForJob(
    principal: AuthenticatedPrincipal,
    jobId: string,
    vehicleId?: string | null,
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrierCompany(principal);
    const company = user.company!;
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        pickupAt: true,
        routeDurationMinutes: true,
        routeFatigueBreakMinutes: true,
        minVehicleClass: true,
      },
    });
    if (!job) throw new NotFoundException('Job not found');

    const executionWindow = calculateJobExecutionWindow(job);

    let vehicleClass: string | null = job.minVehicleClass ?? null;
    if (vehicleId) {
      const vehicle = await this.prisma.vehicle.findFirst({
        where: { id: vehicleId, companyId: company.id },
        select: { vehicleClass: true },
      });
      if (!vehicle) throw new NotFoundException('Vehicle not found');
      vehicleClass = vehicle.vehicleClass;
    }

    const { minLicenceMap } = await loadVehicleClassMaps(this.prisma);

    const drivers = await this.prisma.driver.findMany({
      where: {
        companyId: company.id,
        status: DriverStatus.ACTIVE,
      },
      include: {
        user: { select: { name: true, email: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const complianceCheckAt =
      executionWindow.windowEnd.getTime() > Date.now()
        ? executionWindow.windowEnd
        : new Date();

    const driverChecks = await Promise.all(
      drivers.map(async (drv) => {
        const check = await checkDriverAvailabilityForWindow(this.prisma, {
          driverId: drv.id,
          windowStart: executionWindow.windowStart,
          windowEnd: executionWindow.windowEnd,
          excludeJobId: job.id,
          checkOpenBids: true,
        });

        let isEligible = check.isAvailable;
        let code: string | null = check.code ?? null;
        let reason: string | null = check.message ?? null;

        // Same licence/NHVR gates as submitProposal — validated through job execution date.
        if (isEligible) {
          const licenceGate = evaluateDriverLicenceFields(
            {
              id: drv.id,
              status: drv.status,
              licenceClass: drv.licenceClass,
              licenceExpiry: drv.licenceExpiry,
              nhvrAcknowledgedAt: drv.nhvrAcknowledgedAt,
            },
            vehicleClass,
            complianceCheckAt,
            minLicenceMap,
          );
          if (!licenceGate.ok) {
            isEligible = false;
            code = licenceGate.code;
            reason = licenceGate.message;
          }
        }

        return {
          id: drv.id,
          name: drv.user?.name ?? drv.user?.email ?? 'Unknown Driver',
          email: drv.user?.email ?? null,
          licenceClass: drv.licenceClass,
          vehicleClass,
          isEligible,
          code,
          reason,
          conflictingWindow: check.conflictingWindow ?? null,
          pendingLeaveWarning: check.pendingLeaveWarning
            ? {
                scheduleEntryId: check.pendingLeaveWarning.scheduleEntryId,
                type: check.pendingLeaveWarning.type,
                startAt: check.pendingLeaveWarning.startAt.toISOString(),
                endAt: check.pendingLeaveWarning.endAt.toISOString(),
                message: check.pendingLeaveWarning.message,
              }
            : null,
        };
      }),
    );

    return {
      jobId: job.id,
      vehicleId: vehicleId ?? null,
      vehicleClass,
      jobWindow: {
        startAt: executionWindow.windowStart,
        endAt: executionWindow.windowEnd,
        durationMinutes: executionWindow.durationMinutes,
        fatigueBreakMinutes: executionWindow.fatigueBreakMinutes,
        bufferMinutes: executionWindow.bufferMinutes,
      },
      drivers: driverChecks,
    };
  }

  /**
   * Rules-based smart allocation (Fleet+ AC / workflows PDF):
   * Closest (heuristic: lowest class rank delta to min), Least Idle, Most Profitable (cost rate).
   * Carrier still confirms — no silent auto-assign.
   */
  async suggestFleetAssetsForJob(principal: AuthenticatedPrincipal, jobId: string) {
    this.ensureDatabase();
    const user = await this.requireCarrierCompany(principal);
    const company = user.company!;
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        pickupAt: true,
        routeDurationMinutes: true,
        routeFatigueBreakMinutes: true,
        minVehicleClass: true,
        requiredTrailerBodyType: true,
        requiresMezzanineFloor: true,
      },
    });
    if (!job) throw new NotFoundException('Job not found');

    const { rankMap } = await loadVehicleClassMaps(this.prisma);
    const minRank = job.minVehicleClass ? (rankMap[job.minVehicleClass.toUpperCase()] ?? 0) : 0;

    const activeVehicles = await this.prisma.vehicle.findMany({
      where: { companyId: company.id, status: VehicleStatus.ACTIVE },
      select: {
        id: true,
        registration: true,
        label: true,
        vehicleClass: true,
        trailerBodyType: true,
        hasMezzanineFloor: true,
        costProfileRate: true,
      },
    });

    const windowStart = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const suggestions = await Promise.all(
      activeVehicles.map(async (v) => {
        const classRank = v.vehicleClass ? (rankMap[v.vehicleClass.toUpperCase()] ?? 999) : 999;
        const classDelta = Math.max(0, classRank - minRank);
        const undersized = classRank < minRank;
        const trailerMismatch = Boolean(
          job.requiredTrailerBodyType && v.trailerBodyType !== job.requiredTrailerBodyType,
        );
        const mezzanineMissing = Boolean(job.requiresMezzanineFloor && !v.hasMezzanineFloor);

        const busyCount = await this.prisma.assignment.count({
          where: {
            vehicleId: v.id,
            status: AssignmentStatus.LOCKED,
            trip: { status: { notIn: [TripStatus.COMPLETED, TripStatus.CANCELLED] } },
          },
        });
        const openBidCount =
          typeof this.prisma.proposal?.count === 'function'
            ? await this.prisma.proposal.count({
                where: {
                  vehicleId: v.id,
                  status: ProposalStatus.SUBMITTED,
                  job: { status: { in: [JobStatus.PUBLISHED, JobStatus.BIDDING] } },
                },
              })
            : 0;
        const completedRecent = await this.prisma.assignment.count({
          where: {
            vehicleId: v.id,
            status: AssignmentStatus.COMPLETED,
            updatedAt: { gte: windowStart },
          },
        });
        const isBusy = busyCount > 0 || openBidCount > 0;
        const idleScore = isBusy ? 0 : 100 - Math.min(90, completedRecent * 5);
        const costRate =
          v.costProfileRate != null && Number(v.costProfileRate) > 0
            ? Number(v.costProfileRate)
            : Number.POSITIVE_INFINITY;
        const hasCostProfile = Number.isFinite(costRate);
        const profitScore = hasCostProfile ? 1000 / (1 + costRate) : 0;

        return {
          vehicleId: v.id,
          registration: v.registration,
          label: v.label,
          vehicleClass: v.vehicleClass,
          trailerBodyType: v.trailerBodyType ?? null,
          hasMezzanineFloor: Boolean(v.hasMezzanineFloor),
          undersized,
          trailerMismatch,
          mezzanineMissing,
          classRank,
          classDelta,
          idleScore,
          hasCostProfile,
          profitScore,
          busy: isBusy,
        };
      }),
    );

    const eligible = suggestions.filter(
      (s) => !s.undersized && !s.busy && !s.trailerMismatch && !s.mezzanineMissing,
    );

    // Never recommend heavy multi-combination rigs (B-Double / Road Train) for a lighter job
    // (e.g. 5,000 kg Rigid job) when right-sized single-unit / Semi vehicles are available.
    const HEAVY_MULTI_COMBINATION_CLASSES = new Set(['BDOUBLE', 'ROAD_TRAIN']);
    const jobRequiresHeavyCombination = Boolean(
      job.minVehicleClass &&
        HEAVY_MULTI_COMBINATION_CLASSES.has(job.minVehicleClass.toUpperCase()),
    );
    const nonHeavyEligible = jobRequiresHeavyCombination
      ? eligible
      : eligible.filter(
          (s) => !HEAVY_MULTI_COMBINATION_CLASSES.has((s.vehicleClass ?? '').toUpperCase()),
        );
    const candidatePool = nonHeavyEligible.length > 0 ? nonHeavyEligible : eligible;
    const minDelta =
      candidatePool.length > 0 ? Math.min(...candidatePool.map((s) => s.classDelta)) : 0;
    const rightSizedPool = candidatePool.filter((s) => s.classDelta <= minDelta + 4);
    const suggestionPool = rightSizedPool.length > 0 ? rightSizedPool : candidatePool;

    const closest =
      [...candidatePool].sort(
        (a, b) => a.classDelta - b.classDelta || b.idleScore - a.idleScore,
      )[0] ?? null;
    const leastIdle =
      [...suggestionPool].sort(
        (a, b) => b.idleScore - a.idleScore || a.classDelta - b.classDelta,
      )[0] ?? null;
    const mostProfitable =
      [...suggestionPool]
        .filter((s) => s.hasCostProfile)
        .sort((a, b) => b.profitScore - a.profitScore || a.classDelta - b.classDelta)[0] ?? null;

    return {
      jobId: job.id,
      minVehicleClass: job.minVehicleClass,
      suggestions: {
        closest: closest
          ? { ...closest, reason: 'Closest class fit to job requirement' }
          : null,
        leastIdle: leastIdle
          ? { ...leastIdle, reason: 'Least idle / most available' }
          : null,
        mostProfitable: mostProfitable
          ? { ...mostProfitable, reason: 'Most profitable (lowest cost profile rate)' }
          : null,
      },
      eligibleCount: eligible.length,
    };
  }
}
