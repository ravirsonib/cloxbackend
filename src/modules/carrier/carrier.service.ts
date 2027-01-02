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
import { ConfigService } from '@nestjs/config';
import {
  AssignmentStatus,
  CombinationConfig,
  CompanyStatus,
  CompanyType,
  ComplianceCaseStatus,
  ComplianceCaseType,
  ComplianceDocStatus,
  ComplianceDocType,
  DriverOperatingScope,
  DriverStatus,
  JobStatus,
  NotificationType,
  PlatformRole,
  ProposalStatus,
  TripExceptionStatus,
  TripStatus,
  UserStatus,
  VehicleStatus,
  VehicleUnitRole,
} from '@prisma/client';
import type { AppEnv } from '../../config/env.validation';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { AttributionService } from '../../common/services/attribution.service';
import {
  AuditAction,
  type CarrierCapabilitiesInput,
  type CarrierDriverInviteInput,
  type CarrierDriverInductionUpsertInput,
  type CarrierDriverResendInput,
  type CarrierDriverScopeUpdateInput,
  type CarrierProfileInput,
  type CarrierRegisterInput,
  type CarrierSubmitVerificationInput,
  type AssignmentReassignInput,
  type CarrierVehicleInput,
  type FleetDisableReasonInput,
} from '../../shared/types';
import { isValidAbnChecksum } from '../../shared/abn.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DriverService } from '../driver/driver.service';
import { assertAssignmentCompliance } from '../jobs/assignment-gates';
import {
  computeInductionDeadlineAt,
  isDriverInductionValidForPickup,
  normalizeInductionUrl,
} from '../trips/induction-status.util';
import {
  isVehicleClassAdequate,
  loadVehicleClassMaps,
} from '../jobs/job-pricing.util';
import {
  assertCrewNotBusyElsewhere,
  assertDriverAvailabilityForWindow,
  calculateJobExecutionWindow,
} from '../matching/driver-schedule.util';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { NotificationsService } from '../notifications/notifications.service';
import { companyHasMockCarrierConnect } from '../payments/stripe-mock-ids.util';
import { StripeService } from '../payments/stripe.service';
import {
  activeVehiclesHaveRwc as checkActiveVehiclesHaveRwc,
  evaluateCarrierBidGoNoGo,
  hasActiveCarrierDriver,
  type CarrierReadinessCompany,
  type CarrierReadinessDoc,
  type CarrierReadinessVehicle,
} from './carrier-readiness.util';
import {
  aggregateUnitPills,
  assertUnitsComplete,
  defaultCombinationConfigForClass,
  pickBestRwcDocForUnit,
  requiredUnitsForVehicle,
  VEHICLE_UNIT_ROLE_LABELS,
  type CombinationConfigCode,
  type UnitRwcPill,
  type VehicleUnitRoleCode,
} from './vehicle-units.util';

/** Prisma Decimal (or number/null) → plain number for JSON responses. */
function toNumberOrNull(n: { toNumber?: () => number } | number | null | undefined): number | null {
  if (n == null) return null;
  if (typeof n === 'number') return n;
  if (typeof n.toNumber === 'function') return n.toNumber();
  return Number(n);
}

function toCombinationConfig(
  vehicleClass: string,
  explicit?: CombinationConfigCode | null,
): CombinationConfig {
  if (explicit) return explicit as CombinationConfig;
  return defaultCombinationConfigForClass(vehicleClass) as CombinationConfig;
}

