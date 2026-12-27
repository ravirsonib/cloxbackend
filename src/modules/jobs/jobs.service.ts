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
  CompanyStatus,
  CompanyType,
  ComplianceDocStatus,
  ComplianceDocType,
  JobPricingModel,
  JobStatus,
  NotificationType,
  PaymentEventType,
  PlatformRole,
  ProposalStatus,
  TripExceptionStatus,
  TripStatus,
  UserStatus,
} from '@prisma/client';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import {
  AuditAction,
  type JobCreateInput,
  type JobReceiverUpdateInput,
  type JobSiteInductionUpdateInput,
  type JobRouteEstimateInput,
} from '../../shared/types';
import {
  buildSenderSiteKey,
  computeInductionDeadlineAt,
  computeInductionStatus,
  isDriverInductionValidForPickup,
  normalizeInductionUrl,
} from '../trips/induction-status.util';
import { PrismaService } from '../../prisma/prisma.service';
import {
  DEFAULT_GEOFENCE_POLICY,
  effectivePlatformGstPercent,
  parseGeofencePolicy,
} from '../trips/geofence.util';
import { AuditService } from '../audit/audit.service';
import { evaluateCarrierBidGoNoGo } from '../carrier/carrier-readiness.util';
import { carrierMatchesJob } from '../matching/matching.eligibility';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentsService } from '../payments/payments.service';
import { SenderService } from '../sender/sender.service';
import { RevenueSplitService } from '../settlements/revenue-split.service';
import {
  applySenderPlatformFee,
  type SenderPlatformFeeMode,
} from '../settlements/revenue-split.types';
import { resolveJobEditMode } from './job-edit-mode';
import {
  isAssignmentPaidAndConfirmed,
  pickPrimaryFarePaymentEvent,
} from './assignment-status.util';
import {
  applyGstCents,
  applyMarketModifiersIncGstCents,
  buildEstimateBreakdown,
  estimateRangeIncGstCents,
  isEstimateBreakdown,
  quoteForModel,
  resolveClassRates,
  type EstimateBreakdown,
  type LegacyPlatformRateFallback,
} from './class-pricing.util';
import {
  DEFAULT_VEHICLE_CLASSES,
  VehicleClassSpec,
  vehicleClassConfigWriteData,
  carrierNetPayoutCents,
  chargeableWeightKg,
  gstSplitFromIncCents,
  isVehicleClassAdequate,
  isVehicleClassCompatibleWithLoadTypes,
  recommendVehicleClass,
  vehicleClassFitsCargo,
} from './job-pricing.util';
import {
  LINEHAUL_LOCK_KM,
  estimateRoute,
  isSingleStopLinehaulLockedPerKm,
  orderStopsTspObjects,
  recommendPricingModel,
  routeFromDistanceKm,
  routeFromValhalla,
  type RouteEstimate,
} from './routing.mock';
import {
  buildStopLoadProfile,
  classWeightKgFromProfile,
} from './job-stop-load.util';
import { RateFloorService } from '../rate-floor/rate-floor.service';
import { inferJobBodyCode } from '../rate-floor/rate-floor.body';
import {
  AuLocalityService,
  isStateCapitalFallbackCoord,
} from '../geolocation/au-locality.service';
import { ValhallaClientService } from '../geolocation/valhalla-client.service';
import { resolveValhallaProfile } from '../geolocation/valhalla-truck-profile.util';

/** Soft cap so one unverified sender cannot flood DRAFT rows. */
const MAX_OPEN_DRAFT_JOBS_PER_SENDER = 10;

/** Soft cap so one publish cannot fan out unbounded SMTP work. */
const MAX_JOB_PUBLISH_CARRIER_EMAILS = 200;

const DEFAULT_MIN_BASE_CENTS = {
  PER_KM: 5_000,
  HOURLY: 20_000,
} as const;

/** Map AU state abbreviations on stops → Region.code */
const AU_STATE_CODES = new Set(['VIC', 'NSW', 'QLD', 'SA', 'WA', 'TAS', 'NT', 'ACT']);