@Injectable()
export class CarrierService {
  private readonly logger = new Logger(CarrierService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly stripe: StripeService,
    private readonly config: ConfigService<AppEnv, true>,
    private readonly drivers: DriverService,
    private readonly notifications: NotificationsService,
    private readonly attribution: AttributionService,
    @Optional() private readonly inbox?: InAppNotificationsService,
  ) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  private async requireCarrier(principal: AuthenticatedPrincipal) {
    if (principal.kind !== 'user' || principal.role !== 'TRANSPORT_COMPANY') {
      throw new ForbiddenException('Carrier principal required');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: {
        company: {
          include: {
            homeRegion: true,
            vehicles: {
              orderBy: { createdAt: 'asc' },
              include: { units: { orderBy: { role: 'asc' } } },
            },
            drivers: {
              include: { user: { select: { id: true, email: true, name: true, phone: true } } },
              orderBy: { createdAt: 'asc' },
            },
            complianceCases: { orderBy: { createdAt: 'desc' }, take: 3 },
            complianceDocuments: {
              where: {
                status: {
                  in: [
                    ComplianceDocStatus.UPLOADED,
                    ComplianceDocStatus.UNDER_REVIEW,
                    ComplianceDocStatus.APPROVED,
                  ],
                },
              },
              orderBy: { updatedAt: 'desc' },
              take: 200,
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

  /** At least one ACTIVE driver (invite/pending alone does not unlock bidding). */
  private driversReady(company: { drivers: Array<{ status: string }> }) {
    return hasActiveCarrierDriver(company);
  }

  /**
   * Truck side only: at least one ACTIVE vehicle with complete multi-unit RWC.
   * Drivers are {@link driversReady} — do not fold them in (checklist would blame trucks).
   */
  private fleetReady(company: {
    vehicles: CarrierReadinessVehicle[];
    complianceDocuments?: CarrierReadinessDoc[];
  }) {
    return this.activeVehiclesHaveRwc(company);
  }

  /**
   * True when at least one ACTIVE vehicle has registration + eligible
   * non-expired RWC/COI for every required combination unit.
   */
  private activeVehiclesHaveRwc(company: {
    vehicles: CarrierReadinessVehicle[];
    complianceDocuments?: CarrierReadinessDoc[];
  }) {
    return checkActiveVehiclesHaveRwc(company);
  }

  private goNoGo(company: CarrierReadinessCompany) {
    return evaluateCarrierBidGoNoGo(company);
  }

  private wizardStep(company: {
    status: CompanyStatus;
    abn: string | null;
    stripeConnectAccountId: string | null;
    stripeConnectPayoutsEnabled: boolean;
    serviceRegionCodes: string[];
    vehicles: Array<{ id?: string; status: string }>;
    drivers: Array<{ status: string }>;
    complianceDocuments: Array<{
      docType: ComplianceDocType;
      vehicleId?: string | null;
    }>;
  }): string {
    if (company.status === CompanyStatus.REJECTED) return 'rejected';
    if (company.status === CompanyStatus.SUSPENDED) return 'suspended';
    // BID_ELIGIBLE without live Connect → reopen Payouts only (fleet/KYB stay done).
    if (company.status === CompanyStatus.BID_ELIGIBLE) {
      return company.stripeConnectPayoutsEnabled ? 'complete' : 'connect';
    }
    if (
      company.status === CompanyStatus.PENDING_REVIEW ||
      company.status === CompanyStatus.PENDING_VERIFICATION
    ) {
      return 'waiting_ops';
    }
    // Re-open at Submit so carrier can replace only requested docs and resubmit
    // without redoing Connect / fleet / capabilities.
    if (company.status === CompanyStatus.INFO_REQUESTED) {
      return 'submit';
    }
    if (!company.abn) return 'profile';
    const docs = new Set(company.complianceDocuments.map((d) => d.docType));
    // Company KYB: insurance only. RWC is per-vehicle on the fleet step.
    if (
      !docs.has(ComplianceDocType.PUBLIC_LIABILITY) ||
      !docs.has(ComplianceDocType.CARGO_INSURANCE)
    ) {
      return 'documents';
    }
    if (!company.stripeConnectPayoutsEnabled) return 'connect';
    // Align with fleet submission — vehicles with RWC + drivers (ACTIVE, INVITED, or PENDING_REVIEW).
    if (
      company.vehicles.filter(
        (v) => v.status === VehicleStatus.ACTIVE || v.status === VehicleStatus.PENDING_REVIEW,
      ).length < 1
    ) {
      return 'vehicles';
    }
    if (!this.activeVehiclesHaveRwc(company)) {
      return 'vehicles';
    }
    if (
      company.drivers.filter(
        (d) =>
          d.status === DriverStatus.ACTIVE ||
          d.status === DriverStatus.INVITED ||
          d.status === DriverStatus.PENDING_REVIEW,
      ).length < 1
    ) {
      return 'drivers';
    }
    if (company.serviceRegionCodes.length < 1) return 'capabilities';
    return 'submit';
  }

  /** Live Stripe: clear mock Connect account so BID_ELIGIBLE carriers reopen Payouts. */
  private async clearMockCarrierConnectIfLive(company: {
    id: string;
    stripeConnectAccountId: string | null;
    stripeConnectPayoutsEnabled: boolean;
  }) {
    if (this.stripe.isMockMode()) return null;
    if (!companyHasMockCarrierConnect(company)) return null;
    return this.prisma.company.update({
      where: { id: company.id },
      data: {
        stripeConnectAccountId: null,
        stripeConnectPayoutsEnabled: false,
      },
    });
  }

  private async maybeNotifyPayoutSetupRequired(userId: string, companyId: string) {
    if (!this.inbox) return;
    const existing = await this.prisma.notification.findFirst({
      where: { userId, type: NotificationType.PAYOUT_SETUP_REQUIRED },
      select: { id: true },
    });
    if (existing) return;
    void this.inbox.notifyUsers({
      userIds: [userId],
      type: NotificationType.PAYOUT_SETUP_REQUIRED,
      title: 'Set up payouts to keep bidding',
      body: 'Complete live Stripe Connect on Carrier onboarding. Mock/practice payouts no longer work.',
      href: '/carrier/onboarding',
      entityType: 'Company',
      entityId: companyId,
    });
  }

  private async resolveDefaultRegion(): Promise<{
    id: string;
    code: string;
    enabled?: boolean;
  } | null> {
    if (typeof (this.prisma.region as { findFirst?: unknown })?.findFirst === 'function') {
      const firstEnabled = await this.prisma.region.findFirst({
        where: { enabled: true },
        orderBy: { code: 'asc' },
      });
      if (firstEnabled) return firstEnabled;
    }
    if (typeof this.prisma.region?.findUnique === 'function') {
      const fallback = await this.prisma.region.findUnique({ where: { code: 'VIC' } });
      if (fallback && (fallback as { enabled?: boolean }).enabled !== false) {
        return fallback;
      }
    }
    return null;
  }

  async register(input: CarrierRegisterInput, meta?: { ipHash?: string }) {
    this.ensureDatabase();
    const existing = await this.prisma.user.findUnique({ where: { email: input.email } });
    const existingAdmin = await this.prisma.adminUser?.findUnique({
      where: { email: input.email },
    });
    if (existing || existingAdmin) {
      throw new ConflictException('Email already registered');
    }
    const resolved = await this.attribution.resolveInviteForRegister(
      input.inviteToken,
      CompanyType.CARRIER,
    );
    const defaultRegion = await this.resolveDefaultRegion();
    const homeRegionId = resolved.homeRegionId ?? defaultRegion?.id ?? null;
    const homeRegion =
      resolved.homeRegionId && resolved.homeRegionId !== defaultRegion?.id
        ? await this.prisma.region.findUnique({ where: { id: resolved.homeRegionId } })
        : defaultRegion;
    const initialServiceRegions = Array.from(
      new Set([homeRegion?.code].filter((c): c is string => Boolean(c))),
    );
    const acceptedAt = new Date();
    const tosVersion = process.env.TOS_ACTIVE_VERSION?.trim() || 'v1.0-prelaunch';
    const createCompanyAndUser = async (
      tx: Pick<PrismaService, 'company' | 'user'>,
    ) => {
      const createdCompany = await tx.company.create({
        data: {
          type: CompanyType.CARRIER,
          status: CompanyStatus.DRAFT,
          legalName: input.name,
          email: input.email,
          phone: input.phone,
          alternateEmail: input.alternateEmail ?? null,
          alternatePhone: input.alternatePhone ?? null,
          homeRegionId: homeRegionId ?? undefined,
          serviceRegionCodes: initialServiceRegions,
          referredByAdminUserId: resolved.referredByAdminUserId,
          referredAt: resolved.referredByAdminUserId ? new Date() : null,
          tosAcceptedVersion: tosVersion,
          tosAcceptedAt: acceptedAt,
        },
      });
      const createdUser = await tx.user.create({
        data: {
          email: input.email,
          name: input.name,
          phone: input.phone,
          role: PlatformRole.TRANSPORT_COMPANY,
          status: UserStatus.ACTIVE,
          companyId: createdCompany.id,
          tosAcceptedVersion: tosVersion,
          tosAcceptedAt: acceptedAt,
          privacyAcceptedAt: acceptedAt,
          tosAcceptedIpHash: meta?.ipHash ?? null,
        },
      });
      return { company: createdCompany, user: createdUser };
    };

    const { company, user } =
      typeof this.prisma.$transaction === 'function'
        ? await this.prisma.$transaction((tx) => createCompanyAndUser(tx as unknown as Pick<PrismaService, 'company' | 'user'>))
        : await createCompanyAndUser(this.prisma);
    if (resolved.inviteId) {
      await this.attribution.markInviteAccepted(resolved.inviteId, company.id);
      await this.audit.recordPlatform({
        action: AuditAction.COMPANY_INVITE_ACCEPTED,
        actorUserId: user.id,
        entityType: 'CompanyInvite',
        entityId: resolved.inviteId,
        metadata: {
          companyId: company.id,
          referredByAdminUserId: resolved.referredByAdminUserId,
        },
      });
    }
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_REGISTERED,
      actorUserId: user.id,
      entityType: 'Company',
      entityId: company.id,
      metadata: {
        email: user.email,
        referredByAdminUserId: resolved.referredByAdminUserId,
      },
    });

    void this.notifications
      .sendRegistrationConfirmation({
        to: user.email,
        name: user.name ?? company.legalName,
        accountType: 'TRANSPORT_COMPANY',
      })
      .catch((error: unknown) => {
        this.logger.error(
          `Failed to send carrier registration email for ${user.email}`,
          error instanceof Error ? error.stack : String(error),
        );
      });

    return {
      ok: true,
      message: 'Carrier registered. Request an OTP to sign in and continue onboarding.',
      userId: user.id,
      companyId: company.id,
      email: user.email,
    };
  }

  async getOnboarding(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    let company = user.company!;
    const cleared = await this.clearMockCarrierConnectIfLive(company);
    if (cleared) {
      company = {
        ...company,
        stripeConnectAccountId: cleared.stripeConnectAccountId,
        stripeConnectPayoutsEnabled: cleared.stripeConnectPayoutsEnabled,
      };
    }
    const latestCase = company.complianceCases[0] ?? null;
    const goNoGo = this.goNoGo(company);
    const step = this.wizardStep(company);
    if (
      company.status === CompanyStatus.BID_ELIGIBLE &&
      !company.stripeConnectPayoutsEnabled
    ) {
      void this.maybeNotifyPayoutSetupRequired(user.id, company.id);
    }
    return {
      step,
      payoutRepairRequired:
        step === 'connect' && company.status === CompanyStatus.BID_ELIGIBLE,
      user: { id: user.id, email: user.email, name: user.name, phone: user.phone },
      company: {
        id: company.id,
        status: company.status,
        legalName: company.legalName,
        tradingName: company.tradingName,
        abn: company.abn,
        acn: company.acn,
        phone: company.phone,
        homeRegionCode: company.homeRegion?.code ?? null,
        stripeConnectAccountId: company.stripeConnectAccountId,
        stripeConnectPayoutsEnabled: company.stripeConnectPayoutsEnabled,
        capabilities: company.capabilities,
        serviceRegionCodes: company.serviceRegionCodes,
        reliabilityScore: company.reliabilityScore,
      },
      vehicles: company.vehicles.map((v) => {
        const unitCompliance = this.buildUnitComplianceSnapshot(
          v,
          company.complianceDocuments.filter(
            (d) => d.docType === ComplianceDocType.RWC && d.vehicleId === v.id,
          ),
        );
        // Latest powered / any unit RWC for backward-compatible hasRwc.
        const rwcDoc =
          unitCompliance.units.find((u) => u.role === 'POWERED')?.rwc.documentId
            ? company.complianceDocuments.find(
                (d) =>
                  d.id ===
                  unitCompliance.units.find((u) => u.role === 'POWERED')?.rwc.documentId,
              )
            : company.complianceDocuments.find(
                (d) => d.docType === ComplianceDocType.RWC && d.vehicleId === v.id,
              );
        const dgDoc = company.complianceDocuments.find(
          (d) => d.docType === ComplianceDocType.DG_LICENCE && d.vehicleId === v.id,
        );
        return {
          id: v.id,
          status: v.status,
          label: v.label,
          registration: v.registration,
          vehicleClass: v.vehicleClass,
          combinationConfig: unitCompliance.combinationConfig,
          trailerBodyType: v.trailerBodyType ?? null,
          hasMezzanineFloor: Boolean(v.hasMezzanineFloor),
          tareKg: v.tareKg,
          gvmKg: v.gvmKg,
          gcmKg: v.gcmKg,
          hasRwc: unitCompliance.aggregate.state !== 'MISSING',
          rwcDocumentId: rwcDoc?.id ?? null,
          hasDg: Boolean(dgDoc),
          dgDocumentId: dgDoc?.id ?? null,
          compliance: unitCompliance,
        };
      }),
      drivers: company.drivers.map((d) => ({
        id: d.id,
        status: d.status,
        licenceNo: d.licenceNo,
        email: d.user.email,
        name: d.user.name,
        phone: d.user.phone,
      })),
      latestCase: latestCase
        ? {
            id: latestCase.id,
            status: latestCase.status,
            caseType: latestCase.caseType,
            decisionNote: latestCase.decisionNote,
          }
        : null,
      goNoGo,
      stripeMock: this.stripe.isMockMode(),
      uploadedDocs: company.complianceDocuments.map((d) => ({
        id: d.id,
        docType: d.docType,
        status: d.status,
        vehicleId: d.vehicleId ?? null,
        vehicleUnitId: d.vehicleUnitId ?? null,
      })),
    };
  }

  /** Sync VehicleUnit rows to match class / combinationConfig / provided registrations. */
  private async syncVehicleUnits(
    vehicleId: string,
    vehicleClass: string,
    combinationConfig: CombinationConfig,
    registration: string,
    unitsInput?: CarrierVehicleInput['units'],
  ) {
    const required = requiredUnitsForVehicle(
      vehicleClass,
      combinationConfig as CombinationConfigCode,
    );
    const byRole = new Map(
      (unitsInput ?? []).map((u) => [u.role as VehicleUnitRoleCode, u] as const),
    );
    const existing = await this.prisma.vehicleUnit.findMany({ where: { vehicleId } });
    const existingByRole = new Map(existing.map((u) => [u.role as VehicleUnitRoleCode, u]));

    for (const role of required) {
      const fromInput = byRole.get(role);
      const registrationForRole =
        role === 'POWERED'
          ? registration
          : (fromInput?.registration ?? existingByRole.get(role)?.registration ?? null);
      const label =
        fromInput?.label ??
        existingByRole.get(role)?.label ??
        VEHICLE_UNIT_ROLE_LABELS[role];
      const current = existingByRole.get(role);
      if (current) {
        await this.prisma.vehicleUnit.update({
          where: { id: current.id },
          data: {
            registration: registrationForRole?.toUpperCase() ?? null,
            label,
          },
        });
      } else {
        await this.prisma.vehicleUnit.create({
          data: {
            vehicleId,
            role: role as VehicleUnitRole,
            registration: registrationForRole?.toUpperCase() ?? null,
            label,
          },
        });
      }
    }

    const requiredSet = new Set(required);
    for (const row of existing) {
      if (!requiredSet.has(row.role as VehicleUnitRoleCode)) {
        await this.prisma.vehicleUnit.delete({ where: { id: row.id } });
      }
    }
  }

  private buildUnitComplianceSnapshot(
    vehicle: {
      id: string;
      vehicleClass?: string | null;
      combinationConfig?: CombinationConfig | CombinationConfigCode | null;
      registration?: string | null;
      units?: Array<{
        id: string;
        role: VehicleUnitRole | VehicleUnitRoleCode;
        registration?: string | null;
        label?: string | null;
      }>;
    },
    rwcDocs: Array<{
      id: string;
      vehicleId?: string | null;
      vehicleUnitId?: string | null;
      status: ComplianceDocStatus;
      expiresAt: Date | null;
    }>,
  ) {
    const combinationConfig = (vehicle.combinationConfig ??
      defaultCombinationConfigForClass(vehicle.vehicleClass)) as CombinationConfigCode;
    const required = requiredUnitsForVehicle(vehicle.vehicleClass, combinationConfig);
    const unitRows =
      vehicle.units && vehicle.units.length > 0
        ? vehicle.units
        : required.map((role) => ({
            id: '',
            role,
            registration: role === 'POWERED' ? vehicle.registration : null,
            label: VEHICLE_UNIT_ROLE_LABELS[role],
          }));
    const byRole = new Map(unitRows.map((u) => [u.role as VehicleUnitRoleCode, u]));
    const now = new Date();
    const units = required.map((role) => {
      const row = byRole.get(role);
      const doc = pickBestRwcDocForUnit(rwcDocs, row?.id, role, now);
      const summarized = this.summarizeRwcDoc(doc);
      return {
        id: row?.id || null,
        role,
        label: row?.label ?? VEHICLE_UNIT_ROLE_LABELS[role],
        registration: row?.registration?.trim()
          ? row.registration
          : role === 'POWERED'
            ? vehicle.registration ?? null
            : null,
        rwc: summarized,
      };
    });
    const pills = units.map((u) => u.rwc.state as UnitRwcPill);
    const aggregateState = aggregateUnitPills(pills);
    const okCount = units.filter((u) => u.rwc.state === 'OK' || u.rwc.state === 'EXPIRING' || u.rwc.state === 'PENDING').length;
    return {
      combinationConfig,
      requiredRoles: required,
      units,
      aggregate: {
        state: aggregateState,
        label: `${okCount}/${units.length} ${aggregateState === 'OK' ? 'OK' : aggregateState}`,
      },
      rwc: this.summarizeRwcDoc(
        units.find((u) => u.role === 'POWERED')?.rwc.documentId
          ? rwcDocs.find(
              (d) => d.id === units.find((u) => u.role === 'POWERED')?.rwc.documentId,
            ) ?? null
          : rwcDocs[0] ?? null,
      ),
    };
  }

  async updateProfile(principal: AuthenticatedPrincipal, input: CarrierProfileInput) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    if (
      company.status !== CompanyStatus.DRAFT &&
      company.status !== CompanyStatus.INFO_REQUESTED
    ) {
      throw new BadRequestException('Profile can only be edited in draft or info-requested');
    }
    const region = await this.prisma.region.findUnique({ where: { code: input.homeRegionCode } });
    if (!region) {
      throw new NotFoundException(`Unknown region ${input.homeRegionCode}`);
    }
    if ((region as { enabled?: boolean }).enabled === false) {
      throw new BadRequestException({
        message: `Service region ${input.homeRegionCode} is not currently enabled on the platform`,
        code: 'REGION_NOT_ENABLED',
        state: input.homeRegionCode,
      });
    }
    if (!isValidAbnChecksum(input.abn)) {
      throw new BadRequestException({
        message: 'Invalid ABN checksum — please check your 11-digit Australian Business Number',
        code: 'ABN_INVALID_CHECKSUM',
      });
    }
    await this.prisma.company.update({
      where: { id: company.id },
      data: {
        legalName: input.legalName,
        tradingName: input.tradingName,
        abn: input.abn,
        acn: input.acn,
        phone: input.phone,
        homeRegionId: region.id,
      },
    });
    await this.prisma.user.update({
      where: { id: user.id },
      data: { name: input.legalName, phone: input.phone ?? user.phone },
    });
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_PROFILE_UPDATED,
      actorUserId: user.id,
      entityType: 'Company',
      entityId: company.id,
    });
    return this.getOnboarding(principal);
  }

  async createConnectOnboarding(
    principal: AuthenticatedPrincipal,
    urls?: { refreshUrl?: string; returnUrl?: string },
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    if (!company.abn) {
      throw new BadRequestException('Complete legal profile (ABN) before Connect');
    }
    let accountId = company.stripeConnectAccountId;
    if (
      accountId &&
      companyHasMockCarrierConnect({ stripeConnectAccountId: accountId }) &&
      !this.stripe.isMockMode()
    ) {
      accountId = null;
    }
    if (!accountId) {
      let account: { id: string };
      try {
        account = await this.stripe.createConnectAccount({
          email: user.email,
          businessName: company.legalName,
          metadata: { companyId: company.id },
        });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          /Stripe Connect is not enabled/i.test(message) ||
          /Stripe Connect account setup failed/i.test(message)
        ) {
          throw new BadRequestException(message);
        }
        throw error;
      }
      accountId = account.id;
      await this.prisma.company.update({
        where: { id: company.id },
        data: {
          stripeConnectAccountId: accountId,
          stripeConnectPayoutsEnabled: false,
        },
      });
    }
    const adminOrigin = this.config
      .get('ADMIN_APP_URL', { infer: true })
      .replace(/\/$/, '');
    // Both return and refresh must carry connect=return. Stripe often sends users
    // to refresh_url (expired/reused Account Link); without the query, the
    // Payouts Continue button used to stay locked after a successful Stripe flow.
    const returnUrl =
      urls?.returnUrl ?? `${adminOrigin}/carrier/onboarding?connect=return`;
    const refreshUrl =
      urls?.refreshUrl ?? `${adminOrigin}/carrier/onboarding?connect=return`;
    const link = await this.stripe.createAccountLink({
      accountId,
      refreshUrl,
      returnUrl,
    });
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_CONNECT_SETUP,
      actorUserId: user.id,
      entityType: 'Company',
      entityId: company.id,
      metadata: { accountId, mock: link.mock },
    });
    return {
      accountId,
      url: link.url,
      mock: link.mock,
    };
  }

  /** Mock: mark Connect payouts ready. Live: refresh from Stripe account. */
  async confirmConnect(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    if (!company.stripeConnectAccountId) {
      throw new BadRequestException('Create Connect onboarding first');
    }
    const account = await this.stripe.retrieveConnectAccount(company.stripeConnectAccountId);
    if (!account.payoutsEnabled) {
      throw new BadRequestException(
        'Stripe payouts are not ready yet. Finish every Stripe step (bank + identity), then click Continue again. If Stripe still shows outstanding requirements, open payout setup again.',
      );
    }
    await this.prisma.company.update({
      where: { id: company.id },
      data: { stripeConnectPayoutsEnabled: true },
    });
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_CONNECT_READY,
      actorUserId: user.id,
      entityType: 'Company',
      entityId: company.id,
      metadata: { accountId: company.stripeConnectAccountId, mock: account.mock },
    });
    return this.getOnboarding(principal);
  }

  /**
   * Read-only Connect payout status + masked default bank summary for the carrier.
   * Also syncs `stripeConnectPayoutsEnabled` if Stripe's live status changed.
   */
  async getConnectStatus(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    const accountId = company.stripeConnectAccountId;

    if (!accountId) {
      return {
        connected: false,
        accountId: null,
        payoutsEnabled: false,
        requirementsDue: false,
        bankAccount: null,
        mock: this.stripe.isMockMode(),
      };
    }

    if (
      companyHasMockCarrierConnect({ stripeConnectAccountId: accountId }) &&
      !this.stripe.isMockMode()
    ) {
      return {
        connected: false,
        accountId,
        payoutsEnabled: false,
        requirementsDue: true,
        bankAccount: null,
        mock: false,
      };
    }

    const summary = await this.stripe.getConnectPayoutSummary(accountId);
    if (company.stripeConnectPayoutsEnabled !== summary.payoutsEnabled) {
      await this.prisma.company.update({
        where: { id: company.id },
        data: { stripeConnectPayoutsEnabled: summary.payoutsEnabled },
      });
    }

    return {
      connected: true,
      accountId,
      payoutsEnabled: summary.payoutsEnabled,
      requirementsDue: summary.requirementsDue,
      bankAccount: summary.bankAccount,
      mock: summary.mock,
    };
  }

  /**
   * Single-use Stripe management URL so a carrier can update their payout bank
   * account (BSB / account number) or resolve requirements without creating a
   * new Connected Account.
   */
  async createConnectManageLink(
    principal: AuthenticatedPrincipal,
    options?: { returnPath?: string },
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;

    const ALLOWED_RETURN_PATHS = new Set([
      '/account',
      '/carrier/earnings',
      '/carrier/onboarding',
    ]);
    const safePath =
      options?.returnPath && ALLOWED_RETURN_PATHS.has(options.returnPath)
        ? options.returnPath
        : '/account';
    const adminOrigin = this.config
      .get('ADMIN_APP_URL', { infer: true })
      .replace(/\/$/, '');
    const returnUrl = `${adminOrigin}${safePath}?connect=return`;
    const refreshUrl = returnUrl;

    const existingAccountId = company.stripeConnectAccountId;
    const needsFreshSetup =
      !existingAccountId ||
      (companyHasMockCarrierConnect({ stripeConnectAccountId: existingAccountId }) &&
        !this.stripe.isMockMode());

    if (needsFreshSetup) {
      const setup = await this.createConnectOnboarding(principal, {
        refreshUrl,
        returnUrl,
      });
      return {
        accountId: setup.accountId,
        url: setup.url,
        kind: 'account_onboarding' as const,
        mock: setup.mock,
      };
    }

    const link = await this.stripe.createConnectManageLink({
      accountId: existingAccountId,
      payoutsEnabled: company.stripeConnectPayoutsEnabled,
      refreshUrl,
      returnUrl,
    });

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_CONNECT_MANAGE_OPENED,
      actorUserId: user.id,
      entityType: 'Company',
      entityId: company.id,
      metadata: {
        accountId: existingAccountId,
        kind: link.kind,
        mock: link.mock,
      },
    });

    return {
      accountId: existingAccountId,
      url: link.url,
      kind: link.kind,
      mock: link.mock,
    };
  }

  /** Fleet may grow after bid-eligible; blocked only when suspended/rejected. */
  private assertCanManageFleet(company: { status: CompanyStatus }) {
    if (
      company.status === CompanyStatus.SUSPENDED ||
      company.status === CompanyStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Cannot manage fleet while company is suspended or rejected',
      );
    }
  }

  /**
   * BID_ELIGIBLE carriers: orphan per-vehicle RWCs (caseId null) join/open CARRIER_FLEET_RWC
   * so Ops can approve without re-upload.
   */
  private async reconcileOrphanVehicleRwcsForOps(company: {
    id: string;
    status: CompanyStatus;
    homeRegionId: string | null;
    legalName?: string | null;
  }) {
    if (
      company.status !== CompanyStatus.BID_ELIGIBLE &&
      company.status !== CompanyStatus.ACTIVE
    ) {
      return;
    }
    const orphanRows = await this.prisma.complianceDocument.findMany({
      where: {
        companyId: company.id,
        docType: {
          in: [
            ComplianceDocType.RWC,
            ComplianceDocType.DG_LICENCE,
            ComplianceDocType.VEHICLE_REGO,
          ],
        },
        vehicleId: { not: null },
        caseId: null,
        status: {
          in: [ComplianceDocStatus.UPLOADED, ComplianceDocStatus.UNDER_REVIEW],
        },
      },
      select: { id: true, status: true },
    });
    // Re-filter in memory so incomplete mocks / stale rows cannot open empty fleet cases.
    const orphans = orphanRows.filter(
      (d) =>
        d.status === ComplianceDocStatus.UPLOADED ||
        d.status === ComplianceDocStatus.UNDER_REVIEW,
    );
    if (orphans.length === 0) return;

    let fleetCase = await this.prisma.complianceCase.findFirst({
      where: {
        companyId: company.id,
        caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
        status: {
          in: [
            ComplianceCaseStatus.OPEN,
            ComplianceCaseStatus.INFO_REQUESTED,
            ComplianceCaseStatus.ESCALATED,
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    let shouldNotifyOps = false;
    if (!fleetCase) {
      fleetCase = await this.prisma.complianceCase.create({
        data: {
          companyId: company.id,
          caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
          status: ComplianceCaseStatus.OPEN,
          regionId: company.homeRegionId,
        },
      });
      shouldNotifyOps = true;
    } else if (fleetCase.status === ComplianceCaseStatus.INFO_REQUESTED) {
      fleetCase = await this.prisma.complianceCase.update({
        where: { id: fleetCase.id },
        data: { status: ComplianceCaseStatus.OPEN, decisionNote: null },
      });
      shouldNotifyOps = true;
    }
    await this.prisma.complianceDocument.updateMany({
      where: { id: { in: orphans.map((d) => d.id) } },
      data: {
        caseId: fleetCase.id,
        status: ComplianceDocStatus.UNDER_REVIEW,
      },
    });

    if (shouldNotifyOps && this.inbox) {
      const legalName = company.legalName || 'Carrier';
      void this.inbox.notifyComplianceCaseToOps({
        caseId: fleetCase.id,
        regionId: fleetCase.regionId ?? company.homeRegionId,
        type: NotificationType.FLEET_RWC_REVIEW_OPENED,
        title: `RWC review: ${legalName}`,
        body: 'Fleet vehicle RWC submitted for Ops review.',
      });
    }
  }

  /**
   * Orphan per-driver compliance docs (caseId null) join/open CARRIER_DRIVER_LICENCE
   * so Ops can review and approve without requiring driver re-upload.
   */
  private async reconcileOrphanDriverDocsForOps(company: {
    id: string;
    status: CompanyStatus;
    homeRegionId: string | null;
    legalName?: string | null;
  }) {
    if (
      !this.prisma.complianceDocument?.findMany ||
      !this.prisma.complianceCase?.findFirst
    ) {
      return;
    }
    const orphanRows =
      (await this.prisma.complianceDocument.findMany({
        where: {
          companyId: company.id,
          driverId: { not: null },
          caseId: null,
          status: {
            in: [ComplianceDocStatus.UPLOADED, ComplianceDocStatus.UNDER_REVIEW],
          },
        },
        select: { id: true, status: true },
      })) ?? [];
    const orphans = orphanRows.filter(
      (d) =>
        d.status === ComplianceDocStatus.UPLOADED ||
        d.status === ComplianceDocStatus.UNDER_REVIEW,
    );
    if (orphans.length === 0) return;

    let reviewCase = await this.prisma.complianceCase.findFirst({
      where: {
        companyId: company.id,
        caseType: ComplianceCaseType.CARRIER_DRIVER_LICENCE,
        status: {
          in: [
            ComplianceCaseStatus.OPEN,
            ComplianceCaseStatus.INFO_REQUESTED,
            ComplianceCaseStatus.ESCALATED,
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    let shouldNotifyOps = false;
    if (!reviewCase) {
      reviewCase = await this.prisma.complianceCase.create({
        data: {
          companyId: company.id,
          caseType: ComplianceCaseType.CARRIER_DRIVER_LICENCE,
          status: ComplianceCaseStatus.OPEN,
          regionId: company.homeRegionId,
        },
      });
      shouldNotifyOps = true;
    } else if (reviewCase.status === ComplianceCaseStatus.INFO_REQUESTED) {
      reviewCase = await this.prisma.complianceCase.update({
        where: { id: reviewCase.id },
        data: { status: ComplianceCaseStatus.OPEN, decisionNote: null },
      });
      shouldNotifyOps = true;
    }
    await this.prisma.complianceDocument.updateMany({
      where: { id: { in: orphans.map((d) => d.id) } },
      data: {
        caseId: reviewCase.id,
        status: ComplianceDocStatus.UNDER_REVIEW,
      },
    });

    if (shouldNotifyOps && this.inbox) {
      const legalName = company.legalName || 'Carrier';
      void this.inbox.notifyComplianceCaseToOps({
        caseId: reviewCase.id,
        regionId: reviewCase.regionId ?? company.homeRegionId,
        type: NotificationType.DRIVER_LICENCE_REVIEW_OPENED,
        title: `Licence review: ${legalName}`,
        body: 'Driver compliance documents submitted for Ops review.',
      });
    }
  }

  async listVehicles(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    await this.reconcileOrphanVehicleRwcsForOps(company);
    const items = await this.prisma.vehicle.findMany({
      where: { companyId: company.id },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        label: true,
        registration: true,
        vehicleClass: true,
        combinationConfig: true,
        trailerBodyType: true,
        hasMezzanineFloor: true,
        tareKg: true,
        gvmKg: true,
        gcmKg: true,
        disabledAt: true,
        disabledReason: true,
        disabledNote: true,
        createdAt: true,
        updatedAt: true,
        // Fleet+ (Wave 2-4): maintenance watchdog cause + cost/service profile.
        maintenanceCause: true,
        maintenanceStartedAt: true,
        fuelType: true,
        serviceIntervalKm: true,
        lastServiceOdometerKm: true,
        maintenanceRatePerKm: true,
        costProfileUnit: true,
        costProfileRate: true,
        purchasePriceAud: true,
        residualValueAud: true,
        lifecycleMonths: true,
        units: {
          orderBy: { role: 'asc' },
          select: {
            id: true,
            role: true,
            registration: true,
            label: true,
          },
        },
      },
    });

    const vehicleIds = items.map((v) => v.id);
    // Per-vehicle / per-unit RWC — company-level (vehicleId null) docs do not satisfy fleetReady/canBid.
    const rwcDocs =
      vehicleIds.length === 0
        ? []
        : await this.prisma.complianceDocument.findMany({
            where: {
              docType: ComplianceDocType.RWC,
              vehicleId: { in: vehicleIds },
            },
            orderBy: [{ updatedAt: 'desc' }],
            select: {
              id: true,
              vehicleId: true,
              vehicleUnitId: true,
              companyId: true,
              status: true,
              expiresAt: true,
            },
          });

    const rwcByVehicle = new Map<string, typeof rwcDocs>();
    for (const doc of rwcDocs) {
      if (!doc.vehicleId) continue;
      const list = rwcByVehicle.get(doc.vehicleId) ?? [];
      list.push(doc);
      rwcByVehicle.set(doc.vehicleId, list);
    }

    const dgDocs =
      (await this.prisma.complianceDocument.findMany({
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
        orderBy: [{ updatedAt: 'desc' }],
        select: {
          id: true,
          vehicleId: true,
          status: true,
          originalFilename: true,
        },
      })) ?? [];
    const dgByVehicle = new Map<string, (typeof dgDocs)[number]>();
    let companyDgDoc: (typeof dgDocs)[number] | null = null;
    for (const doc of dgDocs) {
      if (doc.vehicleId) {
        if (!dgByVehicle.has(doc.vehicleId)) {
          dgByVehicle.set(doc.vehicleId, doc);
        }
      } else if (!companyDgDoc) {
        companyDgDoc = doc;
      }
    }
    const hasPerVehicleDgDocs = dgByVehicle.size > 0;

    const regoDocs =
      vehicleIds.length === 0
        ? []
        : (await this.prisma.complianceDocument.findMany({
            where: {
              companyId: company.id,
              vehicleId: { in: vehicleIds },
              docType: ComplianceDocType.VEHICLE_REGO,
              status: {
                in: [
                  ComplianceDocStatus.UPLOADED,
                  ComplianceDocStatus.UNDER_REVIEW,
                  ComplianceDocStatus.APPROVED,
                ],
              },
            },
            orderBy: [{ updatedAt: 'desc' }],
            select: {
              id: true,
              vehicleId: true,
              status: true,
              originalFilename: true,
            },
          })) ?? [];
    const regoByVehicle = new Map<string, (typeof regoDocs)[number]>();
    for (const doc of regoDocs) {
      if (doc.vehicleId && !regoByVehicle.has(doc.vehicleId)) {
        regoByVehicle.set(doc.vehicleId, doc);
      }
    }

    const activeAssignments =
      vehicleIds.length === 0
        ? []
        : await this.prisma.assignment.findMany({
            where: {
              carrierCompanyId: company.id,
              vehicleId: { in: vehicleIds },
              OR: [
                { status: AssignmentStatus.PENDING },
                {
                  status: AssignmentStatus.LOCKED,
                  trip: {
                    status: {
                      notIn: [TripStatus.COMPLETED, TripStatus.CANCELLED],
                    },
                  },
                },
              ],
            },
            orderBy: { updatedAt: 'desc' },
            include: {
              trip: {
                select: {
                  id: true,
                  status: true,
                  onBreak: true,
                  breakStartedAt: true,
                },
              },
              job: { select: { id: true, title: true } },
            },
          });

    const assignmentByVehicle = new Map<string, (typeof activeAssignments)[number]>();
    for (const row of activeAssignments) {
      if (row.vehicleId && !assignmentByVehicle.has(row.vehicleId)) {
        assignmentByVehicle.set(row.vehicleId, row);
      }
    }

    const openBidCommitments =
      vehicleIds.length === 0
        ? []
        : await this.prisma.proposal.findMany({
            where: {
              carrierCompanyId: company.id,
              vehicleId: { in: vehicleIds },
              status: ProposalStatus.SUBMITTED,
              job: { status: { in: [JobStatus.PUBLISHED, JobStatus.BIDDING] } },
            },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              vehicleId: true,
              jobId: true,
              job: { select: { id: true, title: true } },
            },
          });
    const bidByVehicle = new Map<string, (typeof openBidCommitments)[number]>();
    for (const row of openBidCommitments) {
      if (row.vehicleId && !bidByVehicle.has(row.vehicleId)) {
        bidByVehicle.set(row.vehicleId, row);
      }
    }

    return {
      items: items.map((v) => {
        const active = assignmentByVehicle.get(v.id) ?? null;
        const trip = active?.trip ?? null;
        const openBid = bidByVehicle.get(v.id) ?? null;
        /** Operational label for UI — does not mutate VehicleStatus (asset lifecycle). */
        const activityStatus = trip
          ? trip.onBreak
            ? 'ON_BREAK'
            : trip.status
          : active?.status === AssignmentStatus.PENDING
            ? 'PENDING_ASSIGNMENT'
            : openBid
              ? 'BID_COMMITTED'
              : null;
        const compliance = this.buildUnitComplianceSnapshot(
          v,
          rwcByVehicle.get(v.id) ?? [],
        );
        // Assignable only when Ops has approved every required unit RWC (not merely uploaded).
        const rwcBidReady =
          compliance.aggregate.state === 'OK' || compliance.aggregate.state === 'EXPIRING';
        const bidAvailable =
          v.status === VehicleStatus.ACTIVE && activityStatus == null && rwcBidReady;
        const vehicleDgDoc =
          dgByVehicle.get(v.id) ??
          (!hasPerVehicleDgDocs && company.capabilities.includes('DG') ? companyDgDoc : null);
        const vehicleRegoDoc = regoByVehicle.get(v.id) ?? null;
        return {
          ...v,
          maintenanceRatePerKm: toNumberOrNull(v.maintenanceRatePerKm),
          costProfileRate: toNumberOrNull(v.costProfileRate),
          purchasePriceAud: toNumberOrNull(v.purchasePriceAud),
          residualValueAud: toNumberOrNull(v.residualValueAud),
          activityStatus,
          bidAvailable,
          hasDg: Boolean(vehicleDgDoc),
          dgDocumentId: vehicleDgDoc?.id ?? null,
          dgDocumentFilename: vehicleDgDoc?.originalFilename ?? null,
          hasRego: Boolean(vehicleRegoDoc),
          regoDocumentId: vehicleRegoDoc?.id ?? null,
          regoDocumentFilename: vehicleRegoDoc?.originalFilename ?? null,
          regoDocumentStatus: vehicleRegoDoc?.status ?? null,
          committedJob: active
            ? { id: active.job.id, title: active.job.title }
            : openBid
              ? { id: openBid.job.id, title: openBid.job.title }
              : null,
          currentTrip: trip
            ? {
                id: trip.id,
                status: trip.status,
                onBreak: trip.onBreak,
                breakStartedAt: trip.breakStartedAt,
                jobId: active!.job.id,
                jobTitle: active!.job.title,
              }
            : null,
          compliance,
        };
      }),
    };
  }

  /**
   * RWC pill for Fleet UI — only APPROVED is green OK.
   * UPLOADED / UNDER_REVIEW stay PENDING until CLOX Ops approves (do not look assignable).
   */
  private summarizeRwcDoc(
    doc:
      | {
          id: string;
          status: ComplianceDocStatus;
          expiresAt: Date | null;
        }
      | null
      | undefined,
  ) {
    if (!doc) {
      return {
        state: 'MISSING' as const,
        expiresAt: null as string | null,
        documentId: null as string | null,
        documentStatus: null as string | null,
      };
    }
    const now = Date.now();
    const expiresMs = doc.expiresAt?.getTime() ?? null;
    const warnMs = 30 * 24 * 60 * 60 * 1000;
    let state: 'OK' | 'EXPIRING' | 'EXPIRED' | 'PENDING' | 'MISSING' = 'OK';
    if (
      doc.status === ComplianceDocStatus.EXPIRED ||
      (expiresMs != null && expiresMs <= now)
    ) {
      state = 'EXPIRED';
    } else if (doc.status === ComplianceDocStatus.REJECTED) {
      state = 'MISSING';
    } else if (doc.status === ComplianceDocStatus.APPROVED) {
      state =
        expiresMs != null && expiresMs - now <= warnMs ? 'EXPIRING' : 'OK';
    } else if (
      doc.status === ComplianceDocStatus.UPLOADED ||
      doc.status === ComplianceDocStatus.UNDER_REVIEW ||
      doc.status === ComplianceDocStatus.UPLOAD_PENDING
    ) {
      state = 'PENDING';
    } else {
      state = 'PENDING';
    }
    return {
      state,
      expiresAt: doc.expiresAt?.toISOString() ?? null,
      documentId: doc.id,
      documentStatus: doc.status,
    };
  }

  async listDrivers(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    await this.reconcileOrphanDriverDocsForOps(company);
    const rows = await this.prisma.driver.findMany({
      where: { companyId: company.id },
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, email: true, name: true, phone: true, status: true } },
        assignments: {
          where: {
            OR: [
              { status: AssignmentStatus.PENDING },
              {
                status: AssignmentStatus.LOCKED,
                trip: {
                  status: {
                    notIn: [TripStatus.COMPLETED, TripStatus.CANCELLED],
                  },
                },
              },
            ],
          },
          orderBy: { updatedAt: 'desc' },
          take: 1,
          include: {
            trip: {
              select: {
                id: true,
                status: true,
                onBreak: true,
                breakStartedAt: true,
              },
            },
            job: { select: { id: true, title: true } },
          },
        },
        proposals: {
          where: {
            status: ProposalStatus.SUBMITTED,
            job: { status: { in: [JobStatus.PUBLISHED, JobStatus.BIDDING] } },
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            jobId: true,
            job: { select: { id: true, title: true } },
          },
        },
      },
    });
    return {
      items: rows.map((d) => {
        const active = d.assignments[0] ?? null;
        const trip = active?.trip ?? null;
        const openBid = d.proposals[0] ?? null;
        /** Operational label for UI — does not mutate DriverStatus (account lifecycle). */
        const activityStatus = trip
          ? trip.onBreak
            ? 'ON_BREAK'
            : trip.status
          : active?.status === AssignmentStatus.PENDING
            ? 'PENDING_ASSIGNMENT'
            : openBid
              ? 'BID_COMMITTED'
              : null;
        const bidAvailable = d.status === DriverStatus.ACTIVE && activityStatus == null;
        return {
          id: d.id,
          status: d.status,
          operatingScope: d.operatingScope ?? DriverOperatingScope.BOTH,
          activityStatus,
          bidAvailable,
          committedJob: active
            ? { id: active.job.id, title: active.job.title }
            : openBid
              ? { id: openBid.job.id, title: openBid.job.title }
              : null,
          currentTrip: trip
            ? {
                id: trip.id,
                status: trip.status,
                onBreak: trip.onBreak,
                breakStartedAt: trip.breakStartedAt,
                jobId: active!.job.id,
                jobTitle: active!.job.title,
              }
            : null,
          licenceNo: d.licenceNo,
          licenceClass: d.licenceClass,
          licenceExpiry: d.licenceExpiry,
          reliabilityScore: d.reliabilityScore,
          inviteAcceptedAt: d.inviteAcceptedAt,
          inviteExpiresAt: d.inviteExpiresAt,
          disabledAt: d.disabledAt,
          disabledReason: d.disabledReason,
          disabledNote: d.disabledNote,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          user: d.user,
        };
      }),
    };
  }

  async addVehicle(principal: AuthenticatedPrincipal, input: CarrierVehicleInput) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    this.assertCanManageFleet(company);
    const registration = input.registration.toUpperCase();
    // Prevent duplicate fleet rows (same rego) from double-submit / retry-after-partial-upload.
    const existing = await this.prisma.vehicle.findFirst({
      where: {
        companyId: company.id,
        registration,
        status: { not: VehicleStatus.RETIRED },
      },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException({
        message: `A vehicle with registration ${registration} already exists in your fleet`,
        code: 'VEHICLE_REGISTRATION_EXISTS',
        existingVehicleId: existing.id,
      });
    }
    // Post-KYB adds need Super Admin approve before bid use; onboarding seed stays ACTIVE.
    const status =
      company.status === CompanyStatus.BID_ELIGIBLE
        ? VehicleStatus.PENDING_REVIEW
        : VehicleStatus.ACTIVE;
    const vehicleClass = input.vehicleClass.toUpperCase();
    const combinationConfig = toCombinationConfig(vehicleClass, input.combinationConfig ?? null);
    const vehicle = await this.prisma.vehicle.create({
      data: {
        companyId: company.id,
        status,
        label: input.label,
        registration,
        vehicleClass,
        combinationConfig,
        trailerBodyType: input.trailerBodyType ?? null,
        hasMezzanineFloor: Boolean(input.hasMezzanineFloor),
        tareKg: input.tareKg,
        gvmKg: input.gvmKg,
        gcmKg: input.gcmKg,
      },
    });
    await this.syncVehicleUnits(
      vehicle.id,
      vehicleClass,
      combinationConfig,
      registration,
      input.units,
    );
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_VEHICLE_ADDED,
      actorUserId: user.id,
      entityType: 'Vehicle',
      entityId: vehicle.id,
      metadata: { status, combinationConfig },
    });
    const onboarding = await this.getOnboarding(principal);
    return { ...onboarding, vehicleId: vehicle.id };
  }

  async getVehicle(principal: AuthenticatedPrincipal, vehicleId: string) {
    const { items } = await this.listVehicles(principal);
    const item = items.find((v) => v.id === vehicleId);
    if (!item) throw new NotFoundException('Vehicle not found');
    return item;
  }

  async updateVehicle(
    principal: AuthenticatedPrincipal,
    vehicleId: string,
    input: CarrierVehicleInput,
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    this.assertCanManageFleet(company);

    const vehicle = await this.prisma.vehicle.findFirst({
      where: { id: vehicleId, companyId: company.id },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    if (vehicle.status === VehicleStatus.RETIRED) {
      throw new BadRequestException('Retired vehicles cannot be edited');
    }

    const vehicleClass = input.vehicleClass.toUpperCase();
    const combinationConfig = toCombinationConfig(vehicleClass, input.combinationConfig ?? null);
    const registration = input.registration.toUpperCase();
    const existingVehicleClass = (vehicle.vehicleClass ?? '').toUpperCase();
    const existingRegistration = (vehicle.registration ?? '').toUpperCase();
    const existingCombinationConfig = existingVehicleClass
      ? toCombinationConfig(existingVehicleClass, vehicle.combinationConfig ?? null)
      : (vehicle.combinationConfig ?? null);
    // Critical compliance fields changed on an ACTIVE vehicle must trigger re-review (QA-CMP-03).
    const criticalSpecsChanged =
      existingRegistration !== registration ||
      existingVehicleClass !== vehicleClass ||
      existingCombinationConfig !== combinationConfig ||
      (vehicle.trailerBodyType ?? null) !== (input.trailerBodyType ?? null) ||
      Boolean(vehicle.hasMezzanineFloor) !== Boolean(input.hasMezzanineFloor) ||
      vehicle.gvmKg !== input.gvmKg ||
      (vehicle.gcmKg ?? null) !== (input.gcmKg ?? null);

    // Block mutating critical specs (which would demote ACTIVE -> PENDING_REVIEW) while
    // the vehicle is assigned to an active LOCKED trip — otherwise the driver is locked out
    // with VEHICLE_NOT_ACTIVE mid-dispatch. Document uploads still work directly.
    if (criticalSpecsChanged || this.capacityFieldsChanged(vehicle, input)) {
      await this.assertCapacityEditable(company.id, vehicleId);
    }

    const nextVehicleStatus =
      vehicle.status === VehicleStatus.ACTIVE && criticalSpecsChanged
        ? VehicleStatus.PENDING_REVIEW
        : vehicle.status;
    const updated = await this.prisma.vehicle.update({
      where: { id: vehicleId },
      data: {
        label: input.label,
        registration,
        vehicleClass,
        combinationConfig,
        trailerBodyType: input.trailerBodyType ?? null,
        hasMezzanineFloor: Boolean(input.hasMezzanineFloor),
        tareKg: input.tareKg ?? null,
        gvmKg: input.gvmKg,
        gcmKg: input.gcmKg ?? null,
        status: nextVehicleStatus,
      },
    });
    await this.syncVehicleUnits(
      vehicleId,
      vehicleClass,
      combinationConfig,
      registration,
      input.units,
    );

    // If a spec edit moved an ACTIVE vehicle to PENDING_REVIEW, ensure an OPEN
    // CARRIER_FLEET_RWC case exists with its latest RWC docs attached so Ops can
    // immediately review and re-activate the vehicle without it getting stranded.
    if (
      nextVehicleStatus === VehicleStatus.PENDING_REVIEW &&
      vehicle.status !== VehicleStatus.PENDING_REVIEW &&
      (company.status === CompanyStatus.BID_ELIGIBLE ||
        company.status === CompanyStatus.ACTIVE) &&
      typeof this.prisma.complianceCase?.findFirst === 'function'
    ) {
      let fleetCase = await this.prisma.complianceCase.findFirst({
        where: {
          companyId: company.id,
          caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
          status: {
            in: [
              ComplianceCaseStatus.OPEN,
              ComplianceCaseStatus.INFO_REQUESTED,
              ComplianceCaseStatus.ESCALATED,
            ],
          },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (!fleetCase) {
        fleetCase = await this.prisma.complianceCase.create({
          data: {
            companyId: company.id,
            caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
            status: ComplianceCaseStatus.OPEN,
            regionId: company.homeRegionId,
          },
        });
      } else if (fleetCase.status === ComplianceCaseStatus.INFO_REQUESTED) {
        fleetCase = await this.prisma.complianceCase.update({
          where: { id: fleetCase.id },
          data: { status: ComplianceCaseStatus.OPEN, decisionNote: null },
        });
      }
      if (typeof this.prisma.complianceDocument?.findMany === 'function') {
        const latestRwcs = await this.prisma.complianceDocument.findMany({
          where: {
            companyId: company.id,
            vehicleId,
            docType: ComplianceDocType.RWC,
            status: { not: ComplianceDocStatus.EXPIRED },
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true, vehicleUnitId: true },
        });
        const seenUnits = new Set<string>();
        const toReviewIds: string[] = [];
        for (const doc of latestRwcs) {
          const key = doc.vehicleUnitId ?? '__vehicle__';
          if (seenUnits.has(key)) continue;
          seenUnits.add(key);
          toReviewIds.push(doc.id);
        }
        if (toReviewIds.length > 0) {
          await this.prisma.complianceDocument.updateMany({
            where: { id: { in: toReviewIds } },
            data: {
              caseId: fleetCase.id,
              status: ComplianceDocStatus.UNDER_REVIEW,
            },
          });
        }
      }
    }

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_VEHICLE_UPDATED,
      actorUserId: user.id,
      entityType: 'Vehicle',
      entityId: vehicleId,
      metadata: {
        previous: {
          label: vehicle.label,
          registration: vehicle.registration,
          vehicleClass: vehicle.vehicleClass,
          tareKg: vehicle.tareKg,
          gvmKg: vehicle.gvmKg,
          gcmKg: vehicle.gcmKg,
        },
        next: {
          label: updated.label,
          registration: updated.registration,
          vehicleClass: updated.vehicleClass,
          tareKg: updated.tareKg,
          gvmKg: updated.gvmKg,
          gcmKg: updated.gcmKg,
        },
      },
    });

    return this.getVehicle(principal, vehicleId);
  }

  private async assertNotLastActiveVehicle(companyId: string, vehicleId: string) {
    const activeCount = await this.prisma.vehicle.count({
      where: { companyId, status: VehicleStatus.ACTIVE },
    });
    const target = await this.prisma.vehicle.findFirst({
      where: { id: vehicleId, companyId },
      select: { status: true },
    });
    if (target?.status === VehicleStatus.ACTIVE && activeCount <= 1) {
      throw new BadRequestException(
        'Cannot disable or retire the last active vehicle while the company remains bid-eligible. Add another active vehicle first.',
      );
    }
  }

  private async assertNotLastActiveDriver(companyId: string, driverId: string) {
    const activeCount = await this.prisma.driver.count({
      where: { companyId, status: DriverStatus.ACTIVE },
    });
    const target = await this.prisma.driver.findFirst({
      where: { id: driverId, companyId },
      select: { status: true },
    });
    if (target?.status === DriverStatus.ACTIVE && activeCount <= 1) {
      throw new BadRequestException(
        'Cannot disable the last active driver while the company remains bid-eligible. Invite or reactivate another driver first.',
      );
    }
  }

  private async findVehicleActiveTripAssignment(companyId: string, vehicleId: string) {
    return this.prisma.assignment.findFirst({
      where: {
        carrierCompanyId: companyId,
        vehicleId,
        status: AssignmentStatus.LOCKED,
        trip: { status: { notIn: [TripStatus.COMPLETED, TripStatus.CANCELLED] } },
      },
      select: { id: true },
    });
  }

  private async assertVehicleNotOnActiveTrip(companyId: string, vehicleId: string) {
    const busy = await this.findVehicleActiveTripAssignment(companyId, vehicleId);
    if (busy) {
      throw new BadRequestException(
        'Vehicle is on an active trip — reassign the trip before disabling or retiring',
      );
    }
  }

  /** Block class / mass changes while the vehicle is on a LOCKED in-progress trip. */
  private async assertCapacityEditable(companyId: string, vehicleId: string) {
    const busy = await this.findVehicleActiveTripAssignment(companyId, vehicleId);
    if (busy) {
      throw new BadRequestException(
        'Vehicle is on an active trip — reassign or complete the trip before changing class or mass ratings',
      );
    }
  }

  private capacityFieldsChanged(
    vehicle: {
      vehicleClass: string | null;
      tareKg: number | null;
      gvmKg: number | null;
      gcmKg: number | null;
    },
    input: CarrierVehicleInput,
  ) {
    const nextClass = input.vehicleClass.toUpperCase();
    const nextTare = input.tareKg ?? null;
    const nextGcm = input.gcmKg ?? null;
    return (
      (vehicle.vehicleClass ?? '').toUpperCase() !== nextClass ||
      vehicle.gvmKg !== input.gvmKg ||
      vehicle.tareKg !== nextTare ||
      vehicle.gcmKg !== nextGcm
    );
  }

  private async assertDriverNotOnActiveTrip(companyId: string, driverId: string) {
    const busy = await this.prisma.assignment.findFirst({
      where: {
        carrierCompanyId: companyId,
        driverId,
        status: AssignmentStatus.LOCKED,
        trip: { status: { notIn: [TripStatus.COMPLETED, TripStatus.CANCELLED] } },
      },
      select: { id: true },
    });
    if (busy) {
      throw new BadRequestException(
        'Driver is on an active trip — reassign the trip before disabling',
      );
    }
  }

  private shouldEnforceLastAssetGuard(status: CompanyStatus) {
    return (
      status === CompanyStatus.BID_ELIGIBLE ||
      status === CompanyStatus.ACTIVE ||
      status === CompanyStatus.PENDING_FLEET_READINESS
    );
  }

  async disableVehicle(
    principal: AuthenticatedPrincipal,
    vehicleId: string,
    input: FleetDisableReasonInput,
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    this.assertCanManageFleet(company);

    const vehicle = await this.prisma.vehicle.findFirst({
      where: { id: vehicleId, companyId: company.id },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    if (vehicle.status === VehicleStatus.SUSPENDED || vehicle.status === VehicleStatus.RETIRED) {
      throw new BadRequestException('Vehicle is already disabled or retired');
    }

    await this.assertVehicleNotOnActiveTrip(company.id, vehicleId);
    if (this.shouldEnforceLastAssetGuard(company.status)) {
      await this.assertNotLastActiveVehicle(company.id, vehicleId);
    }

    const reason = input.reason.trim();
    const note = input.note?.trim() || null;
    const now = new Date();
    const updated = await this.prisma.vehicle.update({
      where: { id: vehicleId },
      data: {
        status: VehicleStatus.SUSPENDED,
        disabledAt: now,
        disabledReason: reason,
        disabledNote: note,
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_VEHICLE_DISABLED,
      actorUserId: user.id,
      entityType: 'Vehicle',
      entityId: vehicleId,
      metadata: { reason, note, previousStatus: vehicle.status },
    });

    return updated;
  }

  async retireVehicle(
    principal: AuthenticatedPrincipal,
    vehicleId: string,
    input: FleetDisableReasonInput,
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    this.assertCanManageFleet(company);

    const vehicle = await this.prisma.vehicle.findFirst({
      where: { id: vehicleId, companyId: company.id },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    if (vehicle.status === VehicleStatus.RETIRED) {
      throw new BadRequestException('Vehicle is already retired');
    }

    await this.assertVehicleNotOnActiveTrip(company.id, vehicleId);
    if (this.shouldEnforceLastAssetGuard(company.status)) {
      await this.assertNotLastActiveVehicle(company.id, vehicleId);
    }

    const reason = input.reason.trim();
    const note = input.note?.trim() || null;
    const now = new Date();
    const updated = await this.prisma.vehicle.update({
      where: { id: vehicleId },
      data: {
        status: VehicleStatus.RETIRED,
        disabledAt: now,
        disabledReason: reason,
        disabledNote: note,
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_VEHICLE_RETIRED,
      actorUserId: user.id,
      entityType: 'Vehicle',
      entityId: vehicleId,
      metadata: { reason, note, previousStatus: vehicle.status },
    });

    return updated;
  }

  async reactivateVehicle(principal: AuthenticatedPrincipal, vehicleId: string) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    this.assertCanManageFleet(company);

    const vehicle = await this.prisma.vehicle.findFirst({
      where: { id: vehicleId, companyId: company.id },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    if (
      vehicle.status !== VehicleStatus.SUSPENDED &&
      vehicle.status !== VehicleStatus.RETIRED &&
      vehicle.status !== VehicleStatus.MAINTENANCE
    ) {
      throw new BadRequestException('Vehicle is not disabled, retired, or in maintenance');
    }

    const vehicleWithUnits = await this.prisma.vehicle.findFirst({
      where: { id: vehicleId, companyId: company.id },
      include: { units: true },
    });
    const rwcDocs = await this.prisma.complianceDocument.findMany({
      where: {
        companyId: company.id,
        vehicleId,
        docType: ComplianceDocType.RWC,
      },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        status: true,
        expiresAt: true,
        vehicleId: true,
        vehicleUnitId: true,
      },
    });
    const snapshot = this.buildUnitComplianceSnapshot(
      vehicleWithUnits ?? vehicle,
      rwcDocs,
    );
    const completeness = assertUnitsComplete(
      vehicle.vehicleClass,
      snapshot.combinationConfig,
      snapshot.units.map((u) => ({
        role: u.role,
        registration: u.registration,
        rwc: u.rwc.documentId
          ? { status: u.rwc.documentStatus ?? 'UPLOADED', expiresAt: u.rwc.expiresAt }
          : null,
      })),
    );
    if (!completeness.ok) {
      throw new BadRequestException(
        'Upload a valid Roadworthy / Certificate of Inspection (RWC / COI) for every required unit before reactivating this vehicle',
      );
    }

    if (
      vehicle.status === VehicleStatus.MAINTENANCE &&
      vehicle.maintenanceCause === 'SERVICE_INTERVAL'
    ) {
      throw new BadRequestException({
        message: 'Log a service (odometer) to clear service-interval maintenance before reactivating',
        code: 'SERVICE_LOG_REQUIRED',
      });
    }

    const updated = await this.prisma.vehicle.update({
      where: { id: vehicleId },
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
      await this.prisma.vehicleMaintenanceWorkOrder.updateMany({
        where: { vehicleId, clearedAt: null },
        data: { clearedAt: new Date(), clearedNote: 'Carrier reactivated after valid RWC' },
      });
    }

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_VEHICLE_REACTIVATED,
      actorUserId: user.id,
      entityType: 'Vehicle',
      entityId: vehicleId,
      metadata: { previousStatus: vehicle.status },
    });

    return updated;
  }

  /**
   * Permanently remove a vehicle that was never used on marketplace records.
   * Vehicles with proposals/assignments must be disabled or retired instead.
   */
  async deleteVehicle(principal: AuthenticatedPrincipal, vehicleId: string) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    this.assertCanManageFleet(company);

    const vehicle = await this.prisma.vehicle.findFirst({
      where: { id: vehicleId, companyId: company.id },
      include: {
        _count: { select: { assignments: true, proposals: true } },
      },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');

    if (vehicle._count.assignments > 0 || vehicle._count.proposals > 0) {
      throw new BadRequestException({
        message:
          'Vehicle has bid or assignment history and cannot be deleted. Disable or retire it instead.',
        code: 'VEHICLE_HAS_HISTORY',
      });
    }

    await this.assertVehicleNotOnActiveTrip(company.id, vehicleId);
    if (
      vehicle.status === VehicleStatus.ACTIVE &&
      this.shouldEnforceLastAssetGuard(company.status)
    ) {
      await this.assertNotLastActiveVehicle(company.id, vehicleId);
    }

    await this.prisma.vehicle.delete({ where: { id: vehicleId } });

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_VEHICLE_DELETED,
      actorUserId: user.id,
      entityType: 'Vehicle',
      entityId: vehicleId,
      metadata: {
        previousStatus: vehicle.status,
        registration: vehicle.registration,
        label: vehicle.label,
        vehicleClass: vehicle.vehicleClass,
      },
    });

    return { ok: true as const, id: vehicleId };
  }

  async disableDriver(
    principal: AuthenticatedPrincipal,
    driverId: string,
    input: FleetDisableReasonInput,
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    this.assertCanManageFleet(company);

    const driver = await this.prisma.driver.findFirst({
      where: { id: driverId, companyId: company.id },
      include: { user: { select: { id: true, status: true } } },
    });
    if (!driver) throw new NotFoundException('Driver not found');
    if (
      driver.status === DriverStatus.SUSPENDED ||
      driver.status === DriverStatus.DISABLED
    ) {
      throw new BadRequestException('Driver is already disabled');
    }

    await this.assertDriverNotOnActiveTrip(company.id, driverId);
    if (this.shouldEnforceLastAssetGuard(company.status)) {
      await this.assertNotLastActiveDriver(company.id, driverId);
    }

    const reason = input.reason.trim();
    const note = input.note?.trim() || null;
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.driver.update({
        where: { id: driverId },
        data: {
          status: DriverStatus.SUSPENDED,
          disabledAt: now,
          disabledReason: reason,
          disabledNote: note,
        },
      });
      if (
        driver.user.status === UserStatus.ACTIVE ||
        driver.user.status === UserStatus.PENDING
      ) {
        await tx.user.update({
          where: { id: driver.userId },
          data: { status: UserStatus.SUSPENDED },
        });
        await tx.authSession.updateMany({
          where: { userId: driver.userId, revokedAt: null },
          data: { revokedAt: now },
        });
      }
    });

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_DRIVER_DISABLED,
      actorUserId: user.id,
      entityType: 'Driver',
      entityId: driverId,
      metadata: { reason, note, previousStatus: driver.status },
    });

    return this.listDrivers(principal).then((res) =>
      res.items.find((d) => d.id === driverId),
    );
  }

  async reactivateDriver(principal: AuthenticatedPrincipal, driverId: string) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    this.assertCanManageFleet(company);

    const driver = await this.prisma.driver.findFirst({
      where: { id: driverId, companyId: company.id },
    });
    if (!driver) throw new NotFoundException('Driver not found');
    if (
      driver.status !== DriverStatus.SUSPENDED &&
      driver.status !== DriverStatus.DISABLED
    ) {
      throw new BadRequestException('Driver is not disabled');
    }
    if (driver.status === DriverStatus.SUSPENDED && !driver.disabledAt) {
      throw new BadRequestException(
        'This driver was suspended by compliance or operations and cannot be reactivated directly. Upload updated compliance documents or contact CLOX Support.',
      );
    }
    if (driver.licenceExpiry && driver.licenceExpiry <= new Date()) {
      throw new BadRequestException(
        'Cannot reactivate a driver whose licence has expired. Update the driver licence details and upload a current licence first.',
      );
    }

    const nextDriverStatus = driver.inviteAcceptedAt
      ? DriverStatus.ACTIVE
      : DriverStatus.INVITED;
    const nextUserStatus = driver.inviteAcceptedAt
      ? UserStatus.ACTIVE
      : UserStatus.PENDING;

    await this.prisma.$transaction(async (tx) => {
      await tx.driver.update({
        where: { id: driverId },
        data: {
          status: nextDriverStatus,
          disabledAt: null,
          disabledReason: null,
          disabledNote: null,
        },
      });
      await tx.user.update({
        where: { id: driver.userId },
        data: { status: nextUserStatus },
      });
    });

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_DRIVER_REACTIVATED,
      actorUserId: user.id,
      entityType: 'Driver',
      entityId: driverId,
      metadata: { previousStatus: driver.status, restoredStatus: nextDriverStatus },
    });

    return this.listDrivers(principal).then((res) =>
      res.items.find((d) => d.id === driverId),
    );
  }

  /**
   * Permanently remove a driver who was never used on marketplace records.
   * Used to cancel outstanding invites or clean never-assigned profiles.
   * Drivers with proposals/assignments must be disabled instead.
   */
  async deleteDriver(principal: AuthenticatedPrincipal, driverId: string) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    this.assertCanManageFleet(company);

    const driver = await this.prisma.driver.findFirst({
      where: { id: driverId, companyId: company.id },
      include: {
        user: { select: { id: true, email: true, name: true } },
        _count: { select: { assignments: true, proposals: true } },
      },
    });
    if (!driver) throw new NotFoundException('Driver not found');

    if (driver._count.assignments > 0 || driver._count.proposals > 0) {
      throw new BadRequestException({
        message:
          'Driver has bid or assignment history and cannot be deleted. Disable the driver instead.',
        code: 'DRIVER_HAS_HISTORY',
      });
    }

    await this.assertDriverNotOnActiveTrip(company.id, driverId);
    if (
      driver.status === DriverStatus.ACTIVE &&
      this.shouldEnforceLastAssetGuard(company.status)
    ) {
      await this.assertNotLastActiveDriver(company.id, driverId);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.driver.delete({ where: { id: driverId } });
      await tx.user.delete({ where: { id: driver.userId } });
    });

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_DRIVER_DELETED,
      actorUserId: user.id,
      entityType: 'Driver',
      entityId: driverId,
      metadata: {
        previousStatus: driver.status,
        email: driver.user.email,
        name: driver.user.name,
        inviteAccepted: !!driver.inviteAcceptedAt,
      },
    });

    return { ok: true as const, id: driverId };
  }

  /**
   * Reassign vehicle/driver on a locked assignment with an in-progress trip.
   * When the driver changes, safety gate is reset so the new driver re-runs NHVR.
   *
   * Unresolved trip exceptions (breakdown / unavailable / etc.) must go through
   * `POST /exceptions/:id/reassign` → sender approve (M10 propose-then-commit).
   * `allowExceptionResolution` is only for ExceptionsService after sender approval.
   */
  async reassignAssignment(
    principal: AuthenticatedPrincipal,
    assignmentId: string,
    input: AssignmentReassignInput,
    options?: { allowExceptionResolution?: boolean },
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    this.assertCanManageFleet(company);

    const assignment = await this.prisma.assignment.findFirst({
      where: { id: assignmentId, carrierCompanyId: company.id },
      include: {
        job: {
          select: {
            id: true,
            minVehicleClass: true,
            title: true,
            pickupAt: true,
            routeDurationMinutes: true,
            routeFatigueBreakMinutes: true,
          },
        },
        trip: { select: { id: true, status: true } },
        vehicle: { select: { id: true, registration: true } },
        driver: { select: { id: true, user: { select: { email: true, name: true } } } },
      },
    });
    if (!assignment) throw new NotFoundException('Assignment not found');
    if (assignment.status !== AssignmentStatus.LOCKED) {
      throw new BadRequestException('Only locked (paid) assignments can be reassigned');
    }
    if (
      !assignment.trip ||
      assignment.trip.status === TripStatus.COMPLETED ||
      assignment.trip.status === TripStatus.CANCELLED
    ) {
      throw new BadRequestException('No active trip to reassign');
    }

    if (!options?.allowExceptionResolution) {
      // AUS Chain-of-Responsibility guardrail: direct carrier crew swaps are only permitted
      // before the driver arrives at pickup (PENDING_GATES / EN_ROUTE_PICKUP). Once the driver
      // is AT_PICKUP, IN_TRANSIT, or AT_DROPOFF, cargo custody requires a formal Trip Exception
      // with Sender approval for handover/replacement.
      if (
        assignment.trip.status === TripStatus.AT_PICKUP ||
        assignment.trip.status === TripStatus.IN_TRANSIT ||
        assignment.trip.status === TripStatus.AT_DROPOFF
      ) {
        throw new BadRequestException({
          message:
            'Driver has already arrived at pickup/drop-off or is in transit — open a Trip Exception so the sender can approve a handover or replacement.',
          code: 'REASSIGN_REQUIRES_EXCEPTION',
          tripStatus: assignment.trip.status,
        });
      }
      const openException = await this.prisma.tripException.findFirst({
        where: {
          assignmentId,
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
        select: { id: true, status: true, kind: true },
        orderBy: { openedAt: 'desc' },
      });
      if (openException) {
        throw new BadRequestException({
          message:
            'Open trip exception requires sender approval — propose replacement from Exceptions',
          code: 'USE_EXCEPTION_REASSIGN',
          exceptionId: openException.id,
          exceptionStatus: openException.status,
          exceptionKind: openException.kind,
        });
      }
    }

    const vehicle = await this.prisma.vehicle.findFirst({
      where: {
        id: input.vehicleId,
        companyId: company.id,
        status: VehicleStatus.ACTIVE,
      },
    });
    if (!vehicle) {
      throw new BadRequestException({
        message: 'Active vehicle required',
        code: 'VEHICLE_NOT_ACTIVE',
      });
    }
    const { rankMap } = await loadVehicleClassMaps(this.prisma);
    if (!isVehicleClassAdequate(vehicle.vehicleClass, assignment.job.minVehicleClass, rankMap)) {
      throw new BadRequestException({
        message: `Vehicle class ${vehicle.vehicleClass} undersized for min ${assignment.job.minVehicleClass}`,
        code: 'VEHICLE_CLASS_UNDERSIZE',
      });
    }

    const driver = await this.prisma.driver.findFirst({
      where: {
        id: input.driverId,
        companyId: company.id,
        status: DriverStatus.ACTIVE,
      },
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
    );

    // Same commitment gates as bid submit (leave / window collision / busy / open bids).
    const executionWindow = calculateJobExecutionWindow(assignment.job);
    await assertDriverAvailabilityForWindow(this.prisma, {
      driverId: driver.id,
      windowStart: executionWindow.windowStart,
      windowEnd: executionWindow.windowEnd,
      excludeJobId: assignment.job.id,
    });
    await assertCrewNotBusyElsewhere(this.prisma, {
      vehicleId: vehicle.id,
      driverId: driver.id,
      excludeJobId: assignment.job.id,
      excludeAssignmentId: assignment.id,
      windowStart: executionWindow.windowStart,
      windowEnd: executionWindow.windowEnd,
    });

    const previousVehicleId = assignment.vehicleId;
    const previousDriverId = assignment.driverId;
    if (previousVehicleId === vehicle.id && previousDriverId === driver.id) {
      throw new BadRequestException('Select a different vehicle or driver');
    }
    const driverChanged = previousDriverId !== driver.id;
    const reason = input.reason.trim();
    const note = input.note?.trim() || null;

    const updatedTx = await this.prisma.$transaction(async (tx) => {
      const next = await tx.assignment.update({
        where: { id: assignmentId },
        data: {
          vehicleId: vehicle.id,
          driverId: driver.id,
        },
        include: {
          vehicle: {
            select: { id: true, registration: true, vehicleClass: true, status: true },
          },
          driver: {
            select: {
              id: true,
              status: true,
              user: { select: { email: true, name: true } },
            },
          },
          trip: { select: { id: true, status: true } },
          job: {
            select: {
              id: true,
              title: true,
              status: true,
              minVehicleClass: true,
            },
          },
        },
      });

      let reassignmentNeedsInduction: {
        jobTitle: string | null;
        deadlineAt: Date | null;
      } | null = null;
      if (driverChanged && assignment.trip) {
        // Phase 2: check whether the replacement driver already has a valid saved induction for this site
        let replacementInduction: { completedAt: Date; reference: string | null } | null = null;
        const jobInduction =
          typeof tx.job?.findUnique === 'function'
            ? await tx.job.findUnique({
                where: { id: assignment.jobId },
                select: {
                  title: true,
                  siteInductionUrl: true,
                  siteInductionDeadlineHours: true,
                  pickupAt: true,
                },
              })
            : null;
        if (
          jobInduction?.siteInductionUrl &&
          input.driverId &&
          typeof tx.driverSiteInduction?.findUnique === 'function'
        ) {
          const rec = await tx.driverSiteInduction.findUnique({
            where: {
              driverId_inductionUrlNormalized: {
                driverId: input.driverId,
                inductionUrlNormalized: normalizeInductionUrl(jobInduction.siteInductionUrl),
              },
            },
            select: { completedAt: true, reference: true, expiresAt: true },
          });
          if (rec && isDriverInductionValidForPickup(rec.expiresAt, jobInduction.pickupAt)) {
            replacementInduction = { completedAt: rec.completedAt, reference: rec.reference };
          }
        }
        const nextDeadline =
          jobInduction?.siteInductionUrl && !replacementInduction
            ? computeInductionDeadlineAt({
                pickupAt: jobInduction.pickupAt,
                deadlineHours: jobInduction.siteInductionDeadlineHours,
              })
            : undefined;
        if (jobInduction?.siteInductionUrl && !replacementInduction) {
          reassignmentNeedsInduction = {
            jobTitle: jobInduction.title,
            deadlineAt: nextDeadline ?? null,
          };
        }
        if (typeof tx.tripStopProgress?.updateMany === 'function') {
          await tx.tripStopProgress.updateMany({
            where: { tripId: assignment.trip.id },
            data: {
              driverInductionConfirmedAt: null,
              driverInductionReference: null,
              driverInductionPreviouslyCompleted: false,
            },
          });
        }
        await tx.trip.update({
          where: { id: assignment.trip.id },
          data: {
            status: TripStatus.PENDING_GATES,
            safetyPassedAt: null,
            safetyFailedAt: null,
            safetyNotes: `[REASSIGN] ${reason}`,
            driverInductionConfirmedAt: replacementInduction?.completedAt ?? null,
            driverInductionReference: replacementInduction?.reference ?? null,
            driverInductionPreviouslyCompleted: Boolean(replacementInduction),
            ...(nextDeadline ? { inductionDeadlineAt: nextDeadline } : {}),
            inductionAssignedNotifiedAt: reassignmentNeedsInduction ? new Date() : null,
            inductionReminderSentAt: null,
            inductionOverdueAlertedAt: null,
            startedAt: null,
          },
        });
      }

      return { next, reassignmentNeedsInduction };
    });

    const updated = updatedTx.next;
    const reassignmentNeedsInduction = updatedTx.reassignmentNeedsInduction;

    await this.audit.recordPlatform({
      action: AuditAction.ASSIGNMENT_REASSIGNED,
      actorUserId: user.id,
      entityType: 'Assignment',
      entityId: assignmentId,
      metadata: {
        reason,
        note,
        previousVehicleId,
        previousDriverId,
        vehicleId: vehicle.id,
        driverId: driver.id,
        driverChanged,
        tripId: assignment.trip.id,
        safetyReset: driverChanged,
      },
    });

    if (driverChanged && this.inbox) {
      const jobLabel = updated.job?.title || updated.jobId.slice(0, 8);
      const vehicleLabel = updated.vehicle?.registration ?? 'Vehicle';
      const tripId = updated.trip?.id ?? assignment.trip.id;
      const [newDriverUserId, prevDriverUserId] = await Promise.all([
        this.inbox.userIdForDriver(driver.id),
        this.inbox.userIdForDriver(previousDriverId),
      ]);
      if (newDriverUserId) {
        void this.inbox.notifyUsersLocalized({
          userIds: [newDriverUserId],
          type: NotificationType.TRIP_ASSIGNED,
          titleKey: 'trip.assigned.title',
          bodyKey: 'trip.assigned.body',
          vars: { jobTitle: jobLabel, vehicle: vehicleLabel },
          href: `/trips/${tripId}`,
          entityType: 'Trip',
          entityId: tripId,
        });
        if (reassignmentNeedsInduction) {
          const deadlineText = reassignmentNeedsInduction.deadlineAt
            ? reassignmentNeedsInduction.deadlineAt
                .toISOString()
                .slice(0, 16)
                .replace('T', ' ') + ' UTC'
            : 'before pickup';
          void this.inbox.notifyUsers({
            userIds: [newDriverUserId],
            type: NotificationType.INDUCTION_ASSIGNED,
            title: `Site induction required: ${jobLabel}`,
            body: `You have been assigned to this trip. Open your trip screen to complete the site induction by ${deadlineText}.`,
            href: `/trips/${tripId}`,
            entityType: 'Trip',
            entityId: tripId,
          });
        }
      }
      if (prevDriverUserId) {
        void this.inbox.notifyUsersLocalized({
          userIds: [prevDriverUserId],
          type: NotificationType.TRIP_REASSIGNED,
          titleKey: 'trip.reassigned.title',
          bodyKey: 'trip.reassigned.body',
          vars: { jobTitle: jobLabel },
          href: `/trips/${tripId}`,
          entityType: 'Trip',
          entityId: tripId,
        });
      }
    }

    return {
      id: updated.id,
      status: updated.status,
      vehicleId: updated.vehicleId,
      driverId: updated.driverId,
      vehicle: updated.vehicle,
      driver: updated.driver,
      trip: updated.trip
        ? {
            id: updated.trip.id,
            status: driverChanged ? TripStatus.PENDING_GATES : updated.trip.status,
          }
        : null,
      job: updated.job,
      safetyReset: driverChanged,
    };
  }

  async inviteDriver(principal: AuthenticatedPrincipal, input: CarrierDriverInviteInput) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    if (
      company.status === CompanyStatus.SUSPENDED ||
      company.status === CompanyStatus.REJECTED
    ) {
      throw new BadRequestException('Cannot invite drivers while company is suspended or rejected');
    }
    const existing = await this.prisma.user.findUnique({ where: { email: input.email } });
    if (existing) {
      throw new ConflictException('Email already registered');
    }
    const token = this.drivers.createInviteToken();
    const { driverUser, driver } = await this.prisma.$transaction(async (tx) => {
      const driverUser = await tx.user.create({
        data: {
          email: input.email,
          name: input.name,
          phone: input.phone,
          role: PlatformRole.DRIVER,
          status: UserStatus.PENDING,
          companyId: company.id,
        },
      });
      const driver = await tx.driver.create({
        data: {
          userId: driverUser.id,
          companyId: company.id,
          status: DriverStatus.INVITED,
          licenceNo: input.licenceNo,
          operatingScope: (input.operatingScope ?? DriverOperatingScope.BOTH) as DriverOperatingScope,
          inviteTokenHash: token.hash,
          inviteExpiresAt: token.expiresAt,
        },
      });
      return { driverUser, driver };
    });
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_DRIVER_INVITED,
      actorUserId: user.id,
      entityType: 'Driver',
      entityId: driver.id,
      metadata: {
        email: input.email,
        operatingScope: input.operatingScope ?? DriverOperatingScope.BOTH,
      },
    });
    const mail = await this.drivers.sendInviteMail({
      email: input.email,
      name: input.name,
      companyName: company.legalName,
      rawToken: token.raw,
    });
    const onboarding = await this.getOnboarding(principal);
    return {
      ...onboarding,
      invite: {
        driverId: driver.id,
        email: driverUser.email,
        inviteUrl: this.drivers.inviteUrl(token.raw),
        expiresAt: token.expiresAt,
        mailSkipped: mail.skipped === true,
        /** Dev-only when SMTP skipped — never log in production UI permanently */
        debugToken: mail.skipped ? token.raw : undefined,
      },
    };
  }

  async updateDriverScope(
    principal: AuthenticatedPrincipal,
    driverId: string,
    input: CarrierDriverScopeUpdateInput,
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    if (
      company.status === CompanyStatus.SUSPENDED ||
      company.status === CompanyStatus.REJECTED
    ) {
      throw new BadRequestException('Cannot update driver scope while company is suspended or rejected');
    }
    const driver = await this.prisma.driver.findFirst({
      where: { id: driverId, companyId: company.id },
      select: { id: true, operatingScope: true },
    });
    if (!driver) {
      throw new NotFoundException('Driver not found');
    }
    const nextScope = input.operatingScope as DriverOperatingScope;
    if (driver.operatingScope === nextScope) {
      return { id: driver.id, operatingScope: driver.operatingScope };
    }
    const updated = await this.prisma.driver.update({
      where: { id: driver.id },
      data: { operatingScope: nextScope },
      select: { id: true, operatingScope: true },
    });
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_DRIVER_SCOPE_UPDATED,
      actorUserId: user.id,
      entityType: 'Driver',
      entityId: driver.id,
      metadata: {
        previousScope: driver.operatingScope,
        newScope: updated.operatingScope,
      },
    });
    return updated;
  }

  async listDriverInductions(principal: AuthenticatedPrincipal, driverId: string) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    const driver = await this.prisma.driver.findFirst({
      where: { id: driverId, companyId: company.id },
      select: { id: true },
    });
    if (!driver) throw new NotFoundException('Driver not found');
    const items = await this.prisma.driverSiteInduction.findMany({
      where: { driverId: driver.id, companyId: company.id },
      orderBy: { updatedAt: 'desc' },
    });
    return { items };
  }

  async upsertDriverInduction(
    principal: AuthenticatedPrincipal,
    driverId: string,
    input: CarrierDriverInductionUpsertInput,
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    const driver = await this.prisma.driver.findFirst({
      where: { id: driverId, companyId: company.id },
      select: { id: true },
    });
    if (!driver) throw new NotFoundException('Driver not found');
    const normalized = normalizeInductionUrl(input.inductionUrl);
    const trimmedRef = input.reference?.trim() || null;

    const existingByUrl = await this.prisma.driverSiteInduction.findUnique({
      where: {
        driverId_inductionUrlNormalized: {
          driverId: driver.id,
          inductionUrlNormalized: normalized,
        },
      },
      select: { id: true, reference: true },
    });
    if (existingByUrl) {
      throw new ConflictException(
        existingByUrl.reference && trimmedRef && existingByUrl.reference.toLowerCase() === trimmedRef.toLowerCase()
          ? `An induction for this site with card/reference "${trimmedRef}" is already recorded for this driver.`
          : 'A site induction for this URL is already recorded for this driver. Delete the existing entry first to replace it.',
      );
    }

    if (trimmedRef) {
      const existingByRef = await this.prisma.driverSiteInduction.findFirst({
        where: {
          driverId: driver.id,
          reference: { equals: trimmedRef, mode: 'insensitive' },
        },
        select: { id: true, siteLabel: true, inductionUrl: true },
      });
      if (existingByRef) {
        throw new ConflictException(
          `An induction with card/reference "${trimmedRef}" is already recorded for this driver.`,
        );
      }
    }

    const completedAt = input.completedAt ? new Date(input.completedAt) : new Date();
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    const saved = await this.prisma.driverSiteInduction.create({
      data: {
        driverId: driver.id,
        companyId: company.id,
        inductionUrlNormalized: normalized,
        inductionUrl: input.inductionUrl.trim(),
        siteLabel: input.siteLabel?.trim() || null,
        reference: trimmedRef,
        completedAt: Number.isNaN(completedAt.getTime()) ? new Date() : completedAt,
        expiresAt: expiresAt && !Number.isNaN(expiresAt.getTime()) ? expiresAt : null,
      },
    });
    return saved;
  }

  async deleteDriverInduction(
    principal: AuthenticatedPrincipal,
    driverId: string,
    inductionId: string,
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    const rec = await this.prisma.driverSiteInduction.findFirst({
      where: { id: inductionId, driverId, companyId: company.id },
      select: { id: true },
    });
    if (!rec) throw new NotFoundException('Saved induction record not found');
    await this.prisma.driverSiteInduction.delete({ where: { id: rec.id } });
    return { deleted: true, id: rec.id };
  }

  async resendDriverInvite(principal: AuthenticatedPrincipal, input: CarrierDriverResendInput) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    const driver = await this.prisma.driver.findFirst({
      where: { id: input.driverId, companyId: company.id },
      include: { user: true },
    });
    if (!driver) {
      throw new NotFoundException('Driver not found');
    }
    if (driver.inviteAcceptedAt || driver.status !== DriverStatus.INVITED) {
      throw new BadRequestException('Invite already accepted or not in INVITED state');
    }
    const token = this.drivers.createInviteToken();
    await this.prisma.driver.update({
      where: { id: driver.id },
      data: {
        inviteTokenHash: token.hash,
        inviteExpiresAt: token.expiresAt,
      },
    });
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_DRIVER_INVITE_RESENT,
      actorUserId: user.id,
      entityType: 'Driver',
      entityId: driver.id,
      metadata: { email: driver.user.email },
    });
    const mail = await this.drivers.sendInviteMail({
      email: driver.user.email,
      name: driver.user.name ?? driver.user.email,
      companyName: company.legalName,
      rawToken: token.raw,
    });
    return {
      driverId: driver.id,
      email: driver.user.email,
      inviteUrl: this.drivers.inviteUrl(token.raw),
      expiresAt: token.expiresAt,
      mailSkipped: mail.skipped === true,
      debugToken: mail.skipped ? token.raw : undefined,
    };
  }

  async updateCapabilities(principal: AuthenticatedPrincipal, input: CarrierCapabilitiesInput) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    if (
      company.status !== CompanyStatus.DRAFT &&
      company.status !== CompanyStatus.INFO_REQUESTED &&
      company.status !== CompanyStatus.BID_ELIGIBLE &&
      company.status !== CompanyStatus.ACTIVE
    ) {
      throw new BadRequestException('Capabilities cannot be edited in suspended or closed status');
    }
    for (const code of input.serviceRegionCodes) {
      const region = await this.prisma.region.findUnique({ where: { code } });
      if (!region) {
        throw new NotFoundException(`Unknown region ${code}`);
      }
      if ((region as { enabled?: boolean }).enabled === false) {
        throw new BadRequestException({
          message: `Service region ${code} is not currently enabled on the platform`,
          code: 'REGION_NOT_ENABLED',
          state: code,
        });
      }
    }
    if (input.capabilities.includes('DG')) {
      const dgDoc = await this.prisma.complianceDocument.findFirst({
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
        select: { id: true },
      });
      if (!dgDoc) {
        throw new BadRequestException(
          'Upload a dangerous goods licence (DG_LICENCE) before enabling Dangerous goods',
        );
      }
    }
    await this.prisma.company.update({
      where: { id: company.id },
      data: {
        capabilities: input.capabilities,
        serviceRegionCodes: input.serviceRegionCodes,
      },
    });
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_CAPABILITIES_UPDATED,
      actorUserId: user.id,
      entityType: 'Company',
      entityId: company.id,
      metadata: {
        capabilities: input.capabilities,
        serviceRegionCodes: input.serviceRegionCodes,
      },
    });
    return this.getOnboarding(principal);
  }

  /**
   * Latest eligible RWC per ACTIVE vehicle (+ optional company DG_LICENCE) to attach on KYB submit.
   */
  private async collectKybFleetAndCapabilityDocs(
    company: {
      id: string;
      capabilities: string[];
      vehicles: Array<{ id?: string; status: string }>;
    },
    allowedDocStatuses: ComplianceDocStatus[],
  ) {
    const activeVehicleIds = company.vehicles
      .filter((v) => v.status === 'ACTIVE' && v.id)
      .map((v) => v.id!);
    if (activeVehicleIds.length < 1) {
      throw new BadRequestException('Add at least one ACTIVE vehicle before submit');
    }

    const rwcRows = await this.prisma.complianceDocument.findMany({
      where: {
        companyId: company.id,
        docType: ComplianceDocType.RWC,
        vehicleId: { in: activeVehicleIds },
        status: { in: allowedDocStatuses },
      },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, vehicleId: true },
    });
    const latestRwcByVehicle = new Map<string, string>();
    for (const row of rwcRows) {
      if (row.vehicleId && !latestRwcByVehicle.has(row.vehicleId)) {
        latestRwcByVehicle.set(row.vehicleId, row.id);
      }
    }
    const missingRwc = activeVehicleIds.filter((id) => !latestRwcByVehicle.has(id));
    if (missingRwc.length > 0) {
      throw new BadRequestException(
        'Each ACTIVE vehicle must have a roadworthy certificate (RWC) uploaded for that vehicle',
      );
    }

    const attachIds = [...latestRwcByVehicle.values()];
    if (company.capabilities.includes('DG')) {
      const dg = await this.prisma.complianceDocument.findFirst({
        where: {
          companyId: company.id,
          docType: ComplianceDocType.DG_LICENCE,
          status: { in: allowedDocStatuses },
        },
        orderBy: { updatedAt: 'desc' },
        select: { id: true },
      });
      if (!dg) {
        throw new BadRequestException(
          'Missing required doc: DG_LICENCE (required when Dangerous goods capability is set)',
        );
      }
      attachIds.push(dg.id);
    }

    const orphanDriverDocs =
      (await this.prisma.complianceDocument.findMany({
        where: {
          companyId: company.id,
          driverId: { not: null },
          caseId: null,
          status: { in: allowedDocStatuses },
        },
        orderBy: { updatedAt: 'desc' },
        select: { id: true },
      })) ?? [];
    for (const d of orphanDriverDocs) {
      if (!attachIds.includes(d.id)) {
        attachIds.push(d.id);
      }
    }

    return attachIds;
  }

  async submitVerification(
    principal: AuthenticatedPrincipal,
    input: CarrierSubmitVerificationInput,
  ) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const company = user.company!;
    if (!company.abn) {
      throw new BadRequestException('ABN required before submit');
    }
    if (!company.stripeConnectPayoutsEnabled) {
      throw new BadRequestException('Complete Stripe Connect before submit');
    }
    const hasVehicle = company.vehicles.some(
      (v) => v.status === VehicleStatus.ACTIVE || v.status === VehicleStatus.PENDING_REVIEW,
    );
    const hasRwc = this.activeVehiclesHaveRwc(company);
    const hasDriver = company.drivers.some(
      (d) =>
        d.status === DriverStatus.ACTIVE ||
        d.status === DriverStatus.INVITED ||
        d.status === DriverStatus.PENDING_REVIEW,
    );
    if (!hasVehicle || !hasRwc || !hasDriver) {
      throw new BadRequestException(
        'Add at least one vehicle (each with a vehicle RWC) and at least one driver before submit',
      );
    }
    if (company.serviceRegionCodes.length < 1) {
      throw new BadRequestException('Set service regions before submit');
    }

    const open = await this.prisma.complianceCase.findFirst({
      where: {
        companyId: company.id,
        caseType: ComplianceCaseType.CARRIER_KYB,
        status: {
          in: [
            ComplianceCaseStatus.OPEN,
            ComplianceCaseStatus.INFO_REQUESTED,
            ComplianceCaseStatus.ESCALATED,
          ],
        },
      },
    });
    if (open && open.status !== ComplianceCaseStatus.INFO_REQUESTED) {
      throw new BadRequestException('An open compliance case already exists');
    }

    // First submit: UPLOADED only. Info-requested resubmit: keep prior UNDER_REVIEW
    // docs and/or replace with newly UPLOADED files.
    const isInfoResubmit =
      company.status === CompanyStatus.INFO_REQUESTED ||
      open?.status === ComplianceCaseStatus.INFO_REQUESTED;
    const allowedDocStatuses = isInfoResubmit
      ? [ComplianceDocStatus.UPLOADED, ComplianceDocStatus.UNDER_REVIEW]
      : [ComplianceDocStatus.UPLOADED];

    const docs = await this.prisma.complianceDocument.findMany({
      where: {
        id: { in: input.documentIds },
        companyId: company.id,
        status: { in: allowedDocStatuses },
      },
    });
    if (docs.length !== input.documentIds.length) {
      throw new BadRequestException(
        isInfoResubmit
          ? 'Documents must be uploaded (or previously submitted) for this company'
          : 'All documents must be uploaded for this company',
      );
    }
    const types = new Set(docs.map((d) => d.docType));
    for (const required of [
      ComplianceDocType.PUBLIC_LIABILITY,
      ComplianceDocType.CARGO_INSURANCE,
    ]) {
      if (!types.has(required)) {
        throw new BadRequestException(`Missing required doc: ${required}`);
      }
    }

    const fleetAndCapDocIds = await this.collectKybFleetAndCapabilityDocs(
      company,
      allowedDocStatuses,
    );
    const allDocumentIds = [...new Set([...input.documentIds, ...fleetAndCapDocIds])];

    const created = await this.prisma.$transaction(async (tx) => {
      let complianceCase = open;
      if (complianceCase?.status === ComplianceCaseStatus.INFO_REQUESTED) {
        complianceCase = await tx.complianceCase.update({
          where: { id: complianceCase.id },
          data: {
            status: ComplianceCaseStatus.OPEN,
            caseType: ComplianceCaseType.CARRIER_KYB,
            decisionNote: null,
            submittedByUserId: user.id,
          },
        });
      } else {
        complianceCase = await tx.complianceCase.create({
          data: {
            companyId: company.id,
            caseType: ComplianceCaseType.CARRIER_KYB,
            status: ComplianceCaseStatus.OPEN,
            regionId: company.homeRegionId,
            submittedByUserId: user.id,
          },
        });
      }
      await tx.complianceDocument.updateMany({
        where: { id: { in: allDocumentIds } },
        data: { caseId: complianceCase.id, status: ComplianceDocStatus.UNDER_REVIEW },
      });
      await tx.company.update({
        where: { id: company.id },
        data: { status: CompanyStatus.PENDING_REVIEW },
      });
      return complianceCase;
    });

    await this.audit.recordPlatform({
      action: AuditAction.COMPLIANCE_SUBMITTED,
      actorUserId: user.id,
      entityType: 'ComplianceCase',
      entityId: created.id,
      metadata: { caseType: 'CARRIER_KYB', documentIds: allDocumentIds },
    });

    if (this.inbox) {
      const legalName = company.legalName || 'Carrier';
      const regionId = created.regionId ?? company.homeRegionId;
      void this.inbox.notifyComplianceCaseToOps({
        caseId: created.id,
        regionId,
        type: isInfoResubmit
          ? NotificationType.COMPLIANCE_CASE_RESUBMITTED
          : NotificationType.COMPLIANCE_CASE_OPENED,
        title: isInfoResubmit
          ? `Compliance resubmitted: ${legalName}`
          : `Compliance review: ${legalName}`,
        body: isInfoResubmit
          ? 'Carrier re-submitted documents after info requested.'
          : 'Carrier KYB submitted for Ops review.',
      });
    }

    return this.getOnboarding(principal);
  }

  async getBidEligibility(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireCarrier(principal);
    const goNoGo = this.goNoGo(user.company!);
    return {
      canBid: goNoGo.canBid,
      goNoGo,
      companyStatus: user.company!.status,
    };
  }
}