/** Default capital metro territory code per AU state. */
const STATE_PRIMARY_TERRITORY_CODE: Record<string, string> = {
  VIC: 'MEL',
  NSW: 'SYD',
  QLD: 'BNE',
  SA: 'ADL',
  WA: 'PER',
  TAS: 'HBA',
  NT: 'DRW',
  ACT: 'CBR',
};

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly senderService: SenderService,
    private readonly payments: PaymentsService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly inbox?: InAppNotificationsService,
    @Optional() private readonly revenueSplit?: RevenueSplitService,
    @Optional() private readonly rateFloor?: RateFloorService,
    @Optional() private readonly valhalla?: ValhallaClientService,
    @Optional() private readonly localities?: AuLocalityService,
  ) {}

  private resolveStopPoint(stop: {
    lat?: number | null;
    lng?: number | null;
    suburb?: string | null;
    state?: string | null;
    postcode?: string | null;
  }): { lat: number; lng: number } {
    const hasCoords =
      typeof stop.lat === 'number' &&
      typeof stop.lng === 'number' &&
      Number.isFinite(stop.lat) &&
      Number.isFinite(stop.lng) &&
      !(stop.lat === 0 && stop.lng === 0);

    // Self-heal generic state-capital fallback coordinates attached to non-capital suburbs
    // (e.g. Melbourne CBD -37.8136, 144.9631 saved onto Fieldstone 3024 / Aintree 3336).
    const looksLikeStateFallback =
      hasCoords &&
      isStateCapitalFallbackCoord({
        lat: stop.lat,
        lng: stop.lng,
        suburb: stop.suburb,
        state: stop.state,
        postcode: stop.postcode,
      });

    if (hasCoords && !looksLikeStateFallback) {
      return { lat: stop.lat!, lng: stop.lng! };
    }
    if (this.localities) {
      const resolved = this.localities.resolveCoordinates({
        suburb: stop.suburb,
        state: stop.state,
        postcode: stop.postcode,
      });
      if (resolved.matchType !== 'state_fallback' || !hasCoords) {
        return { lat: resolved.lat, lng: resolved.lng };
      }
    }
    if (hasCoords) {
      return { lat: stop.lat!, lng: stop.lng! };
    }
    return { lat: stop.lat ?? -37.8136, lng: stop.lng ?? 144.9631 };
  }

  /**
   * Resolve coordinates for a list of stops, self-healing both state-capital fallbacks
   * and duplicate coordinates mistakenly shared across stops with distinct suburbs/postcodes.
   */
  private resolveStopPoints<
    T extends {
      lat?: number | null;
      lng?: number | null;
      suburb?: string | null;
      state?: string | null;
      postcode?: string | null;
    },
  >(stops: T[]): Array<{ lat: number; lng: number }> {
    const points = stops.map((s) => this.resolveStopPoint(s));
    if (!this.localities || stops.length < 2) return points;

    // If two stops have distinct suburbs/postcodes yet identical coords, re-resolve via AuLocalityService.
    const coordGroups = new Map<string, number[]>();
    points.forEach((pt, idx) => {
      const k = `${pt.lat.toFixed(4)},${pt.lng.toFixed(4)}`;
      const list = coordGroups.get(k);
      if (list) list.push(idx);
      else coordGroups.set(k, [idx]);
    });
    for (const indices of coordGroups.values()) {
      if (indices.length < 2) continue;
      const addrKeys = new Set(
        indices.map((i) => {
          const s = stops[i]!;
          return `${(s.state ?? '').trim().toUpperCase()}|${(s.postcode ?? '').trim()}|${(s.suburb ?? '').trim().toUpperCase()}`;
        }),
      );
      if (addrKeys.size < 2) continue;
      for (const idx of indices) {
        const s = stops[idx]!;
        const resolved = this.localities.resolveCoordinates({
          suburb: s.suburb,
          state: s.state,
          postcode: s.postcode,
        });
        if (resolved.matchType !== 'state_fallback') {
          points[idx] = { lat: resolved.lat, lng: resolved.lng };
        }
      }
    }
    return points;
  }

  /**
   * Estimate route via self-hosted Valhalla (vehicle-class-aware AU profile) with automatic
   * fallback to mock haversine when Valhalla is unavailable or disabled.
   */
  private async resolveRouteForStops(params: {
    stops: Array<{ lat: number; lng: number }>;
    pricingModel: 'PER_KM' | 'HOURLY';
    hourlyFloorHours: number;
    vehicleClass?: string | null;
    requiresDg?: boolean;
    extraHandlingMinutes?: number;
  }): Promise<RouteEstimate> {
    if (this.valhalla?.isEnabled && params.stops.length >= 2) {
      const profile = resolveValhallaProfile({
        vehicleClass: params.vehicleClass,
        requiresDg: params.requiresDg,
      });
      const valRoute = await this.valhalla.getRoute(
        params.stops,
        profile.costing,
        profile.costingOptions,
      );
      if (
        valRoute &&
        Number.isFinite(valRoute.distanceKm) &&
        valRoute.distanceKm > 0 &&
        Number.isFinite(valRoute.durationMin)
      ) {
        return routeFromValhalla({
          distanceKm: valRoute.distanceKm,
          drivingMinutes: valRoute.durationMin,
          encodedPolyline: valRoute.encodedPolyline,
          pricingModel: params.pricingModel,
          hourlyFloorHours: params.hourlyFloorHours,
          hasToll: valRoute.hasToll ?? null,
          extraHandlingMinutes: params.extraHandlingMinutes,
        });
      }
    }
    const mockRoute = estimateRoute({
      stops: params.stops,
      pricingModel: params.pricingModel,
      hourlyFloorHours: params.hourlyFloorHours,
      extraHandlingMinutes: params.extraHandlingMinutes,
    });
    return {
      ...mockRoute,
      encodedPolyline: null,
      routeSource: 'mock',
      hasToll: null,
    };
  }

  /**
   * Authoritative route resolution for createJob / updateJob:
   * - When Valhalla is enabled and returns a valid road route, Valhalla is ALWAYS the source of
   *   truth (prevents sender distance tampering on rate-floor / NHVR >100 km checks and preserves
   *   real driving duration instead of the 60 km/h mock fallback).
   * - Only when Valhalla is disabled/unavailable does manual `distanceKm` act as a fallback.
   */
  private async resolveAuthoritativeRouteForJob(params: {
    stops: Array<{ lat: number; lng: number }>;
    pricingModel: 'PER_KM' | 'HOURLY';
    hourlyFloorHours: number;
    vehicleClass?: string | null;
    requiresDg?: boolean;
    fallbackDistanceKm?: number | null;
  }): Promise<RouteEstimate> {
    if (this.valhalla?.isEnabled && params.stops.length >= 2) {
      const valRoute = await this.resolveRouteForStops({
        stops: params.stops,
        pricingModel: params.pricingModel,
        hourlyFloorHours: params.hourlyFloorHours,
        vehicleClass: params.vehicleClass,
        requiresDg: params.requiresDg,
      });
      if (!valRoute.mock && valRoute.distanceKm > 0) {
        return valRoute;
      }
    }
    if (
      params.fallbackDistanceKm != null &&
      Number.isFinite(params.fallbackDistanceKm) &&
      params.fallbackDistanceKm > 0
    ) {
      return routeFromDistanceKm(
        params.fallbackDistanceKm,
        params.pricingModel,
        params.hourlyFloorHours,
      );
    }
    return this.resolveRouteForStops({
      stops: params.stops,
      pricingModel: params.pricingModel,
      hourlyFloorHours: params.hourlyFloorHours,
      vehicleClass: params.vehicleClass,
      requiresDg: params.requiresDg,
    });
  }

  /**
   * AU linehaul guardrail: single-stop (A -> B) runs strictly over 250 km must use PER_KM.
   * Mirrors frontend LINEHAUL_LOCK_KM so API callers cannot bypass the UI lock.
   */
  private assertLinehaulPricingModel(params: {
    pricingModel: 'PER_KM' | 'HOURLY';
    stopCount: number;
    distanceKm: number;
  }): void {
    if (
      params.pricingModel === 'HOURLY' &&
      isSingleStopLinehaulLockedPerKm({
        distanceKm: params.distanceKm,
        stopCount: params.stopCount,
      })
    ) {
      throw new BadRequestException({
        message: `Single-stop linehaul runs over ${LINEHAUL_LOCK_KM} km must use Per-km pricing (route is ${params.distanceKm.toFixed(1)} km).`,
        code: 'LINEHAUL_REQUIRES_PER_KM',
        linehaulLockKm: LINEHAUL_LOCK_KM,
        distanceKm: params.distanceKm,
      });
    }
  }

  /**
   * Sender-facing hard floor (Wave 1). Market quote is raised to floor when needed.
   * Returns null when RateFloorService is unavailable (unit tests without module).
   */
  async resolveHardFloor(params: {
    vehicleClassCode: string;
    pricingModel: 'PER_KM' | 'HOURLY';
    distanceKm?: number | null;
    billableHours?: number | null;
    at?: Date | null;
    pickupState?: string | null;
    bodyCode?: string | null;
    requiresReefer?: boolean | null;
    requiresDg?: boolean | null;
    requiresMezzanineFloor?: boolean | null;
    backhaul?: boolean | null;
  }) {
    if (!this.rateFloor) return null;
    return this.rateFloor.calculate({
      vehicleClassCode: params.vehicleClassCode,
      pricingModel: params.pricingModel,
      distanceKm: params.distanceKm,
      billableHours: params.billableHours,
      at: params.at,
      pickupState: params.pickupState,
      bodyCode: params.bodyCode,
      requiresReefer: params.requiresReefer,
      requiresDg: params.requiresDg,
      requiresMezzanineFloor: params.requiresMezzanineFloor,
      backhaul: params.backhaul,
    });
  }

  /** Apply hard floor under market estimate; returns GST split + snapshot fields. */
  private async withHardFloorEstimate(params: {
    marketEstimateIncGstCents: number;
    gstPercent: number;
    vehicleClassCode: string;
    pricingModel: 'PER_KM' | 'HOURLY';
    distanceKm?: number | null;
    billableHours?: number | null;
    at?: Date | null;
    pickupState?: string | null;
    bodyCode?: string | null;
    requiresReefer?: boolean | null;
    requiresDg?: boolean | null;
    requiresMezzanineFloor?: boolean | null;
    backhaul?: boolean | null;
    /** Set true when marketEstimateIncGstCents already includes body/labour modifiers (e.g. publishJob re-check). */
    skipMarketModifiers?: boolean;
  }) {
    const floor = await this.resolveHardFloor({
      vehicleClassCode: params.vehicleClassCode,
      pricingModel: params.pricingModel,
      distanceKm: params.distanceKm,
      billableHours: params.billableHours,
      at: params.at,
      pickupState: params.pickupState,
      bodyCode: params.bodyCode,
      requiresReefer: params.requiresReefer,
      requiresDg: params.requiresDg,
      requiresMezzanineFloor: params.requiresMezzanineFloor,
      backhaul: params.backhaul,
    });
    const bd = floor?.breakdown as
      | { bodyLoadingPct?: unknown; labourAddCents?: unknown }
      | undefined;
    const bodyLoadingPct = typeof bd?.bodyLoadingPct === 'number' ? bd.bodyLoadingPct : 0;
    const labourAddExGstCents = typeof bd?.labourAddCents === 'number' ? bd.labourAddCents : 0;
    const adjustedMarketEstimateInc = params.skipMarketModifiers
      ? params.marketEstimateIncGstCents
      : applyMarketModifiersIncGstCents({
          baseIncGstCents: params.marketEstimateIncGstCents,
          gstPercent: params.gstPercent,
          pricingModel: params.pricingModel,
          bodyLoadingPct,
          labourAddExGstCents,
        });
    const estimateInc = floor
      ? Math.max(adjustedMarketEstimateInc, floor.floorIncGstCents)
      : adjustedMarketEstimateInc;
    const estimate = gstSplitFromIncCents(estimateInc, params.gstPercent);
    return {
      estimate,
      rateFloorVersionId: floor?.versionId ?? null,
      rateFloorExGstCents: floor?.floorExGstCents ?? null,
      rateFloorIncGstCents: floor?.floorIncGstCents ?? null,
      rateFloorBreakdown: floor?.breakdown ?? null,
      hardFloor: floor,
      appliedModifiers: { bodyLoadingPct, labourAddExGstCents },
    };
  }

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  /**
   * Matching + commission origin from primary pickup stop state when known;
   * falls back to sender company home region. Territory = enabled territory
   * in that region (primary metro territory preferred for the state when present).
   */
  private async resolveJobOrigin(
    stops: Array<{ stopType: string; state: string | null }>,
    fallbackRegionId: string | null,
  ): Promise<{ originRegionId: string | null; originTerritoryId: string | null }> {
    const pickup =
      stops.find((s) => s.stopType === 'PICKUP') ?? stops[0] ?? null;
    const stateCode = pickup?.state?.trim().toUpperCase() ?? null;

    let originRegionId = fallbackRegionId;
    let resolvedStateCode: string | null = null;
    if (stateCode && AU_STATE_CODES.has(stateCode)) {
      const region = await this.prisma.region.findUnique({ where: { code: stateCode } });
      if (region) {
        if ((region as { enabled?: boolean }).enabled === false) {
          throw new BadRequestException({
            message: `Service region ${stateCode} is not currently enabled on the platform`,
            code: 'REGION_NOT_ENABLED',
            state: stateCode,
          });
        }
        originRegionId = region.id;
        resolvedStateCode = region.code ?? stateCode;
      }
    }

    if (!originRegionId) {
      return { originRegionId: null, originTerritoryId: null };
    }

    const territories = await this.prisma.localTerritory.findMany({
      where: { regionId: originRegionId, enabled: true },
      orderBy: { code: 'asc' },
    });
    if (territories.length === 0) {
      return { originRegionId, originTerritoryId: null };
    }
    const primaryCode = resolvedStateCode
      ? STATE_PRIMARY_TERRITORY_CODE[resolvedStateCode]
      : undefined;
    const preferred =
      (primaryCode ? territories.find((t) => t.code === primaryCode) : undefined) ??
      territories.find((t) => Object.values(STATE_PRIMARY_TERRITORY_CODE).includes(t.code)) ??
      territories[0];
    return { originRegionId, originTerritoryId: preferred.id };
  }

  async getPricingConfig() {
    try {
      const s = await this.prisma.platformSettings.findUnique({
        where: { id: 'default' },
        select: {
          perKmRateCents: true,
          perKmMinBaseCents: true,
          hourlyRateCents: true,
          hourlyMinFloorHours: true,
          hourlyMinBaseCents: true,
          gstPercent: true,
          cloxGstRegistered: true,
        },
      });
      return {
        perKmRateCents: s?.perKmRateCents ?? 250,
        perKmMinBaseCents: s?.perKmMinBaseCents ?? DEFAULT_MIN_BASE_CENTS.PER_KM,
        hourlyRateCents: s?.hourlyRateCents ?? 8_000,
        hourlyMinFloorHours: s?.hourlyMinFloorHours ?? 4.0,
        hourlyMinBaseCents: s?.hourlyMinBaseCents ?? DEFAULT_MIN_BASE_CENTS.HOURLY,
        gstPercent: effectivePlatformGstPercent(s),
      };
    } catch {
      return {
        perKmRateCents: 250,
        perKmMinBaseCents: DEFAULT_MIN_BASE_CENTS.PER_KM,
        hourlyRateCents: 8_000,
        hourlyMinFloorHours: 4.0,
        hourlyMinBaseCents: DEFAULT_MIN_BASE_CENTS.HOURLY,
        gstPercent: 10.0,
      };
    }
  }

  /** Global hard floor from PlatformSettings (policy). */
  async getMinBaseCents(pricingModel: 'PER_KM' | 'HOURLY'): Promise<number> {
    const config = await this.getPricingConfig();
    return pricingModel === 'HOURLY' ? config.hourlyMinBaseCents : config.perKmMinBaseCents;
  }

  private toLegacyFallback(config: Awaited<ReturnType<JobsService['getPricingConfig']>>): LegacyPlatformRateFallback {
    return {
      perKmRateCents: config.perKmRateCents,
      hourlyRateCents: config.hourlyRateCents,
      perKmMinBaseCents: config.perKmMinBaseCents,
      hourlyMinBaseCents: config.hourlyMinBaseCents,
      hourlyMinFloorHours: config.hourlyMinFloorHours,
      gstPercent: config.gstPercent,
    };
  }

  private mapVehicleClassRow(c: {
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
  }): VehicleClassSpec {
    return {
      code: c.code,
      name: c.name,
      rank: c.rank,
      maxChargeableWeightKg: c.maxChargeableWeightKg,
      maxLengthCm: c.maxLengthCm,
      maxWidthCm: c.maxWidthCm,
      maxHeightCm: c.maxHeightCm,
      minLicenceClass: c.minLicenceClass,
      suggestedGvmKg: c.suggestedGvmKg,
      suggestedTareKg: c.suggestedTareKg,
      isActive: c.isActive,
      perKmRateCents: c.perKmRateCents ?? null,
      hourlyRateCents: c.hourlyRateCents ?? null,
      perKmMinBaseCents: c.perKmMinBaseCents ?? null,
      hourlyMinBaseCents: c.hourlyMinBaseCents ?? null,
      perKmGuidanceMinCents: c.perKmGuidanceMinCents ?? null,
      perKmGuidanceMaxCents: c.perKmGuidanceMaxCents ?? null,
      hourlyGuidanceMinCents: c.hourlyGuidanceMinCents ?? null,
      hourlyGuidanceMaxCents: c.hourlyGuidanceMaxCents ?? null,
      freeWaitPickupMinutes: c.freeWaitPickupMinutes ?? null,
      freeWaitDropMinutes: c.freeWaitDropMinutes ?? null,
      waitingCentsPerMinuteIncGst: c.waitingCentsPerMinuteIncGst ?? null,
    };
  }

  /** Class-aware quote for job estimate or bid floor. */
  async quoteForVehicleClass(params: {
    pricingModel: 'PER_KM' | 'HOURLY';
    vehicleClass: string;
    distanceKm: number;
    billableHours?: number | null;
  }): Promise<{ estimateIncGstCents: number; ratesClassCode: string; usedLegacyFallback: boolean }> {
    const config = await this.getPricingConfig();
    const legacy = this.toLegacyFallback(config);
    const classes = await this.getActiveVehicleClasses();
    const row = classes.find((c) => c.code === params.vehicleClass);
    const rates = resolveClassRates(params.vehicleClass, row, legacy);
    const globalFloor =
      params.pricingModel === 'HOURLY' ? legacy.hourlyMinBaseCents : legacy.perKmMinBaseCents;
    const estimateIncGstCents = quoteForModel({
      pricingModel: params.pricingModel,
      rates,
      distanceKm: params.distanceKm,
      billableHours: params.billableHours,
      hourlyMinFloorHours: legacy.hourlyMinFloorHours,
      globalHardFloorCents: globalFloor,
      gstPercent: config.gstPercent,
    });
    return {
      estimateIncGstCents,
      ratesClassCode: rates.classCode,
      usedLegacyFallback: rates.usedLegacyFallback,
    };
  }

  async getPlatformGstPercent(): Promise<number> {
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

  async getActiveVehicleClasses(): Promise<VehicleClassSpec[]> {
    try {
      await this.seedDefaultVehicleClasses();
      const list = await this.prisma.vehicleClassConfig.findMany({
        where: { isActive: true },
        orderBy: { rank: 'asc' },
      });
      if (list.length > 0) {
        return list.map((c) => this.mapVehicleClassRow(c));
      }
      return DEFAULT_VEHICLE_CLASSES.filter((c) => c.isActive !== false);
    } catch {
      return DEFAULT_VEHICLE_CLASSES.filter((c) => c.isActive !== false);
    }
  }

  async seedDefaultVehicleClasses(): Promise<void> {
    try {
      const existing = await this.prisma.vehicleClassConfig.findMany({
        select: { code: true, maxHeightCm: true },
      });
      const byCode = new Map(existing.map((r) => [r.code, r]));
      for (const c of DEFAULT_VEHICLE_CLASSES) {
        const hit = byCode.get(c.code);
        if (!hit) {
          // Create missing catalog rows only; do not clobber Ops edits on existing rows.
          await this.prisma.vehicleClassConfig.create({
            data: vehicleClassConfigWriteData(c),
          });
          continue;
        }
        // One-time safe heal for legacy seeded cargo-bay height mismatch
        // (BDOUBLE/ROAD_TRAIN previously seeded with 430 cm total ground height while SEMI was 270 cm,
        // causing tall 5t loads / high-cube containers to skip Semi and recommend B-Double).
        const isLegacyHeightBug =
          (c.code === 'SEMI' && hit.maxHeightCm === 270) ||
          ((c.code === 'BDOUBLE' || c.code === 'ROAD_TRAIN') && hit.maxHeightCm === 430);
        if (isLegacyHeightBug) {
          await this.prisma.vehicleClassConfig.update({
            where: { code: c.code },
            data: { maxHeightCm: c.maxHeightCm },
          });
        }
      }
    } catch {
      // Non-fatal if table not yet migrated during isolated unit tests
    }
  }

  async getVehicleClassesMeta() {
    const classes = await this.getActiveVehicleClasses();
    const rankMap: Record<string, number> = {};
    const minLicenceMap: Record<string, string> = {};
    const maxChargeableMap: Record<string, number> = {};
    const maxDimsMap: Record<string, { lengthCm: number; widthCm: number; heightCm: number }> = {};
    const suggestedGvmMap: Record<string, number> = {};
    const suggestedTareMap: Record<string, number> = {};

    for (const c of classes) {
      rankMap[c.code] = c.rank;
      minLicenceMap[c.code] = c.minLicenceClass;
      maxChargeableMap[c.code] = c.maxChargeableWeightKg;
      maxDimsMap[c.code] = {
        lengthCm: c.maxLengthCm,
        widthCm: c.maxWidthCm,
        heightCm: c.maxHeightCm,
      };
      if (c.suggestedGvmKg) suggestedGvmMap[c.code] = c.suggestedGvmKg;
      if (c.suggestedTareKg) suggestedTareMap[c.code] = c.suggestedTareKg;
    }

    return {
      classes,
      classCodes: classes.map((c) => c.code),
      ranks: rankMap,
      minLicences: minLicenceMap,
      maxChargeableKg: maxChargeableMap,
      maxDimsCm: maxDimsMap,
      suggestedGvmKg: suggestedGvmMap,
      suggestedTareKg: suggestedTareMap,
      chargeableFormula: 'max(deadKg, L×W×Hcm/4000)',
    };
  }

  async getRegionsMeta() {
    try {
      const regions = await this.prisma.region.findMany({
        orderBy: { code: 'asc' },
        include: {
          territories: {
            where: { enabled: true },
            orderBy: { code: 'asc' },
            select: {
              id: true,
              code: true,
              name: true,
              enabled: true,
            },
          },
        },
      });
      return {
        regions: regions.map((r) => ({
          id: r.id,
          code: r.code,
          name: r.name,
          enabled: r.enabled,
          territories: r.territories ?? [],
        })),
        enabledCodes: regions.filter((r) => r.enabled).map((r) => r.code),
      };
    } catch {
      return {
        regions: [],
        enabledCodes: Array.from(AU_STATE_CODES),
      };
    }
  }

  /** Public read-only free-wait / detention policy (source of truth: geofence.v1). */
  async getWaitPolicyMeta() {
    try {
      const row = await this.prisma.policyVersion.findFirst({
        where: { key: 'geofence.v1', publishedAt: { not: null } },
        orderBy: { version: 'desc' },
      });
      const policy = parseGeofencePolicy(row?.payload ?? DEFAULT_GEOFENCE_POLICY);
      return {
        freeWaitPickupMinutes: policy.freeWaitPickupMinutes,
        freeWaitDropMinutes: policy.freeWaitDropMinutes,
        waitingCentsPerMinuteIncGst: policy.waitingCentsPerMinuteIncGst,
      };
    } catch {
      return {
        freeWaitPickupMinutes: DEFAULT_GEOFENCE_POLICY.freeWaitPickupMinutes,
        freeWaitDropMinutes: DEFAULT_GEOFENCE_POLICY.freeWaitDropMinutes,
        waitingCentsPerMinuteIncGst: DEFAULT_GEOFENCE_POLICY.waitingCentsPerMinuteIncGst,
      };
    }
  }

  private mapJob(job: {
    id: string;
    refCode?: string | null;
    status: JobStatus;
    pricingModel: JobPricingModel;
    title: string | null;
    poReference?: string | null;
    receiverName: string | null;
    receiverEmail: string | null;
    receiverPhone: string | null;
    receiverAltEmail?: string | null;
    receiverAltPhone?: string | null;
    pickupAt: Date | null;
    dropoffWindowStart?: string | null;
    dropoffWindowEnd?: string | null;
    deadWeightKg: number | null;
    lengthCm: number | null;
    widthCm: number | null;
    heightCm: number | null;
    chargeableWeightKg: number | null;
    loadTypes: string[];
    loadTypeSubtypes?: string[];
    requiresDg: boolean;
    dgDocumentId?: string | null;
    dgDocument?: { id: string; originalFilename: string | null } | null;
    requiresReefer: boolean;
    requiresOversize: boolean;
    requiredTrailerBodyType?: string | null;
    requiresMezzanineFloor?: boolean;
    minVehicleClass: string | null;
    recommendedVehicleClass: string | null;
    pricingVehicleClass?: string | null;
    rateFloorVersionId?: string | null;
    rateFloorExGstCents?: number | null;
    rateFloorIncGstCents?: number | null;
    rateFloorBreakdown?: unknown;
    isBackhaul?: boolean;
    siteManeuverability: string | null;
    siteFacility: string | null;
    requiresSiteInduction?: boolean;
    siteInductionUrl?: string | null;
    siteInductionNotes?: string | null;
    siteInductionMode?: string | null;
    siteInductionDeadlineHours?: number | null;
    siteDisclaimerAcceptedAt: Date | null;
    hourlyPattern: string | null;
    routeDistanceKm: number | null;
    routeDurationMinutes: number | null;
    routeFatigueBreakMinutes: number;
    billableHours: number | null;
    estimateExGstCents: number | null;
    estimateGstCents: number | null;
    estimateIncGstCents: number | null;
    publishedAt: Date | null;
    publishRequestedAt?: Date | null;
    createdAt: Date;
    stops?: Array<{
      id: string;
      sequence: number;
      stopType: string;
      label: string | null;
      addressLine: string | null;
      suburb: string | null;
      state: string | null;
      postcode: string | null;
      lat: { toNumber(): number } | number | null;
      lng: { toNumber(): number } | number | null;
      receiverName: string | null;
      receiverEmail: string | null;
      pickupContactName?: string | null;
      pickupContactEmail?: string | null;
      pickupContactPhone?: string | null;
      weightKg?: number | null;
      siteInductionUrl?: string | null;
      siteInductionNotes?: string | null;
    }>;
    proposals?: Array<{
      id: string;
      status: ProposalStatus;
      amountIncGstCents: number;
      amountExGstCents: number;
      amountGstCents: number;
      etaMinutes: number | null;
      carrierCompanyId: string;
      vehicleId: string | null;
      driverId: string | null;
      vehicle?: { vehicleClass: string | null; registration: string | null; label: string | null } | null;
      carrierCompany?: {
        id: string;
        legalName: string;
        tradingName?: string | null;
        email?: string | null;
        phone?: string | null;
        abn?: string | null;
        reliabilityScore?: number | null;
      } | null;
      driver?: {
        id: string;
        licenceClass?: string | null;
        user?: {
          name?: string | null;
          email?: string | null;
          phone?: string | null;
        } | null;
      } | null;
      dgDocumentId?: string | null;
      dgDocument?: { id: string; originalFilename: string | null } | null;
      driverInducted?: boolean;
      inductionReference?: string | null;
      shortlistedAt?: Date | null;
      createdAt: Date;
    }>;
    _count?: { proposals?: number };
  }, options?: { revealCarrierIdentity?: boolean }) {
    // Default reveal for admin/ops/carrier paths; sender detail passes false until job COMPLETED.
    const revealCarrierIdentity = options?.revealCarrierIdentity !== false;
    const openProposalCount =
      job._count?.proposals ??
      (job.proposals ?? []).filter((p) => p.status === ProposalStatus.SUBMITTED).length;
    return {
      id: job.id,
      refCode: job.refCode ?? null,
      status: job.status,
      pricingModel: job.pricingModel,
      title: job.title,
      poReference: job.poReference ?? null,
      receiverName: job.receiverName,
      receiverEmail: job.receiverEmail,
      receiverPhone: job.receiverPhone,
      receiverAltEmail: job.receiverAltEmail ?? null,
      receiverAltPhone: job.receiverAltPhone ?? null,
      pickupAt: job.pickupAt,
      dropoffWindowStart: job.dropoffWindowStart ?? null,
      dropoffWindowEnd: job.dropoffWindowEnd ?? null,
      deadWeightKg: job.deadWeightKg,
      lengthCm: job.lengthCm,
      widthCm: job.widthCm,
      heightCm: job.heightCm,
      chargeableWeightKg: job.chargeableWeightKg,
      loadTypes: job.loadTypes,
      loadTypeSubtypes: job.loadTypeSubtypes ?? [],
      requiresDg: job.requiresDg,
      dgDocumentId: job.dgDocumentId ?? null,
      dgDocumentFilename: job.dgDocument?.originalFilename ?? null,
      requiresReefer: job.requiresReefer,
      requiresOversize: job.requiresOversize,
      requiredTrailerBodyType: job.requiredTrailerBodyType ?? null,
      requiresMezzanineFloor: Boolean(job.requiresMezzanineFloor),
      isBackhaul: job.isBackhaul ?? false,
      minVehicleClass: job.minVehicleClass,
      recommendedVehicleClass: job.recommendedVehicleClass,
      pricingVehicleClass: job.pricingVehicleClass ?? job.minVehicleClass ?? job.recommendedVehicleClass,
      siteManeuverability: job.siteManeuverability,
      siteFacility: job.siteFacility,
      requiresSiteInduction: Boolean(
        job.requiresSiteInduction ||
          job.siteInductionUrl ||
          (job.stops ?? []).some((s) => Boolean(s.siteInductionUrl)),
      ),
      siteInductionUrl: job.siteInductionUrl ?? null,
      siteInductionNotes: job.siteInductionNotes ?? null,
      siteInductionMode: job.siteInductionMode ?? 'REQUIRED_AFTER_AWARD',
      siteInductionDeadlineHours: job.siteInductionDeadlineHours ?? 24,
      siteDisclaimerAcceptedAt: job.siteDisclaimerAcceptedAt,
      hourlyPattern: job.hourlyPattern,
      route: {
        distanceKm: job.routeDistanceKm,
        durationMinutes: job.routeDurationMinutes,
        fatigueBreakMinutes: job.routeFatigueBreakMinutes,
        billableHours: job.billableHours,
        mock: true as const,
      },
      estimate: {
        exGstCents: job.estimateExGstCents,
        gstCents: job.estimateGstCents,
        incGstCents: job.estimateIncGstCents,
      },
      rateFloor: {
        versionId: job.rateFloorVersionId ?? null,
        exGstCents: job.rateFloorExGstCents ?? null,
        incGstCents: job.rateFloorIncGstCents ?? null,
        breakdown: job.rateFloorBreakdown ?? null,
      },
      publishedAt: job.publishedAt,
      publishRequestedAt: job.publishRequestedAt ?? null,
      createdAt: job.createdAt,
      openProposalCount,
      loadProfile: (() => {
        const profile = buildStopLoadProfile(
          (job.stops ?? []).map((s) => ({
            sequence: s.sequence,
            stopType: s.stopType,
            weightKg: s.weightKg ?? null,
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
      stops: (job.stops ?? []).map((s) => ({
        id: s.id,
        sequence: s.sequence,
        stopType: s.stopType,
        label: s.label,
        addressLine: s.addressLine,
        suburb: s.suburb,
        state: s.state,
        postcode: s.postcode,
        lat: s.lat == null ? null : typeof s.lat === 'number' ? s.lat : s.lat.toNumber(),
        lng: s.lng == null ? null : typeof s.lng === 'number' ? s.lng : s.lng.toNumber(),
        receiverName: s.receiverName,
        receiverEmail: s.receiverEmail,
        pickupContactName: s.pickupContactName ?? null,
        pickupContactEmail: s.pickupContactEmail ?? null,
        pickupContactPhone: s.pickupContactPhone ?? null,
        weightKg: s.weightKg ?? null,
        siteInductionUrl: s.siteInductionUrl ?? null,
        siteInductionNotes: s.siteInductionNotes ?? null,
      })),
      proposals: (job.proposals ?? []).map((p, idx) => {
        const reliabilityScore = p.carrierCompany?.reliabilityScore ?? 100;
        const anonymousLabel = `Offer ${String.fromCharCode(65 + (idx % 26))}`;
        const carrierName =
          p.carrierCompany?.tradingName?.trim() ||
          p.carrierCompany?.legalName?.trim() ||
          anonymousLabel;

        if (!revealCarrierIdentity) {
          return {
            id: p.id,
            status: p.status,
            amountIncGstCents: p.amountIncGstCents,
            amountExGstCents: p.amountExGstCents,
            amountGstCents: p.amountGstCents,
            etaMinutes: p.etaMinutes,
            vehicleClass: p.vehicle?.vehicleClass ?? null,
            vehicleLabel: null,
            vehicleRegistration: null,
            carrierCompanyId: undefined,
            carrierLabel: anonymousLabel,
            carrierCompanyIdMasked: true,
            carrierCompany: null,
            reliabilityScore,
            driver: null,
            dgDocumentId: null,
            dgDocumentFilename: null,
            dgVerified: Boolean(p.dgDocumentId ?? p.dgDocument?.id),
            driverInducted: Boolean(p.driverInducted),
            inductionReference: p.inductionReference ?? null,
            shortlistedAt: p.shortlistedAt ?? null,
            // Omitted from sender responses in getJobForSender; kept for admin/internal mapJob callers.
            netToCarrierCents: carrierNetPayoutCents(p.amountIncGstCents),
            createdAt: p.createdAt,
          };
        }

        return {
          id: p.id,
          status: p.status,
          amountIncGstCents: p.amountIncGstCents,
          amountExGstCents: p.amountExGstCents,
          amountGstCents: p.amountGstCents,
          etaMinutes: p.etaMinutes,
          vehicleClass: p.vehicle?.vehicleClass ?? null,
          vehicleLabel: p.vehicle?.label ?? p.vehicle?.registration ?? null,
          vehicleRegistration: p.vehicle?.registration ?? null,
          carrierCompanyId: p.carrierCompanyId,
          carrierLabel: carrierName,
          carrierCompanyIdMasked: !p.carrierCompany,
          carrierCompany: p.carrierCompany
            ? {
                id: p.carrierCompany.id,
                legalName: p.carrierCompany.legalName,
                tradingName: p.carrierCompany.tradingName ?? null,
                email: p.carrierCompany.email ?? null,
                phone: p.carrierCompany.phone ?? null,
                abn: p.carrierCompany.abn ?? null,
                reliabilityScore,
              }
            : null,
          reliabilityScore,
          driver: p.driver
            ? {
                id: p.driver.id,
                name: p.driver.user?.name ?? null,
                email: p.driver.user?.email ?? null,
                phone: p.driver.user?.phone ?? null,
                licenceClass: p.driver.licenceClass ?? null,
              }
            : null,
          dgDocumentId: p.dgDocumentId ?? p.dgDocument?.id ?? null,
          dgDocumentFilename: p.dgDocument?.originalFilename ?? null,
          dgVerified: Boolean(p.dgDocumentId ?? p.dgDocument?.id),
          driverInducted: Boolean(p.driverInducted),
          inductionReference: p.inductionReference ?? null,
          shortlistedAt: p.shortlistedAt ?? null,
          netToCarrierCents: carrierNetPayoutCents(p.amountIncGstCents),
          createdAt: p.createdAt,
        };
      })
        .sort((a, b) => {
          // Actionable/submitted proposals first
          if (a.status === ProposalStatus.SUBMITTED && b.status !== ProposalStatus.SUBMITTED) return -1;
          if (a.status !== ProposalStatus.SUBMITTED && b.status === ProposalStatus.SUBMITTED) return 1;
          // Prioritize inducted drivers first ONLY in SHORTLIST_FIRST mode (client spec: default REQUIRED_AFTER_AWARD does not skew bid ranking)
          if (
            job.siteInductionUrl &&
            job.siteInductionMode === 'SHORTLIST_FIRST' &&
            a.driverInducted !== b.driverInducted
          ) {
            return a.driverInducted ? -1 : 1;
          }

          // Performance Score weighting: prioritize carriers with higher reliability score (>= 10pt gap)
          const aRel = a.reliabilityScore ?? a.carrierCompany?.reliabilityScore ?? 100;
          const bRel = b.reliabilityScore ?? b.carrierCompany?.reliabilityScore ?? 100;
          if (Math.abs(aRel - bRel) >= 10) {
            return bRel - aRel;
          }

          // Competitive pricing next
          if (a.amountIncGstCents !== b.amountIncGstCents) {
            return a.amountIncGstCents - b.amountIncGstCents;
          }

          return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
        }),
    };
  }

  async listSenderJobs(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'SENDER') {
      throw new ForbiddenException('Sender required');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: { company: true },
    });
    if (!user?.company || user.company.type !== CompanyType.SENDER) {
      throw new NotFoundException('Sender company not found');
    }
    const jobs = await this.prisma.job.findMany({
      where: { senderCompanyId: user.company.id },
      include: {
        stops: { orderBy: { sequence: 'asc' } },
        trip: { select: { id: true, status: true, completedAt: true } },
        assignment: {
          select: { id: true, status: true, lockedAt: true },
        },
        _count: {
          select: {
            proposals: { where: { status: ProposalStatus.SUBMITTED } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return jobs.map((j) => ({
      ...this.mapJob(j),
      trip: j.trip
        ? {
            id: j.trip.id,
            status: j.trip.status,
            completedAt: j.trip.completedAt?.toISOString() ?? null,
          }
        : null,
      completedAt: j.trip?.completedAt?.toISOString() ?? null,
      // Lightweight assignment so sender list can show Pending payment vs Paid & locked.
      assignment: j.assignment
        ? {
            id: j.assignment.id,
            status: j.assignment.status,
            lockedAt: j.assignment.lockedAt,
            paidAndConfirmed: isAssignmentPaidAndConfirmed(j.assignment.status),
          }
        : null,
    }));
  }

  async getJobForSender(principal: AuthenticatedPrincipal, jobId: string) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'SENDER') {
      throw new ForbiddenException('Sender required');
    }
    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new NotFoundException('Sender company not found');
    const job = await this.prisma.job.findFirst({
      where: { id: jobId, senderCompanyId: user.companyId },
      include: {
        stops: { orderBy: { sequence: 'asc' } },
        dgDocument: { select: { id: true, originalFilename: true } },
        proposals: {
          where: { status: { in: [ProposalStatus.SUBMITTED, ProposalStatus.ACCEPTED, ProposalStatus.EXPIRED] } },
          include: {
            vehicle: true,
            dgDocument: { select: { id: true, originalFilename: true } },
            carrierCompany: {
              select: {
                id: true,
                legalName: true,
                tradingName: true,
                email: true,
                phone: true,
                abn: true,
                reliabilityScore: true,
              },
            },
            driver: {
              select: {
                id: true,
                licenceClass: true,
                user: {
                  select: {
                    name: true,
                    email: true,
                    phone: true,
                  },
                },
              },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
        assignment: true,
        trip: {
          select: {
            id: true,
            status: true,
            completedAt: true,
            driverInductionConfirmedAt: true,
            driverInductionReference: true,
            driverInductionPreviouslyCompleted: true,
            inductionDeadlineAt: true,
            stopProgress: {
              select: {
                jobStopId: true,
                driverInductionConfirmedAt: true,
                driverInductionReference: true,
                driverInductionPreviouslyCompleted: true,
              },
            },
          },
        },
        paymentEvents: {
          where: { type: PaymentEventType.CHARGE },
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
      },
    });
    if (!job) throw new NotFoundException('Job not found');
    const editability = resolveJobEditMode(job);
    const primaryPayment = pickPrimaryFarePaymentEvent(job.paymentEvents);
    const openException = await this.prisma.tripException.findFirst({
      where: {
        jobId: job.id,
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
      orderBy: { openedAt: 'desc' },
      select: {
        id: true,
        kind: true,
        phase: true,
        status: true,
        note: true,
        openedAt: true,
        escalatedAt: true,
        proposedVehicleId: true,
        proposedDriverId: true,
        proposedAt: true,
        proposedVehicle: {
          select: {
            id: true,
            registration: true,
            label: true,
            vehicleClass: true,
          },
        },
        proposedDriver: {
          select: {
            id: true,
            user: { select: { email: true, name: true } },
          },
        },
      },
    });
    // Carrier & driver identity stay permanently masked on sender job views (including COMPLETED).
    const revealCarrierIdentity = false;
    const mapped = this.mapJob(job, { revealCarrierIdentity });
    // Never expose carrier-net / split math on sender job detail.
    if (mapped.proposals?.length) {
      mapped.proposals = mapped.proposals.map(
        ({ netToCarrierCents: _net, ...rest }) => rest,
      ) as typeof mapped.proposals;
    }
    return {
      ...mapped,
      editability,
      trip: job.trip
        ? {
            id: job.trip.id,
            status: job.trip.status,
            completedAt: job.trip.completedAt?.toISOString() ?? null,
          }
        : null,
      completedAt: job.trip?.completedAt?.toISOString() ?? null,
      assignment: job.assignment
        ? {
            id: job.assignment.id,
            status: job.assignment.status,
            lockedAt: job.assignment.lockedAt,
            paidAndConfirmed: isAssignmentPaidAndConfirmed(job.assignment.status),
            driverInductionConfirmedAt: job.trip?.driverInductionConfirmedAt ?? null,
            driverInductionReference: job.trip?.driverInductionReference ?? null,
            driverInductionPreviouslyCompleted: Boolean(
              job.trip?.driverInductionPreviouslyCompleted,
            ),
            inductionDeadlineAt:
              job.trip?.inductionDeadlineAt ??
              (job.siteInductionUrl
                ? computeInductionDeadlineAt({
                    pickupAt: job.pickupAt,
                    deadlineHours: job.siteInductionDeadlineHours,
                  })
                : null),
            inductionStatus: computeInductionStatus({
              hasSiteInduction: Boolean(
                job.requiresSiteInduction ||
                  job.siteInductionUrl ||
                  job.stops.some((s) => Boolean(s.siteInductionUrl)),
              ),
              confirmedAt: job.trip?.driverInductionConfirmedAt,
              deadlineAt:
                job.trip?.inductionDeadlineAt ??
                (job.requiresSiteInduction ||
                job.siteInductionUrl ||
                job.stops.some((s) => Boolean(s.siteInductionUrl))
                  ? computeInductionDeadlineAt({
                      pickupAt: job.pickupAt,
                      deadlineHours: job.siteInductionDeadlineHours,
                    })
                  : null),
            }),
            stopInductions: (job.trip?.stopProgress ?? []).map((sp) => ({
              jobStopId: sp.jobStopId,
              confirmedAt: sp.driverInductionConfirmedAt ?? null,
              reference: sp.driverInductionReference ?? null,
              previouslyCompleted: Boolean(sp.driverInductionPreviouslyCompleted),
            })),
          }
        : null,
      payment: primaryPayment
        ? {
            id: primaryPayment.id,
            status: primaryPayment.status,
            amountIncGstCents: primaryPayment.amountIncGstCents,
            stripePaymentIntentId: primaryPayment.stripePaymentIntentId,
            type: primaryPayment.type,
          }
        : null,
      openException: openException
        ? {
            id: openException.id,
            kind: openException.kind,
            phase: openException.phase,
            status: openException.status,
            note: openException.note,
            openedAt: openException.openedAt,
            escalatedAt: openException.escalatedAt,
            proposedVehicleId: revealCarrierIdentity
              ? openException.proposedVehicleId
              : null,
            proposedDriverId: revealCarrierIdentity
              ? openException.proposedDriverId
              : null,
            proposedAt: openException.proposedAt,
            proposedVehicle: revealCarrierIdentity
              ? openException.proposedVehicle
                ? {
                    id: openException.proposedVehicle.id,
                    registration: openException.proposedVehicle.registration,
                    label: openException.proposedVehicle.label,
                    vehicleClass: openException.proposedVehicle.vehicleClass,
                  }
                : null
              : openException.proposedVehicle
                ? {
                    id: openException.proposedVehicle.id,
                    registration: null,
                    label: null,
                    vehicleClass: openException.proposedVehicle.vehicleClass,
                  }
                : null,
            proposedDriver: revealCarrierIdentity
              ? openException.proposedDriver
                ? {
                    id: openException.proposedDriver.id,
                    email: openException.proposedDriver.user?.email ?? null,
                    name: openException.proposedDriver.user?.name ?? null,
                  }
                : null
              : openException.proposedDriver
                ? {
                    id: openException.proposedDriver.id,
                    email: null,
                    name: null,
                  }
                : null,
          }
        : null,
      senderFee: await this.resolveSenderFeePreview(
        job.estimateIncGstCents ?? 0,
        job.senderCompanyId,
      ),
    };
  }

  /**
   * Resolve the live sender platform fee from PlatformSettings (+ any per-sender override)
   * so job creation and job detail always disclose the active fee % and mode dynamically.
   */
  private async resolveSenderFeePreview(
    baseIncGstCents: number,
    senderCompanyId: string | null,
  ): Promise<{
    feePercent: number;
    mode: SenderPlatformFeeMode;
    feeIncGstCents: number;
    chargeIncGstCents: number;
  } | null> {
    const safeBase = Number.isFinite(baseIncGstCents) && baseIncGstCents > 0 ? Math.round(baseIncGstCents) : 0;
    try {
      if (this.revenueSplit && typeof this.revenueSplit.resolveSenderFee === 'function') {
        const fee = await this.revenueSplit.resolveSenderFee({
          baseIncGstCents: safeBase,
          senderCompanyId,
        });
        return {
          feePercent: fee.feePercent,
          mode: fee.mode,
          feeIncGstCents: fee.feeIncGstCents,
          chargeIncGstCents: fee.chargeIncGstCents,
        };
      }
      if (this.prisma?.isConnected?.() && this.prisma.platformSettings?.findUnique) {
        const row = await this.prisma.platformSettings.findUnique({
          where: { id: 'default' },
          select: { senderPlatformFeePercent: true, senderPlatformFeeMode: true },
        });
        const applied = applySenderPlatformFee({
          baseIncGstCents: safeBase,
          feePercent: row?.senderPlatformFeePercent ?? 0,
          mode: ((row?.senderPlatformFeeMode as SenderPlatformFeeMode) ?? 'EXCLUSIVE'),
        });
        return {
          feePercent: applied.feePercent,
          mode: applied.mode,
          feeIncGstCents: applied.feeIncGstCents,
          chargeIncGstCents: applied.chargeIncGstCents,
        };
      }
    } catch {
      // Non-fatal: preview still succeeds if fee lookup fails.
    }
    return null;
  }

  /**
   * Suggest distance/duration from pickup + drop (mock Valhalla until real client is wired).
   * Does not persist; sender may edit the suggested km on create/update.
   */
  async previewRoute(input: JobRouteEstimateInput, principal?: AuthenticatedPrincipal) {
    const config = await this.getPricingConfig();
    const legacy = this.toLegacyFallback(config);
    const classes = await this.getActiveVehicleClasses();
    const sortedStops = input.stops.slice().sort((a, b) => a.sequence - b.sequence);
    const orderedStops =
      input.pricingModel === 'HOURLY' && sortedStops.length > 2
        ? orderStopsTspObjects(sortedStops)
        : sortedStops;
    const pricingClass =
      input.vehicleClass?.trim() ||
      [...classes].sort((a, b) => a.rank - b.rank)[0]?.code ||
      'UTE';
    const extraHandlingMinutes =
      (input.loadingMinutes ?? 0) + (input.unloadingMinutes ?? 0);
    const resolvedStopPoints = this.resolveStopPoints(orderedStops);
    const route = await this.resolveRouteForStops({
      stops: resolvedStopPoints,
      pricingModel: input.pricingModel,
      hourlyFloorHours: config.hourlyMinFloorHours,
      vehicleClass: pricingClass,
      requiresDg: input.requiresDg,
      extraHandlingMinutes,
    });

    const classRow = classes.find((c) => c.code === pricingClass);
    const rates = resolveClassRates(pricingClass, classRow, legacy);
    const globalFloor =
      input.pricingModel === 'HOURLY' ? legacy.hourlyMinBaseCents : legacy.perKmMinBaseCents;
    const marketEstimateIncGstCents = quoteForModel({
      pricingModel: input.pricingModel,
      rates,
      distanceKm: route.distanceKm,
      billableHours: route.billableHours,
      hourlyMinFloorHours: config.hourlyMinFloorHours,
      globalHardFloorCents: globalFloor,
      gstPercent: config.gstPercent,
    });
    const pickupStop =
      orderedStops.find((s) => s.stopType === 'PICKUP') ?? orderedStops[0] ?? null;
    const parsedPickupAt = input.pickupAt ? new Date(input.pickupAt) : null;
    const atDate =
      parsedPickupAt && !Number.isNaN(parsedPickupAt.getTime()) ? parsedPickupAt : null;
    const isTrailerClass = pricingClass === 'SEMI' || pricingClass === 'BDOUBLE';
    const floored = await this.withHardFloorEstimate({
      marketEstimateIncGstCents,
      gstPercent: config.gstPercent,
      vehicleClassCode: pricingClass,
      pricingModel: input.pricingModel,
      distanceKm: route.distanceKm,
      billableHours: route.billableHours,
      at: atDate,
      pickupState: pickupStop?.state ?? null,
      bodyCode: input.bodyCode ?? null,
      requiresReefer: Boolean(input.requiresReefer),
      requiresDg: Boolean(input.requiresDg),
      requiresMezzanineFloor: isTrailerClass && Boolean(input.requiresMezzanineFloor),
      backhaul: Boolean(input.isBackhaul),
    });
    const estimateIncGstCents = floored.estimate.amountIncGstCents;
    const range = estimateRangeIncGstCents({
      pricingModel: input.pricingModel,
      pricingClass,
      classes,
      legacy,
      distanceKm: route.distanceKm,
      billableHours: route.billableHours,
    });
    const minBillableHours =
      input.pricingModel === 'HOURLY' ? config.hourlyMinFloorHours : null;
    const legacyMinChargeEx =
      input.pricingModel === 'HOURLY'
        ? Math.max(
            globalFloor,
            rates.hourlyMinBaseCents,
            Math.round(config.hourlyMinFloorHours * rates.hourlyRateCents),
          )
        : Math.max(globalFloor, rates.perKmMinBaseCents);
    const legacyMinCharge = applyGstCents(legacyMinChargeEx, config.gstPercent);
    const hardFloorInc = floored.rateFloorIncGstCents ?? 0;
    const minChargeIncGstCents = Math.max(legacyMinCharge, hardFloorInc);
    const estimateExGstCents = gstSplitFromIncCents(
      estimateIncGstCents,
      config.gstPercent,
    ).amountExGstCents;
    const rangeMinModified = applyMarketModifiersIncGstCents({
      baseIncGstCents: range.minIncGstCents,
      gstPercent: config.gstPercent,
      pricingModel: input.pricingModel,
      bodyLoadingPct: floored.appliedModifiers.bodyLoadingPct,
      labourAddExGstCents: floored.appliedModifiers.labourAddExGstCents,
    });
    const rangeMaxModified = applyMarketModifiersIncGstCents({
      baseIncGstCents: range.maxIncGstCents,
      gstPercent: config.gstPercent,
      pricingModel: input.pricingModel,
      bodyLoadingPct: floored.appliedModifiers.bodyLoadingPct,
      labourAddExGstCents: floored.appliedModifiers.labourAddExGstCents,
    });
    const rangeMinIncGstCents = Math.max(rangeMinModified, hardFloorInc);
    const rangeMaxIncGstCents = Math.max(rangeMaxModified, hardFloorInc);
    const rangeMinExGstCents = gstSplitFromIncCents(
      rangeMinIncGstCents,
      config.gstPercent,
    ).amountExGstCents;
    const rangeMaxExGstCents = gstSplitFromIncCents(
      rangeMaxIncGstCents,
      config.gstPercent,
    ).amountExGstCents;
    const pricingRec = recommendPricingModel({
      distanceKm: route.distanceKm,
      stopCount: orderedStops.length,
    });

    let senderCompanyId: string | null = null;
    if (principal?.kind === 'user' && this.prisma?.isConnected?.() && this.prisma.user?.findUnique) {
      const senderUser = await this.prisma.user.findUnique({
        where: { id: principal.id },
        select: { companyId: true },
      });
      senderCompanyId = senderUser?.companyId ?? null;
    }
    const senderFee = await this.resolveSenderFeePreview(estimateIncGstCents, senderCompanyId);

    return {
      distanceKm: route.distanceKm,
      durationMinutes: route.totalDurationMinutes,
      drivingMinutes: route.drivingMinutes,
      fatigueBreakMinutes: route.fatigueBreakMinutes,
      billableHours: route.billableHours,
      minBillableHours,
      hourlyRateCents: input.pricingModel === 'HOURLY' ? rates.hourlyRateCents : null,
      perKmRateCents: input.pricingModel === 'PER_KM' ? rates.perKmRateCents : null,
      minBaseCents: Math.max(
        applyGstCents(
          Math.max(
            globalFloor,
            input.pricingModel === 'HOURLY' ? rates.hourlyMinBaseCents : rates.perKmMinBaseCents,
          ),
          config.gstPercent,
        ),
        hardFloorInc,
      ),
      minChargeIncGstCents,
      estimateExGstCents,
      estimateIncGstCents,
      pricingVehicleClass: pricingClass,
      estimateRange: {
        minExGstCents: rangeMinExGstCents,
        maxExGstCents: rangeMaxExGstCents,
        minIncGstCents: rangeMinIncGstCents,
        maxIncGstCents: rangeMaxIncGstCents,
        maxClassCode: range.maxClassCode,
      },
      rateFloorExGstCents: floored.rateFloorExGstCents,
      rateFloorIncGstCents: floored.rateFloorIncGstCents,
      rateFloorVersionId: floored.rateFloorVersionId,
      senderFee,
      recommendedPricingModel: pricingRec.recommendedPricingModel,
      recommendationReason: pricingRec.recommendationReason,
      hasToll: route.hasToll ?? null,
      mock: route.mock,
      routeSource: route.routeSource ?? (route.mock ? 'mock' : 'valhalla'),
      encodedPolyline: route.encodedPolyline ?? null,
    };
  }

  async listSenderSiteInductions(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'SENDER') {
      throw new ForbiddenException('Sender required');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      select: { companyId: true },
    });
    if (!user?.companyId) {
      return { items: [] };
    }
    const items = await this.prisma.senderSiteInduction.findMany({
      where: { companyId: user.companyId },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    return { items };
  }

  private async upsertSenderSiteInductionIfProvided(
    companyId: string,
    stops: Array<{
      stopType: string;
      addressLine?: string | null;
      suburb?: string | null;
      state?: string | null;
      postcode?: string | null;
    }>,
    input: {
      siteInductionUrl?: string | null;
      siteInductionNotes?: string | null;
      siteInductionMode?: string | null;
      siteInductionDeadlineHours?: number | null;
    },
  ) {
    const url = input.siteInductionUrl?.trim();
    if (!url) return;
    const pickup = stops.find((s) => s.stopType === 'PICKUP') ?? stops[0];
    const siteKey = buildSenderSiteKey(pickup);
    if (!siteKey) return;
    const siteLabel =
      [pickup?.addressLine, pickup?.suburb, pickup?.state, pickup?.postcode]
        .map((p) => (p ?? '').trim())
        .filter(Boolean)
        .join(', ')
        .slice(0, 160) || siteKey;
    try {
      await this.prisma.senderSiteInduction.upsert({
        where: { companyId_siteKey: { companyId, siteKey } },
        create: {
          companyId,
          siteKey,
          siteLabel,
          inductionUrl: url,
          inductionNotes: input.siteInductionNotes?.trim() || null,
          defaultMode: (input.siteInductionMode ?? 'REQUIRED_AFTER_AWARD') as never,
          defaultDeadlineHours: input.siteInductionDeadlineHours ?? 24,
        },
        update: {
          siteLabel,
          inductionUrl: url,
          inductionNotes: input.siteInductionNotes?.trim() || null,
          defaultMode: (input.siteInductionMode ?? 'REQUIRED_AFTER_AWARD') as never,
          defaultDeadlineHours: input.siteInductionDeadlineHours ?? 24,
        },
      });
    } catch (err) {
      this.logger.warn(
        `SenderSiteInduction upsert skipped for company=${companyId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async shortlistProposal(
    principal: AuthenticatedPrincipal,
    jobId: string,
    proposalId: string,
  ) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'SENDER') {
      throw new ForbiddenException('Sender required');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      select: { id: true, companyId: true },
    });
    if (!user?.companyId) throw new NotFoundException('Sender company not found');

    const job = await this.prisma.job.findFirst({
      where: { id: jobId, senderCompanyId: user.companyId },
      include: { stops: { orderBy: { sequence: 'asc' } } },
    });
    if (!job) throw new NotFoundException('Job not found');

    const proposal = await this.prisma.proposal.findFirst({
      where: { id: proposalId, jobId: job.id, status: ProposalStatus.SUBMITTED },
      select: { id: true, carrierCompanyId: true, shortlistedAt: true },
    });
    if (!proposal) throw new NotFoundException('Submitted proposal not found');

    const updated = await this.prisma.proposal.update({
      where: { id: proposal.id },
      data: { shortlistedAt: proposal.shortlistedAt ?? new Date() },
      select: { id: true, shortlistedAt: true },
    });

    if (this.inbox && !proposal.shortlistedAt) {
      const carrierUsers = await this.inbox.userIdsForCompanies({
        companyIds: [proposal.carrierCompanyId],
        roles: [PlatformRole.TRANSPORT_COMPANY],
      });
      if (carrierUsers.length > 0) {
        const jobLabel = job.title || job.id.slice(0, 8);
        void this.inbox.notifyUsers({
          userIds: carrierUsers,
          type: NotificationType.INDUCTION_ASSIGNED,
          title: `Shortlisted for ${jobLabel} — site induction link shared`,
          body: 'The sender shortlisted your bid and shared the site induction link. Open the job board to view it.',
          href: '/market',
          entityType: 'Job',
          entityId: job.id,
        });
      }
    }

    return updated;
  }

  async updateJobSiteInduction(
    principal: AuthenticatedPrincipal,
    jobId: string,
    input: JobSiteInductionUpdateInput,
  ) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'SENDER') {
      throw new ForbiddenException('Sender required');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      select: { id: true, companyId: true },
    });
    if (!user?.companyId) throw new NotFoundException('Sender company not found');

    const job = await this.prisma.job.findFirst({
      where: { id: jobId, senderCompanyId: user.companyId },
      include: {
        stops: { orderBy: { sequence: 'asc' } },
        assignment: {
          include: {
            driver: { select: { id: true, userId: true } },
            trip: {
              select: {
                id: true,
                status: true,
                startedAt: true,
                driverInductionConfirmedAt: true,
                inductionDeadlineAt: true,
              },
            },
          },
        },
      },
    });
    if (!job) throw new NotFoundException('Job not found');
    if (
      job.status === JobStatus.COMPLETED ||
      job.status === JobStatus.CANCELLED ||
      job.assignment?.trip?.status === TripStatus.COMPLETED ||
      job.assignment?.trip?.status === TripStatus.CANCELLED
    ) {
      throw new BadRequestException('Cannot edit site induction on a completed or cancelled job');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.job.update({
        where: { id: job.id },
        data: {
          ...(input.siteInductionUrl !== undefined
            ? {
                siteInductionUrl: input.siteInductionUrl ?? null,
                ...(input.siteInductionUrl ? { requiresSiteInduction: true } : {}),
              }
            : {}),
          ...(input.siteInductionNotes !== undefined
            ? { siteInductionNotes: input.siteInductionNotes?.trim() || null }
            : {}),
        },
      });
      if (input.stopInductions && input.stopInductions.length > 0) {
        const validStopIds = new Set(job.stops.map((s) => s.id));
        for (const st of input.stopInductions) {
          if (!validStopIds.has(st.stopId)) continue;
          await tx.jobStop.update({
            where: { id: st.stopId },
            data: {
              ...(st.siteInductionUrl !== undefined
                ? { siteInductionUrl: st.siteInductionUrl ?? null }
                : {}),
              ...(st.siteInductionNotes !== undefined
                ? { siteInductionNotes: st.siteInductionNotes?.trim() || null }
                : {}),
            },
          });
        }
      }

      // Sync existing Trip induction deadline & saved DriverSiteInduction auto-completion
      // whenever the sender adds/updates an induction URL after award.
      const existingTrip = job.assignment?.trip ?? null;
      const effectiveUrl =
        input.siteInductionUrl !== undefined ? input.siteInductionUrl : job.siteInductionUrl;
      const hasAnyStopUrl = Boolean(
        input.stopInductions?.some((s) => Boolean(s.siteInductionUrl)) ||
          job.stops.some((s) => Boolean(s.siteInductionUrl)),
      );
      if (existingTrip && !existingTrip.driverInductionConfirmedAt && (effectiveUrl || hasAnyStopUrl)) {
        let savedDriverInduction: { completedAt: Date; reference: string | null } | null = null;
        if (effectiveUrl && job.assignment?.driver?.id && tx.driverSiteInduction?.findUnique) {
          const rec = await tx.driverSiteInduction.findUnique({
            where: {
              driverId_inductionUrlNormalized: {
                driverId: job.assignment.driver.id,
                inductionUrlNormalized: normalizeInductionUrl(effectiveUrl),
              },
            },
            select: { completedAt: true, reference: true, expiresAt: true },
          });
          if (rec && isDriverInductionValidForPickup(rec.expiresAt, job.pickupAt)) {
            savedDriverInduction = { completedAt: rec.completedAt, reference: rec.reference };
          }
        }
        const now = new Date();
        const needsFreshDeadline =
          !existingTrip.startedAt &&
          (!existingTrip.inductionDeadlineAt ||
            existingTrip.inductionDeadlineAt.getTime() <= now.getTime());
        const nextDeadline = needsFreshDeadline
          ? computeInductionDeadlineAt({
              pickupAt: job.pickupAt,
              deadlineHours: job.siteInductionDeadlineHours,
              now,
            })
          : undefined;
        // If pickup itself has already passed when link is finally shared pre-start, grant a 2-hour grace window
        // so the sender & driver do not immediately see "Overdue" the moment the link is sent.
        const adjustedDeadline =
          nextDeadline && nextDeadline.getTime() <= now.getTime()
            ? new Date(now.getTime() + 2 * 60 * 60 * 1000)
            : nextDeadline;

        if (savedDriverInduction || adjustedDeadline) {
          await tx.trip.update({
            where: { id: existingTrip.id },
            data: {
              ...(savedDriverInduction
                ? {
                    driverInductionConfirmedAt: savedDriverInduction.completedAt,
                    driverInductionReference: savedDriverInduction.reference,
                    driverInductionPreviouslyCompleted: true,
                  }
                : {}),
              ...(adjustedDeadline
                ? {
                    inductionDeadlineAt: adjustedDeadline,
                    inductionOverdueAlertedAt: null,
                  }
                : {}),
            },
          });
        }
      }
    });

    if (input.siteInductionUrl) {
      await this.upsertSenderSiteInductionIfProvided(job.senderCompanyId, job.stops, {
        siteInductionUrl: input.siteInductionUrl,
        siteInductionNotes: input.siteInductionNotes,
        siteInductionMode: job.siteInductionMode,
        siteInductionDeadlineHours: job.siteInductionDeadlineHours,
      });
    }

    // Client spec (#5): if already awarded, immediately notify the assigned driver & carrier
    if (this.inbox && job.assignment) {
      const jobLabel = job.title || job.id.slice(0, 8);
      const driverUserId = job.assignment.driver?.userId;
      const tripId = job.assignment.trip?.id;
      if (driverUserId) {
        void this.inbox.notifyUsers({
          userIds: [driverUserId],
          type: NotificationType.INDUCTION_ASSIGNED,
          title: `Site induction updated: ${jobLabel}`,
          body: 'The sender updated the site induction link or instructions. Open your trip screen to view the latest details.',
          href: tripId ? `/trips/${tripId}` : '/trips',
          entityType: tripId ? 'Trip' : 'Job',
          entityId: tripId ?? job.id,
        });
      }
      if (job.assignment.carrierCompanyId) {
        const carrierUsers = await this.inbox.userIdsForCompanies({
          companyIds: [job.assignment.carrierCompanyId],
          roles: [PlatformRole.TRANSPORT_COMPANY],
        });
        if (carrierUsers.length > 0) {
          void this.inbox.notifyUsers({
            userIds: carrierUsers,
            type: NotificationType.INDUCTION_ASSIGNED,
            title: `Site induction updated: ${jobLabel}`,
            body: 'The sender updated the site induction link or instructions on an awarded job.',
            href: '/carrier/assignments',
            entityType: 'Job',
            entityId: job.id,
          });
        }
      }
    }

    return this.getJobForSender(principal, jobId);
  }

  async createJob(principal: AuthenticatedPrincipal, input: JobCreateInput) {
    this.ensureDatabase();
    const eligibility = await this.senderService.getBookingEligibility(principal);
    if (!eligibility.canDraft) {
      throw new ForbiddenException({
        message:
          'Sender cannot create draft jobs while the company is rejected or suspended. Open /sender/onboarding for status.',
        code: 'SENDER_NOT_DRAFT_READY',
        goNoGo: eligibility.goNoGo,
        href: '/sender/onboarding',
      });
    }

    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: { company: { include: { homeRegion: true } } },
    });
    if (!user?.company) throw new NotFoundException('Sender company not found');

    const openDrafts = await this.prisma.job.count({
      where: { senderCompanyId: user.company.id, status: JobStatus.DRAFT },
    });
    if (openDrafts >= MAX_OPEN_DRAFT_JOBS_PER_SENDER) {
      throw new BadRequestException({
        message: `You already have ${MAX_OPEN_DRAFT_JOBS_PER_SENDER} draft jobs. Publish or cancel one before creating another.`,
        code: 'SENDER_DRAFT_LIMIT',
        limit: MAX_OPEN_DRAFT_JOBS_PER_SENDER,
      });
    }

    if (!input.siteDisclaimerAccepted) {
      throw new BadRequestException('Site access disclaimer must be accepted');
    }
    if (!input.receiverEmail || !input.receiverName) {
      throw new BadRequestException('Receiver name + email required');
    }

    for (const stop of input.stops) {
      if (stop.stopType === 'DROPOFF' && input.stops.filter((s) => s.stopType === 'DROPOFF').length > 1) {
        if (!stop.receiverEmail || !stop.receiverName) {
          throw new BadRequestException('Each drop requires receiver name + email for multi-drop');
        }
      }
    }

    const loadProfile = buildStopLoadProfile(input.stops);
    if (loadProfile.hasStopWeights && !loadProfile.ok) {
      throw new BadRequestException({
        message: loadProfile.errors[0] ?? 'Invalid stop load weights',
        code: 'STOP_LOAD_INVALID',
        errors: loadProfile.errors,
      });
    }
    const deadWeightKg = loadProfile.hasStopWeights
      ? loadProfile.totalPickupKg
      : input.deadWeightKg;
    const volumetricKg =
      (input.lengthCm * input.widthCm * input.heightCm) / 4000;
    const chargeable = chargeableWeightKg({
      deadWeightKg,
      lengthCm: input.lengthCm,
      widthCm: input.widthCm,
      heightCm: input.heightCm,
    });
    const classWeightKg = classWeightKgFromProfile(
      loadProfile,
      volumetricKg,
      deadWeightKg,
    );
    const vehicleClasses = await this.getActiveVehicleClasses();
    const rankMap = Object.fromEntries(vehicleClasses.map((c) => [c.code, c.rank]));
    const recommended = recommendVehicleClass(
      classWeightKg,
      {
        lengthCm: input.lengthCm,
        widthCm: input.widthCm,
        heightCm: input.heightCm,
      },
      vehicleClasses,
      { loadTypes: input.loadTypes },
    );
    const minClass = input.minVehicleClass ?? recommended;
    const minClassSpec = vehicleClasses.find(
      (c) => c.code.toUpperCase() === minClass.toUpperCase(),
    );
    if (!isVehicleClassCompatibleWithLoadTypes(minClass, input.loadTypes)) {
      throw new BadRequestException({
        message: `Vehicle class ${minClass} is not capable of carrying the selected load type (recommended ${recommended})`,
        code: 'VEHICLE_CLASS_INCOMPATIBLE',
        recommended,
        chargeableWeightKg: chargeable,
        peakOnboardKg: loadProfile.hasStopWeights ? loadProfile.peakOnboardKg : null,
      });
    }
    if (
      !isVehicleClassAdequate(minClass, recommended, rankMap) ||
      (minClassSpec &&
        !vehicleClassFitsCargo(minClassSpec, classWeightKg, {
          lengthCm: input.lengthCm,
          widthCm: input.widthCm,
          heightCm: input.heightCm,
        }))
    ) {
      throw new BadRequestException({
        message: `Vehicle class ${minClass} is undersized for peak/chargeable ${classWeightKg.toFixed(1)} kg or cargo dimensions (min ${recommended})`,
        code: 'VEHICLE_CLASS_UNDERSIZE',
        recommended,
        chargeableWeightKg: chargeable,
        peakOnboardKg: loadProfile.hasStopWeights ? loadProfile.peakOnboardKg : null,
      });
    }

    const requiresDg = input.loadTypes.includes('DG');
    const requiresReefer = input.loadTypes.includes('REEFER');
    const requiresOversize = input.loadTypes.includes('OVERSIZE');

    let dgDocumentId: string | null = null;
    if (requiresDg && input.dgDocumentId) {
      const dgDoc = await this.prisma.complianceDocument.findFirst({
        where: { id: input.dgDocumentId, companyId: user.company.id },
        select: { id: true },
      });
      if (!dgDoc) {
        throw new BadRequestException('DG document not found for this sender company');
      }
      dgDocumentId = dgDoc.id;
    }

    const sortedStops = input.stops.slice().sort((a, b) => a.sequence - b.sequence);
    const persistedStops =
      input.pricingModel === 'HOURLY' && sortedStops.length > 2
        ? orderStopsTspObjects(sortedStops)
        : sortedStops;
    const config = await this.getPricingConfig();
    const legacy = this.toLegacyFallback(config);
    // Authoritative route: Valhalla road route is source of truth when available;
    // manual distanceKm is only a degraded fallback when Valhalla is unavailable.
    const resolvedCreatePoints = this.resolveStopPoints(persistedStops);
    const route = await this.resolveAuthoritativeRouteForJob({
      stops: resolvedCreatePoints,
      pricingModel: input.pricingModel,
      hourlyFloorHours: config.hourlyMinFloorHours,
      vehicleClass: minClass,
      requiresDg,
      fallbackDistanceKm: input.distanceKm,
    });
    this.assertLinehaulPricingModel({
      pricingModel: input.pricingModel,
      stopCount: persistedStops.length,
      distanceKm: route.distanceKm,
    });

    const pricingVehicleClass = minClass;
    const pricingRow = vehicleClasses.find((c) => c.code === pricingVehicleClass);
    const rates = resolveClassRates(pricingVehicleClass, pricingRow, legacy);
    const globalFloor =
      input.pricingModel === 'HOURLY' ? legacy.hourlyMinBaseCents : legacy.perKmMinBaseCents;
    const marketEstimateInc = quoteForModel({
      pricingModel: input.pricingModel,
      rates,
      distanceKm: route.distanceKm,
      billableHours: route.billableHours,
      hourlyMinFloorHours: config.hourlyMinFloorHours,
      globalHardFloorCents: globalFloor,
      gstPercent: config.gstPercent,
    });
    const gstRatePercent = config.gstPercent;
    const pickupStopForFloor =
      persistedStops.find((s) => s.stopType === 'PICKUP') ?? persistedStops[0] ?? null;
    const isTrailerClass = minClass === 'SEMI' || minClass === 'BDOUBLE';
    const requiredTrailerBodyType = isTrailerClass ? (input.requiredTrailerBodyType ?? null) : null;
    const requiresMezzanineFloor = isTrailerClass && Boolean(input.requiresMezzanineFloor);
    const resolvedBodyCode = inferJobBodyCode({
      explicitBodyCode: input.bodyCode,
      vehicleClassCode: pricingVehicleClass,
      loadTypeSubtypes: input.loadTypeSubtypes,
      siteFacility: input.siteFacility,
      deadWeightKg,
      requiredTrailerBodyType,
    });
    const floored = await this.withHardFloorEstimate({
      marketEstimateIncGstCents: marketEstimateInc,
      gstPercent: gstRatePercent,
      vehicleClassCode: pricingVehicleClass,
      pricingModel: input.pricingModel,
      distanceKm: route.distanceKm,
      billableHours: route.billableHours,
      at: new Date(input.pickupAt),
      pickupState: pickupStopForFloor?.state ?? null,
      bodyCode: resolvedBodyCode,
      requiresReefer,
      requiresDg,
      requiresMezzanineFloor,
      backhaul: input.isBackhaul ?? false,
    });
    const estimate = floored.estimate;
    const estimateBreakdown = buildEstimateBreakdown({
      pricingModel: input.pricingModel,
      rates,
      distanceKm: route.distanceKm,
      billableHours: route.billableHours,
      hourlyMinFloorHours: config.hourlyMinFloorHours,
      globalHardFloorCents: globalFloor,
      gstPercent: gstRatePercent,
      bodyLoadingPct: floored.appliedModifiers.bodyLoadingPct,
      labourAddExGstCents: floored.appliedModifiers.labourAddExGstCents,
      rateFloorIncGstCents: floored.rateFloorIncGstCents,
      routeDurationMinutes: route.totalDurationMinutes,
      routeFatigueBreakMinutes: route.fatigueBreakMinutes,
    });

    const origin = await this.resolveJobOrigin(persistedStops, user.company.homeRegionId);

    const job = await this.prisma.job.create({
      data: {
        senderCompanyId: user.company.id,
        status: JobStatus.DRAFT,
        pricingModel:
          input.pricingModel === 'HOURLY' ? JobPricingModel.HOURLY : JobPricingModel.PER_KM,
        title: input.title ?? `${input.pricingModel} job`,
        poReference: input.poReference?.trim() || null,
        originRegionId: origin.originRegionId,
        originTerritoryId: origin.originTerritoryId,
        receiverName: input.receiverName,
        receiverEmail: input.receiverEmail,
        receiverPhone: input.receiverPhone,
        receiverAltEmail: input.receiverAltEmail ?? null,
        receiverAltPhone: input.receiverAltPhone ?? null,
        pickupAt: new Date(input.pickupAt),
        dropoffWindowStart: input.dropoffWindowStart?.trim() || null,
        dropoffWindowEnd: input.dropoffWindowEnd?.trim() || null,
        deadWeightKg,
        lengthCm: input.lengthCm,
        widthCm: input.widthCm,
        heightCm: input.heightCm,
        chargeableWeightKg: Math.round(chargeable * 10) / 10,
        loadTypes: input.loadTypes,
        loadTypeSubtypes: input.loadTypeSubtypes ?? [],
        requiresDg,
        dgDocumentId,
        requiresReefer,
        requiresOversize,
        minVehicleClass: minClass,
        recommendedVehicleClass: recommended,
        requiredTrailerBodyType: requiredTrailerBodyType as never,
        requiresMezzanineFloor,
        pricingVehicleClass,
        siteManeuverability: input.siteManeuverability,
        siteFacility: input.siteFacility,
        requiresSiteInduction: Boolean(
          input.requiresSiteInduction ||
            input.siteInductionUrl ||
            input.stops.some((s) => Boolean((s as { siteInductionUrl?: string | null }).siteInductionUrl)),
        ),
        siteInductionUrl: input.siteInductionUrl ?? null,
        siteInductionNotes: input.siteInductionNotes?.trim() || null,
        siteInductionMode: (input.siteInductionMode ?? 'REQUIRED_AFTER_AWARD') as never,
        siteInductionDeadlineHours: input.siteInductionDeadlineHours ?? 24,
        siteDisclaimerAcceptedAt: new Date(),
        hourlyPattern: input.hourlyPattern ?? null,
        routeDistanceKm: route.distanceKm,
        routeDurationMinutes: route.totalDurationMinutes,
        routeFatigueBreakMinutes: route.fatigueBreakMinutes,
        billableHours: route.billableHours,
        estimateExGstCents: estimate.amountExGstCents,
        estimateGstCents: estimate.amountGstCents,
        estimateIncGstCents: estimate.amountIncGstCents,
        estimateBreakdown: estimateBreakdown as object,
        rateFloorVersionId: floored.rateFloorVersionId,
        rateFloorExGstCents: floored.rateFloorExGstCents,
        rateFloorIncGstCents: floored.rateFloorIncGstCents,
        rateFloorBreakdown:
          floored.rateFloorBreakdown != null
            ? (floored.rateFloorBreakdown as object)
            : undefined,
        isBackhaul: input.isBackhaul ?? false,
        stops: {
          create: persistedStops.map((s, index) => ({
            sequence: index,
            stopType: s.stopType,
            label: s.label,
            addressLine: s.addressLine,
            suburb: s.suburb,
            state: s.state,
            postcode: s.postcode,
            lat: resolvedCreatePoints[index]?.lat ?? s.lat,
            lng: resolvedCreatePoints[index]?.lng ?? s.lng,
            receiverName: s.stopType === 'DROPOFF' ? (s.receiverName ?? null) : null,
            receiverEmail: s.stopType === 'DROPOFF' ? (s.receiverEmail ?? null) : null,
            pickupContactName:
              s.stopType === 'PICKUP'
                ? ((s as { pickupContactName?: string | null }).pickupContactName?.trim() || null)
                : null,
            pickupContactEmail:
              s.stopType === 'PICKUP'
                ? ((s as { pickupContactEmail?: string | null }).pickupContactEmail?.trim() || null)
                : null,
            pickupContactPhone:
              s.stopType === 'PICKUP'
                ? ((s as { pickupContactPhone?: string | null }).pickupContactPhone?.trim() || null)
                : null,
            weightKg: s.weightKg ?? null,
            siteInductionUrl: (s as { siteInductionUrl?: string | null }).siteInductionUrl ?? null,
            siteInductionNotes:
              (s as { siteInductionNotes?: string | null }).siteInductionNotes?.trim() || null,
          })),
        },
      },
      include: {
        stops: { orderBy: { sequence: 'asc' } },
        dgDocument: { select: { id: true, originalFilename: true } },
      },
    });

    await this.upsertSenderSiteInductionIfProvided(job.senderCompanyId, job.stops, input);

    await this.audit.recordPlatform({
      action: AuditAction.JOB_CREATED,
      actorUserId: user.id,
      entityType: 'Job',
      entityId: job.id,
      metadata: { pricingModel: input.pricingModel, minClass, chargeable },
    });

    if (this.rateFloor && floored.hardFloor && floored.rateFloorVersionId) {
      const fuelIndexId =
        typeof floored.hardFloor.breakdown?.fuelIndexId === 'string'
          ? floored.hardFloor.breakdown.fuelIndexId
          : null;
      await this.rateFloor.recordCheck({
        jobId: job.id,
        actorUserId: user.id,
        versionId: floored.rateFloorVersionId,
        fuelIndexId,
        inputs: {
          vehicleClassCode: pricingVehicleClass,
          pricingModel: input.pricingModel,
          distanceKm: route.distanceKm,
          billableHours: route.billableHours,
          source: 'JOB_CREATE',
        },
        breakdown: floored.hardFloor.breakdown,
        floorExGstCents: floored.hardFloor.floorExGstCents,
        floorIncGstCents: floored.hardFloor.floorIncGstCents,
        offeredIncGstCents: estimate.amountIncGstCents,
        result: 'PASS',
      });
    }

    return this.mapJob(job);
  }

  async loadJobForEdit(jobId: string, senderCompanyId: string) {
    const existing = await this.prisma.job.findFirst({
      where: { id: jobId, senderCompanyId },
      include: {
        assignment: { select: { status: true } },
        trip: {
          select: {
            status: true,
            stopProgress: { select: { jobStopId: true, exitedAt: true } },
          },
        },
        stops: { select: { id: true, stopType: true } },
      },
    });
    if (!existing) throw new NotFoundException('Job not found');
    return existing;
  }

  async updateJob(principal: AuthenticatedPrincipal, jobId: string, input: JobCreateInput) {
    this.ensureDatabase();
    const eligibility = await this.senderService.getBookingEligibility(principal);
    if (!eligibility.canDraft) {
      throw new ForbiddenException({
        message:
          'Sender cannot update jobs while the company is rejected or suspended. Open /sender/onboarding for status.',
        code: 'SENDER_NOT_DRAFT_READY',
        goNoGo: eligibility.goNoGo,
        href: '/sender/onboarding',
      });
    }

    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: { company: { include: { homeRegion: true } } },
    });
    if (!user?.company) throw new NotFoundException('Sender company not found');

    const existing = await this.loadJobForEdit(jobId, user.company.id);
    const editability = resolveJobEditMode(existing);
    if (editability.mode === 'NONE') {
      throw new BadRequestException({
        message: editability.reason,
        code: 'JOB_NOT_EDITABLE',
        editability,
      });
    }
    if (editability.mode === 'RECEIVER') {
      throw new BadRequestException({
        message:
          'Only receiver details can be edited now — use the receiver update payload',
        code: 'JOB_RECEIVER_EDIT_ONLY',
        editability,
      });
    }

    // Prevent bait-and-switch mutation while live carrier bids exist (QA-OPS-01).
    if (typeof this.prisma.proposal?.count === 'function') {
      const liveBids = await this.prisma.proposal.count({
        where: {
          jobId: existing.id,
          status: { in: [ProposalStatus.SUBMITTED, ProposalStatus.ACCEPTED] },
        },
      });
      if (liveBids > 0) {
        throw new ConflictException({
          message:
            'Job cannot be modified while active carrier bids exist. Cancel and re-post if load or route details changed.',
          code: 'JOB_HAS_LIVE_BIDS',
        });
      }
    }

    if (!input.siteDisclaimerAccepted) {
      throw new BadRequestException('Site access disclaimer must be accepted');
    }
    if (!input.receiverEmail || !input.receiverName) {
      throw new BadRequestException('Receiver name + email required');
    }

    for (const stop of input.stops) {
      if (stop.stopType === 'DROPOFF' && input.stops.filter((s) => s.stopType === 'DROPOFF').length > 1) {
        if (!stop.receiverEmail || !stop.receiverName) {
          throw new BadRequestException('Each drop requires receiver name + email for multi-drop');
        }
      }
    }

    const loadProfile = buildStopLoadProfile(input.stops);
    if (loadProfile.hasStopWeights && !loadProfile.ok) {
      throw new BadRequestException({
        message: loadProfile.errors[0] ?? 'Invalid stop load weights',
        code: 'STOP_LOAD_INVALID',
        errors: loadProfile.errors,
      });
    }
    const deadWeightKg = loadProfile.hasStopWeights
      ? loadProfile.totalPickupKg
      : input.deadWeightKg;
    const volumetricKg =
      (input.lengthCm * input.widthCm * input.heightCm) / 4000;
    const chargeable = chargeableWeightKg({
      deadWeightKg,
      lengthCm: input.lengthCm,
      widthCm: input.widthCm,
      heightCm: input.heightCm,
    });
    const classWeightKg = classWeightKgFromProfile(
      loadProfile,
      volumetricKg,
      deadWeightKg,
    );
    const vehicleClasses = await this.getActiveVehicleClasses();
    const rankMap = Object.fromEntries(vehicleClasses.map((c) => [c.code, c.rank]));
    const recommended = recommendVehicleClass(
      classWeightKg,
      {
        lengthCm: input.lengthCm,
        widthCm: input.widthCm,
        heightCm: input.heightCm,
      },
      vehicleClasses,
      { loadTypes: input.loadTypes },
    );
    const minClass = input.minVehicleClass ?? recommended;
    const minClassSpec = vehicleClasses.find(
      (c) => c.code.toUpperCase() === minClass.toUpperCase(),
    );
    if (!isVehicleClassCompatibleWithLoadTypes(minClass, input.loadTypes)) {
      throw new BadRequestException({
        message: `Vehicle class ${minClass} is not capable of carrying the selected load type (recommended ${recommended})`,
        code: 'VEHICLE_CLASS_INCOMPATIBLE',
        recommended,
        chargeableWeightKg: chargeable,
        peakOnboardKg: loadProfile.hasStopWeights ? loadProfile.peakOnboardKg : null,
      });
    }
    if (
      !isVehicleClassAdequate(minClass, recommended, rankMap) ||
      (minClassSpec &&
        !vehicleClassFitsCargo(minClassSpec, classWeightKg, {
          lengthCm: input.lengthCm,
          widthCm: input.widthCm,
          heightCm: input.heightCm,
        }))
    ) {
      throw new BadRequestException({
        message: `Vehicle class ${minClass} is undersized for peak/chargeable ${classWeightKg.toFixed(1)} kg or cargo dimensions (min ${recommended})`,
        code: 'VEHICLE_CLASS_UNDERSIZE',
        recommended,
        chargeableWeightKg: chargeable,
        peakOnboardKg: loadProfile.hasStopWeights ? loadProfile.peakOnboardKg : null,
      });
    }

    const requiresDg = input.loadTypes.includes('DG');
    const requiresReefer = input.loadTypes.includes('REEFER');
    const requiresOversize = input.loadTypes.includes('OVERSIZE');

    let dgDocumentId: string | null | undefined = requiresDg ? undefined : null;
    if (requiresDg && input.dgDocumentId) {
      const dgDoc = await this.prisma.complianceDocument.findFirst({
        where: { id: input.dgDocumentId, companyId: user.company.id },
        select: { id: true },
      });
      if (!dgDoc) {
        throw new BadRequestException('DG document not found for this sender company');
      }
      dgDocumentId = dgDoc.id;
    }

    const sortedStops = input.stops.slice().sort((a, b) => a.sequence - b.sequence);
    const persistedStops =
      input.pricingModel === 'HOURLY' && sortedStops.length > 2
        ? orderStopsTspObjects(sortedStops)
        : sortedStops;
    const config = await this.getPricingConfig();
    const legacy = this.toLegacyFallback(config);
    const resolvedUpdatePoints = this.resolveStopPoints(persistedStops);
    const route = await this.resolveAuthoritativeRouteForJob({
      stops: resolvedUpdatePoints,
      pricingModel: input.pricingModel,
      hourlyFloorHours: config.hourlyMinFloorHours,
      vehicleClass: minClass,
      requiresDg,
      fallbackDistanceKm: input.distanceKm,
    });
    this.assertLinehaulPricingModel({
      pricingModel: input.pricingModel,
      stopCount: persistedStops.length,
      distanceKm: route.distanceKm,
    });

    const pricingVehicleClass = minClass;
    const pricingRow = vehicleClasses.find((c) => c.code === pricingVehicleClass);
    const rates = resolveClassRates(pricingVehicleClass, pricingRow, legacy);
    const globalFloor =
      input.pricingModel === 'HOURLY' ? legacy.hourlyMinBaseCents : legacy.perKmMinBaseCents;
    const marketEstimateInc = quoteForModel({
      pricingModel: input.pricingModel,
      rates,
      distanceKm: route.distanceKm,
      billableHours: route.billableHours,
      hourlyMinFloorHours: config.hourlyMinFloorHours,
      globalHardFloorCents: globalFloor,
      gstPercent: config.gstPercent,
    });
    const gstRatePercent = config.gstPercent;
    const pickupStopForFloor =
      persistedStops.find((s) => s.stopType === 'PICKUP') ?? persistedStops[0] ?? null;
    const isTrailerClass = minClass === 'SEMI' || minClass === 'BDOUBLE';
    const requiredTrailerBodyType = isTrailerClass ? (input.requiredTrailerBodyType ?? null) : null;
    const requiresMezzanineFloor = isTrailerClass && Boolean(input.requiresMezzanineFloor);
    const resolvedBodyCode = inferJobBodyCode({
      explicitBodyCode: input.bodyCode,
      vehicleClassCode: pricingVehicleClass,
      loadTypeSubtypes: input.loadTypeSubtypes,
      siteFacility: input.siteFacility,
      deadWeightKg,
      requiredTrailerBodyType,
    });
    const floored = await this.withHardFloorEstimate({
      marketEstimateIncGstCents: marketEstimateInc,
      gstPercent: gstRatePercent,
      vehicleClassCode: pricingVehicleClass,
      pricingModel: input.pricingModel,
      distanceKm: route.distanceKm,
      billableHours: route.billableHours,
      at: new Date(input.pickupAt),
      pickupState: pickupStopForFloor?.state ?? null,
      bodyCode: resolvedBodyCode,
      requiresReefer,
      requiresDg,
      requiresMezzanineFloor,
      backhaul: input.isBackhaul ?? false,
    });
    const estimate = floored.estimate;
    const estimateBreakdown = buildEstimateBreakdown({
      pricingModel: input.pricingModel,
      rates,
      distanceKm: route.distanceKm,
      billableHours: route.billableHours,
      hourlyMinFloorHours: config.hourlyMinFloorHours,
      globalHardFloorCents: globalFloor,
      gstPercent: gstRatePercent,
      bodyLoadingPct: floored.appliedModifiers.bodyLoadingPct,
      labourAddExGstCents: floored.appliedModifiers.labourAddExGstCents,
      rateFloorIncGstCents: floored.rateFloorIncGstCents,
      routeDurationMinutes: route.totalDurationMinutes,
      routeFatigueBreakMinutes: route.fatigueBreakMinutes,
    });
    const origin = await this.resolveJobOrigin(persistedStops, user.company.homeRegionId);

    const job = await this.prisma.job.update({
      where: { id: existing.id },
      data: {
        pricingModel:
          input.pricingModel === 'HOURLY' ? JobPricingModel.HOURLY : JobPricingModel.PER_KM,
        title: input.title ?? existing.title ?? `${input.pricingModel} job`,
        poReference:
          input.poReference !== undefined
            ? input.poReference?.trim() || null
            : existing.poReference,
        originRegionId: origin.originRegionId,
        originTerritoryId: origin.originTerritoryId,
        receiverName: input.receiverName,
        receiverEmail: input.receiverEmail,
        receiverPhone: input.receiverPhone,
        receiverAltEmail: input.receiverAltEmail ?? null,
        receiverAltPhone: input.receiverAltPhone ?? null,
        pickupAt: new Date(input.pickupAt),
        dropoffWindowStart: input.dropoffWindowStart?.trim() || null,
        dropoffWindowEnd: input.dropoffWindowEnd?.trim() || null,
        deadWeightKg,
        lengthCm: input.lengthCm,
        widthCm: input.widthCm,
        heightCm: input.heightCm,
        chargeableWeightKg: Math.round(chargeable * 10) / 10,
        loadTypes: input.loadTypes,
        loadTypeSubtypes: input.loadTypeSubtypes ?? [],
        requiresDg,
        ...(dgDocumentId !== undefined ? { dgDocumentId } : {}),
        requiresReefer,
        requiresOversize,
        minVehicleClass: minClass,
        recommendedVehicleClass: recommended,
        requiredTrailerBodyType: requiredTrailerBodyType as never,
        requiresMezzanineFloor,
        pricingVehicleClass,
        siteManeuverability: input.siteManeuverability,
        siteFacility: input.siteFacility,
        requiresSiteInduction: Boolean(
          input.requiresSiteInduction ||
            input.siteInductionUrl ||
            input.stops.some((s) => Boolean((s as { siteInductionUrl?: string | null }).siteInductionUrl)),
        ),
        siteInductionUrl: input.siteInductionUrl ?? null,
        siteInductionNotes: input.siteInductionNotes?.trim() || null,
        siteInductionMode: (input.siteInductionMode ?? 'REQUIRED_AFTER_AWARD') as never,
        siteInductionDeadlineHours: input.siteInductionDeadlineHours ?? 24,
        siteDisclaimerAcceptedAt: new Date(),
        hourlyPattern: input.hourlyPattern ?? null,
        routeDistanceKm: route.distanceKm,
        routeDurationMinutes: route.totalDurationMinutes,
        routeFatigueBreakMinutes: route.fatigueBreakMinutes,
        billableHours: route.billableHours,
        estimateExGstCents: estimate.amountExGstCents,
        estimateGstCents: estimate.amountGstCents,
        estimateIncGstCents: estimate.amountIncGstCents,
        estimateBreakdown: estimateBreakdown as object,
        rateFloorVersionId: floored.rateFloorVersionId,
        rateFloorExGstCents: floored.rateFloorExGstCents,
        rateFloorIncGstCents: floored.rateFloorIncGstCents,
        rateFloorBreakdown:
          floored.rateFloorBreakdown != null
            ? (floored.rateFloorBreakdown as object)
            : undefined,
        isBackhaul: input.isBackhaul ?? false,
        stops: {
          deleteMany: {},
          create: persistedStops.map((s, index) => ({
            sequence: index,
            stopType: s.stopType,
            label: s.label,
            addressLine: s.addressLine,
            suburb: s.suburb,
            state: s.state,
            postcode: s.postcode,
            lat: resolvedUpdatePoints[index]?.lat ?? s.lat,
            lng: resolvedUpdatePoints[index]?.lng ?? s.lng,
            receiverName: s.stopType === 'DROPOFF' ? (s.receiverName ?? null) : null,
            receiverEmail: s.stopType === 'DROPOFF' ? (s.receiverEmail ?? null) : null,
            pickupContactName:
              s.stopType === 'PICKUP'
                ? ((s as { pickupContactName?: string | null }).pickupContactName?.trim() || null)
                : null,
            pickupContactEmail:
              s.stopType === 'PICKUP'
                ? ((s as { pickupContactEmail?: string | null }).pickupContactEmail?.trim() || null)
                : null,
            pickupContactPhone:
              s.stopType === 'PICKUP'
                ? ((s as { pickupContactPhone?: string | null }).pickupContactPhone?.trim() || null)
                : null,
            weightKg: s.weightKg ?? null,
            siteInductionUrl: (s as { siteInductionUrl?: string | null }).siteInductionUrl ?? null,
            siteInductionNotes:
              (s as { siteInductionNotes?: string | null }).siteInductionNotes?.trim() || null,
          })),
        },
      },
      include: {
        stops: { orderBy: { sequence: 'asc' } },
        dgDocument: { select: { id: true, originalFilename: true } },
      },
    });

    await this.upsertSenderSiteInductionIfProvided(job.senderCompanyId, job.stops, input);

    await this.audit.recordPlatform({
      action: AuditAction.JOB_UPDATED,
      actorUserId: user.id,
      entityType: 'Job',
      entityId: job.id,
      metadata: {
        pricingModel: input.pricingModel,
        minClass,
        chargeable,
        editMode: 'FULL',
      },
    });

    if (this.rateFloor && floored.hardFloor && floored.rateFloorVersionId) {
      const fuelIndexId =
        typeof floored.hardFloor.breakdown?.fuelIndexId === 'string'
          ? floored.hardFloor.breakdown.fuelIndexId
          : null;
      await this.rateFloor.recordCheck({
        jobId: job.id,
        actorUserId: user.id,
        versionId: floored.rateFloorVersionId,
        fuelIndexId,
        inputs: {
          vehicleClassCode: pricingVehicleClass,
          pricingModel: input.pricingModel,
          distanceKm: route.distanceKm,
          billableHours: route.billableHours,
          source: 'JOB_UPDATE',
        },
        breakdown: floored.hardFloor.breakdown,
        floorExGstCents: floored.hardFloor.floorExGstCents,
        floorIncGstCents: floored.hardFloor.floorIncGstCents,
        offeredIncGstCents: estimate.amountIncGstCents,
        result: 'PASS',
      });
    }

    return { ...this.mapJob(job), editability: resolveJobEditMode(existing) };
  }

  async updateJobReceiver(
    principal: AuthenticatedPrincipal,
    jobId: string,
    input: JobReceiverUpdateInput,
  ) {
    this.ensureDatabase();
    const eligibility = await this.senderService.getBookingEligibility(principal);
    if (!eligibility.canDraft) {
      throw new ForbiddenException({
        message:
          'Sender cannot update jobs while the company is rejected or suspended. Open /sender/onboarding for status.',
        code: 'SENDER_NOT_DRAFT_READY',
        goNoGo: eligibility.goNoGo,
        href: '/sender/onboarding',
      });
    }

    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: { company: true },
    });
    if (!user?.company) throw new NotFoundException('Sender company not found');

    const existing = await this.loadJobForEdit(jobId, user.company.id);
    const editability = resolveJobEditMode(existing);
    if (editability.mode !== 'RECEIVER') {
      throw new BadRequestException({
        message: editability.reason,
        code: editability.mode === 'FULL' ? 'JOB_FULL_EDIT_AVAILABLE' : 'JOB_NOT_EDITABLE',
        editability,
      });
    }

    if (input.stops?.length) {
      const stopById = new Map(existing.stops.map((s) => [s.id, s]));
      const exitedStopIds = new Set(
        ((existing.trip as { stopProgress?: Array<{ jobStopId: string; exitedAt: Date | null }> } | null)
          ?.stopProgress ?? [])
          .filter((p) => Boolean(p.exitedAt))
          .map((p) => p.jobStopId),
      );
      for (const stop of input.stops) {
        const existingStop = stopById.get(stop.id);
        if (!existingStop) {
          throw new BadRequestException({
            message: `Stop ${stop.id} does not belong to this job`,
            code: 'JOB_STOP_NOT_FOUND',
          });
        }
        const editingPickup =
          stop.pickupContactName !== undefined ||
          stop.pickupContactEmail !== undefined ||
          stop.pickupContactPhone !== undefined;
        if (editingPickup && existingStop.stopType === 'PICKUP' && exitedStopIds.has(stop.id)) {
          throw new BadRequestException({
            message: 'Pickup contact cannot be changed after the driver has departed that pickup stop',
            code: 'PICKUP_STOP_ALREADY_COMPLETED',
          });
        }
      }
    }

    const stopTypeById = new Map(existing.stops.map((s) => [s.id, s.stopType]));
    const job = await this.prisma.$transaction(async (tx) => {
      if (input.stops?.length) {
        for (const stop of input.stops) {
          const stopType = stopTypeById.get(stop.id);
          const data: Record<string, unknown> = {};
          if (stopType === 'DROPOFF') {
            if (stop.receiverName !== undefined) data.receiverName = stop.receiverName;
            if (stop.receiverEmail !== undefined) data.receiverEmail = stop.receiverEmail;
          } else if (stopType === 'PICKUP') {
            if (stop.pickupContactName !== undefined) data.pickupContactName = stop.pickupContactName;
            if (stop.pickupContactEmail !== undefined) data.pickupContactEmail = stop.pickupContactEmail;
            if (stop.pickupContactPhone !== undefined) data.pickupContactPhone = stop.pickupContactPhone;
          }
          if (Object.keys(data).length > 0) {
            await tx.jobStop.update({
              where: { id: stop.id },
              data,
            });
          }
        }
      }
      return tx.job.update({
        where: { id: existing.id },
        data: {
          receiverName: input.receiverName,
          receiverEmail: input.receiverEmail,
          receiverPhone:
            input.receiverPhone === undefined ? undefined : input.receiverPhone,
          receiverAltEmail:
            input.receiverAltEmail === undefined ? undefined : input.receiverAltEmail,
          receiverAltPhone:
            input.receiverAltPhone === undefined ? undefined : input.receiverAltPhone,
        },
        include: {
          stops: { orderBy: { sequence: 'asc' } },
          dgDocument: { select: { id: true, originalFilename: true } },
        },
      });
    });

    await this.audit.recordPlatform({
      action: AuditAction.JOB_UPDATED,
      actorUserId: user.id,
      entityType: 'Job',
      entityId: job.id,
      metadata: { editMode: 'RECEIVER' },
    });

    return {
      ...this.mapJob(job),
      editability: resolveJobEditMode({
        ...existing,
        // receivers changed; mode unchanged
      }),
    };
  }

  async requestPublishJob(principal: AuthenticatedPrincipal, jobId: string) {
    this.ensureDatabase();
    const eligibility = await this.senderService.getBookingEligibility(principal);
    if (!eligibility.canDraft) {
      throw new ForbiddenException({
        message:
          'Sender cannot request publish while the company is rejected or suspended.',
        code: 'SENDER_NOT_DRAFT_READY',
        goNoGo: eligibility.goNoGo,
        href: '/sender/onboarding',
      });
    }
    if (eligibility.canPublishLive) {
      return {
        status: 'READY' as const,
        next: 'publish' as const,
        href: null as string | null,
        goNoGo: eligibility.goNoGo,
        job: await this.publishJob(principal, jobId),
      };
    }

    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new NotFoundException('Sender company not found');

    const job = await this.prisma.job.findFirst({
      where: { id: jobId, senderCompanyId: user.companyId },
    });
    if (!job) throw new NotFoundException('Job not found');
    if (job.status !== JobStatus.DRAFT) {
      throw new BadRequestException('Only DRAFT jobs can request publish');
    }

    const updated = await this.prisma.job.update({
      where: { id: job.id },
      data: { publishRequestedAt: job.publishRequestedAt ?? new Date() },
      include: { stops: { orderBy: { sequence: 'asc' } } },
    });

    const waitingOps =
      eligibility.companyStatus === CompanyStatus.PENDING_REVIEW ||
      eligibility.companyStatus === CompanyStatus.PENDING_VERIFICATION;

    return {
      status: 'BLOCKED' as const,
      next: waitingOps ? ('waiting_ops' as const) : ('onboarding' as const),
      href: `/sender/onboarding?returnTo=${encodeURIComponent(`/jobs/${job.id}`)}`,
      goNoGo: eligibility.goNoGo,
      blockers: eligibility.blockers,
      job: this.mapJob(updated),
    };
  }

  async publishJob(principal: AuthenticatedPrincipal, jobId: string) {
    this.ensureDatabase();
    const eligibility = await this.senderService.getBookingEligibility(principal);
    if (!eligibility.canPublishLive) {
      throw new ForbiddenException({
        message:
          'Sender cannot publish live until Ops approve verification and invoice details are complete. Open /sender/onboarding to finish.',
        code: 'SENDER_NOT_BOOKING_READY',
        goNoGo: eligibility.goNoGo,
        blockers: eligibility.blockers,
        href: `/sender/onboarding?returnTo=${encodeURIComponent(`/jobs/${jobId}`)}`,
      });
    }
    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new NotFoundException('Sender company not found');

    const job = await this.prisma.job.findFirst({
      where: { id: jobId, senderCompanyId: user.companyId },
      include: { stops: true, originRegion: true },
    });
    if (!job) throw new NotFoundException('Job not found');
    if (job.status !== JobStatus.DRAFT) {
      throw new BadRequestException('Only DRAFT jobs can be published');
    }
    if ((job as { originRegion?: { code?: string; enabled?: boolean } | null }).originRegion?.enabled === false) {
      const disabledCode =
        (job as { originRegion?: { code?: string } | null }).originRegion?.code ?? 'selected state';
      throw new BadRequestException({
        message: `Service region ${disabledCode} is not currently enabled on the platform`,
        code: 'REGION_NOT_ENABLED',
        state: disabledCode,
      });
    }
    if (!job.receiverEmail || !job.receiverName) {
      throw new BadRequestException('Receiver name + email required to publish');
    }
    if (!job.siteDisclaimerAcceptedAt) {
      throw new BadRequestException('Site disclaimer required');
    }
    if (!job.siteManeuverability || !job.siteFacility) {
      throw new BadRequestException('Site access assessment required');
    }
    if (
      (job.pricingModel === 'HOURLY' || job.pricingModel === 'PER_KM') &&
      job.routeDistanceKm != null
    ) {
      this.assertLinehaulPricingModel({
        pricingModel: job.pricingModel,
        stopCount: job.stops.length,
        distanceKm: job.routeDistanceKm,
      });
    }

    // W3.2 — re-check hard floor at publish (fuel/version may have moved since draft).
    const config = await this.getPricingConfig();
    const pickupState =
      job.stops.find((s) => s.stopType === 'PICKUP')?.state ??
      job.stops[0]?.state ??
      null;
    const vehicleClassCode =
      job.pricingVehicleClass ?? job.minVehicleClass ?? job.recommendedVehicleClass;
    const offeredIncGstCents = job.estimateIncGstCents ?? 0;
    const floorUpdate: {
      rateFloorVersionId?: string | null;
      rateFloorExGstCents?: number | null;
      rateFloorIncGstCents?: number | null;
      rateFloorBreakdown?: object;
      estimateExGstCents?: number;
      estimateGstCents?: number;
      estimateIncGstCents?: number;
      estimateBreakdown?: object;
    } = {};

    if (vehicleClassCode && (job.pricingModel === 'PER_KM' || job.pricingModel === 'HOURLY')) {
      const resolvedBodyCode = inferJobBodyCode({
        vehicleClassCode,
        loadTypeSubtypes: job.loadTypeSubtypes,
        siteFacility: job.siteFacility,
        deadWeightKg: job.deadWeightKg,
        requiredTrailerBodyType: job.requiredTrailerBodyType,
      });
      const floored = await this.withHardFloorEstimate({
        marketEstimateIncGstCents: offeredIncGstCents,
        gstPercent: config.gstPercent,
        vehicleClassCode,
        pricingModel: job.pricingModel,
        distanceKm: job.routeDistanceKm,
        billableHours: job.billableHours,
        at: job.pickupAt,
        pickupState,
        bodyCode: resolvedBodyCode,
        requiresReefer: job.requiresReefer,
        requiresDg: job.requiresDg,
        requiresMezzanineFloor: Boolean(job.requiresMezzanineFloor),
        backhaul: job.isBackhaul ?? false,
        skipMarketModifiers: true,
      });
      floorUpdate.rateFloorVersionId = floored.rateFloorVersionId;
      floorUpdate.rateFloorExGstCents = floored.rateFloorExGstCents;
      floorUpdate.rateFloorIncGstCents = floored.rateFloorIncGstCents;
      if (floored.rateFloorBreakdown != null) {
        floorUpdate.rateFloorBreakdown = floored.rateFloorBreakdown as object;
      }
      floorUpdate.estimateExGstCents = floored.estimate.amountExGstCents;
      floorUpdate.estimateGstCents = floored.estimate.amountGstCents;
      floorUpdate.estimateIncGstCents = floored.estimate.amountIncGstCents;
      if (isEstimateBreakdown(job.estimateBreakdown)) {
        const updatedBreakdown: EstimateBreakdown = {
          ...job.estimateBreakdown,
          rateFloorIncGstCents: floored.rateFloorIncGstCents,
          floorApplied:
            floored.rateFloorIncGstCents != null &&
            floored.rateFloorIncGstCents > job.estimateBreakdown.modifiedMarketIncGstCents,
          finalExGstCents: floored.estimate.amountExGstCents,
          finalGstCents: floored.estimate.amountGstCents,
          finalIncGstCents: floored.estimate.amountIncGstCents,
        };
        floorUpdate.estimateBreakdown = updatedBreakdown as object;
      } else {
        const legacy = this.toLegacyFallback(config);
        const classes = await this.getActiveVehicleClasses();
        const classRow = classes.find((c) => c.code === vehicleClassCode);
        const rates = resolveClassRates(vehicleClassCode, classRow, legacy);
        const globalFloor =
          job.pricingModel === 'HOURLY' ? legacy.hourlyMinBaseCents : legacy.perKmMinBaseCents;
        const freshBreakdown = buildEstimateBreakdown({
          pricingModel: job.pricingModel,
          rates,
          distanceKm: job.routeDistanceKm ?? 0,
          billableHours: job.billableHours,
          hourlyMinFloorHours: config.hourlyMinFloorHours,
          globalHardFloorCents: globalFloor,
          gstPercent: config.gstPercent,
          bodyLoadingPct: floored.appliedModifiers.bodyLoadingPct,
          labourAddExGstCents: floored.appliedModifiers.labourAddExGstCents,
          rateFloorIncGstCents: floored.rateFloorIncGstCents,
          routeDurationMinutes: job.routeDurationMinutes,
          routeFatigueBreakMinutes: job.routeFatigueBreakMinutes,
          isReconstructed: true,
        });
        const storedMismatch =
          freshBreakdown.finalIncGstCents !== floored.estimate.amountIncGstCents;
        floorUpdate.estimateBreakdown = {
          ...freshBreakdown,
          storedMismatch,
          finalExGstCents: floored.estimate.amountExGstCents,
          finalGstCents: floored.estimate.amountGstCents,
          finalIncGstCents: floored.estimate.amountIncGstCents,
        } as object;
      }

      if (this.rateFloor && floored.hardFloor && floored.rateFloorVersionId) {
        const fuelIndexId =
          typeof floored.hardFloor.breakdown?.fuelIndexId === 'string'
            ? floored.hardFloor.breakdown.fuelIndexId
            : null;
        const belowFloor = offeredIncGstCents < floored.hardFloor.floorIncGstCents;
        await this.rateFloor.recordCheck({
          jobId: job.id,
          actorUserId: user.id,
          versionId: floored.rateFloorVersionId,
          fuelIndexId,
          inputs: {
            vehicleClassCode,
            pricingModel: job.pricingModel,
            distanceKm: job.routeDistanceKm,
            billableHours: job.billableHours,
            source: 'JOB_PUBLISH',
            offeredIncGstCents,
          },
          breakdown: floored.hardFloor.breakdown,
          floorExGstCents: floored.hardFloor.floorExGstCents,
          floorIncGstCents: floored.hardFloor.floorIncGstCents,
          offeredIncGstCents,
          result: belowFloor ? 'REJECT' : 'PASS',
        });
        if (belowFloor) {
          const minAud = (floored.hardFloor.floorIncGstCents / 100).toFixed(2);
          throw new BadRequestException({
            message: `Cannot publish below hard floor (A$${minAud} inc GST)`,
            code: 'PRICE_BELOW_FLOOR',
            floorExGstCents: floored.hardFloor.floorExGstCents,
            floorIncGstCents: floored.hardFloor.floorIncGstCents,
            versionId: floored.rateFloorVersionId,
          });
        }
      }
    }

    await this.prisma.job.update({
      where: { id: job.id },
      data: {
        status: JobStatus.PUBLISHED,
        publishedAt: new Date(),
        publishRequestedAt: null,
        ...floorUpdate,
      },
    });

    // Immediately open for bids (PUBLISHED is the publish event; BIDDING is market-open).
    const bidding = await this.prisma.job.update({
      where: { id: job.id },
      data: { status: JobStatus.BIDDING },
      include: { stops: { orderBy: { sequence: 'asc' } } },
    });

    await this.audit.recordPlatform({
      action: AuditAction.JOB_PUBLISHED,
      actorUserId: user.id,
      entityType: 'Job',
      entityId: job.id,
      metadata: {
        transition: 'DRAFT→PUBLISHED→BIDDING',
        rateFloorVersionId: floorUpdate.rateFloorVersionId ?? null,
        rateFloorIncGstCents: floorUpdate.rateFloorIncGstCents ?? null,
      },
    });

    void this.notifyEligibleCarriersOfPublish(job.id).catch((error: unknown) => {
      this.logger.warn(
        `Job publish carrier notify failed for ${job.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });

    return this.mapJob(bidding);
  }

  /**
   * Phase 1 marketplace broadcast: email BID_ELIGIBLE carriers that would
   * see this job on the market board (same carrierMatchesJob rules).
   */
  private async notifyEligibleCarriersOfPublish(jobId: string) {
    if (!this.notifications && !this.inbox) return;

    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      include: { originRegion: true },
    });
    if (!job || (job.status !== JobStatus.BIDDING && job.status !== JobStatus.PUBLISHED)) {
      return;
    }

    const carriers = await this.prisma.company.findMany({
      where: {
        type: CompanyType.CARRIER,
        status: CompanyStatus.BID_ELIGIBLE,
        stripeConnectPayoutsEnabled: true,
        abn: { not: null },
      },
      include: {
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
        vehicles: {
          include: { units: true },
        },
        drivers: {
          select: {
            id: true,
            status: true,
            licenceClass: true,
            licenceExpiry: true,
            nhvrAcknowledgedAt: true,
          },
        },
        complianceDocuments: {
          where: {
            docType: ComplianceDocType.RWC,
            vehicleId: { not: null },
            status: {
              in: [
                ComplianceDocStatus.UPLOADED,
                ComplianceDocStatus.UNDER_REVIEW,
                ComplianceDocStatus.APPROVED,
              ],
            },
          },
          orderBy: { updatedAt: 'desc' },
          select: {
            docType: true,
            vehicleId: true,
            vehicleUnitId: true,
            status: true,
            expiresAt: true,
          },
        },
        users: {
          where: { role: PlatformRole.TRANSPORT_COMPANY, status: UserStatus.ACTIVE },
          select: { id: true, email: true },
        },
      },
    });

    const vehicleClasses = await this.getActiveVehicleClasses();
    const emails: string[] = [];
    const userIds: string[] = [];
    for (const company of carriers) {
      if (!evaluateCarrierBidGoNoGo(company).canBid) continue;
      if (!carrierMatchesJob(company, job, vehicleClasses)) continue;
      for (const u of company.users) {
        if (u.id) userIds.push(u.id);
        const email = u.email?.trim();
        if (email) emails.push(email);
        if (emails.length >= MAX_JOB_PUBLISH_CARRIER_EMAILS) break;
      }
      if (emails.length >= MAX_JOB_PUBLISH_CARRIER_EMAILS) break;
    }

    const jobLabel = job.title || job.id.slice(0, 8);
    if (this.inbox && userIds.length > 0) {
      const inboxCount = await this.inbox.notifyUsers({
        userIds,
        type: NotificationType.JOB_PUBLISHED,
        title: `New job on the market: ${jobLabel}`,
        body: 'A matching load is open for bids. Open the market board to review.',
        href: '/market',
        entityType: 'Job',
        entityId: job.id,
      });
      this.logger.log(`Job ${job.id} publish in-app notified ${inboxCount} carrier user(s)`);
    }

    if (!this.notifications || emails.length === 0) return;

    const result = await this.notifications.notifyJobPublishedToCarriers({
      carrierEmails: emails,
      jobId: job.id,
      jobTitle: job.title ?? '',
      minVehicleClass: job.minVehicleClass,
      originRegionCode: job.originRegion?.code ?? null,
      pickupAt: job.pickupAt,
      estimateIncGstCents: job.estimateIncGstCents,
      requiresDg: job.requiresDg,
    });
    this.logger.log(
      `Job ${job.id} publish emailed ${result.notified} eligible carrier mailbox(es)`,
    );
  }

  async acceptProposal(principal: AuthenticatedPrincipal, jobId: string, proposalId: string) {
    return this.payments.acceptProposal(principal, jobId, proposalId);
  }

  async previewProposalCharge(
    principal: AuthenticatedPrincipal,
    jobId: string,
    proposalId: string,
  ) {
    return this.payments.previewProposalCharge(principal, jobId, proposalId);
  }

  async cancelJob(principal: AuthenticatedPrincipal, jobId: string) {
    this.ensureDatabase();
    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new NotFoundException('Sender company not found');

    const job = await this.prisma.job.findFirst({
      where: { id: jobId, senderCompanyId: user.companyId },
      include: {
        assignment: true,
        proposals: {
          where: { status: ProposalStatus.SUBMITTED },
          include: {
            carrierCompany: {
              include: {
                users: {
                  where: { role: PlatformRole.TRANSPORT_COMPANY },
                  select: { id: true, email: true },
                },
              },
            },
          },
        },
      },
    });
    if (!job) throw new NotFoundException('Job not found');

    if (job.status === JobStatus.CANCELLED) {
      throw new BadRequestException('Job is already cancelled');
    }
    if (job.status === JobStatus.COMPLETED) {
      throw new BadRequestException('Cannot cancel a completed job');
    }
    if (job.status === JobStatus.IN_TRANSIT) {
      throw new BadRequestException(
        'Cannot cancel a job that is already in transit. Please contact support.',
      );
    }
    if (job.assignment && job.assignment.status === AssignmentStatus.LOCKED) {
      throw new BadRequestException(
        'Cannot cancel job after assignment is confirmed and locked. Please contact support.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const cancelled = await tx.job.updateMany({
        where: {
          id: job.id,
          status: { notIn: [JobStatus.CANCELLED, JobStatus.COMPLETED, JobStatus.IN_TRANSIT] },
        },
        data: { status: JobStatus.CANCELLED },
      });
      if (cancelled.count !== 1) {
        throw new ConflictException('Job status changed concurrently and could not be cancelled');
      }

      if (job.assignment) {
        await tx.assignment.updateMany({
          where: { id: job.assignment.id, status: { not: AssignmentStatus.LOCKED } },
          data: { status: AssignmentStatus.CANCELLED },
        });
      }

      if (job.proposals.length > 0) {
        await tx.proposal.updateMany({
          where: {
            jobId: job.id,
            status: ProposalStatus.SUBMITTED,
          },
          data: { status: ProposalStatus.EXPIRED },
        });
      }
    });

    await this.audit.recordPlatform({
      action: AuditAction.JOB_CANCELLED,
      actorUserId: user.id,
      entityType: 'Job',
      entityId: job.id,
      metadata: {
        previousStatus: job.status,
        expiredProposalsCount: job.proposals.length,
      },
    });

    try {
      if (this.inbox && job.proposals.length > 0) {
        const title = job.title ?? 'Job';
        const carrierUserIds = job.proposals.flatMap((p) => p.carrierCompany.users.map((u) => u.id));
        if (carrierUserIds.length > 0) {
          void this.inbox.notifyUsers({
            userIds: carrierUserIds,
            type: NotificationType.JOB_PUBLISHED,
            title: `Job cancelled: ${title}`,
            body: 'The sender has cancelled this job. Your submitted bid has been closed and your vehicle/driver released.',
            href: '/carrier/market',
            entityType: 'Job',
            entityId: job.id,
          });
        }
      }
    } catch (err) {
      this.logger.warn(`Failed to notify carriers of cancelled job ${job.id}: ${err}`);
    }

    return { id: job.id, status: JobStatus.CANCELLED };
  }

  /** Used by matching board eligibility */
  async assertJobOpenForBidding(jobId: string) {
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      include: {
        stops: true,
        originRegion: true,
        senderCompany: { include: { homeRegion: true } },
      },
    });
    if (!job) throw new NotFoundException('Job not found');
    if (job.status !== JobStatus.BIDDING && job.status !== JobStatus.PUBLISHED) {
      throw new BadRequestException('Job is not open for bidding');
    }
    return job;
  }
}
