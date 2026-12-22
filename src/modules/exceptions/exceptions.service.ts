import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AssignmentStatus,
  DriverStatus,
  JobStatus,
  NotificationType,
  PlatformRole,
  ProposalStatus,
  TripExceptionKind,
  TripExceptionPhase,
  TripExceptionStatus,
  TripStatus,
  UserStatus,
  VehicleStatus,
} from '@prisma/client';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import type { AppEnv } from '../../config/env.validation';
import {
  AdminRole,
  AuditAction,
  type TripExceptionContinueInput,
  type TripExceptionEscalateInput,
  type TripExceptionOpenInput,
  type TripExceptionReassignInput,
  type TripExceptionReleaseInput,
} from '../../shared/types';
import {
  evaluateDriverLicenceFields,
  hasUsableDriverLicenceDocument,
  hasUsableVehicleRwcDocument,
} from '../jobs/assignment-gates';
import {
  isVehicleClassAdequate,
  loadVehicleClassMaps,
  vehicleClassRank,
} from '../jobs/job-pricing.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CarrierService } from '../carrier/carrier.service';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  collectPickupContactEmails,
  collectReceiverEmails,
} from '../notifications/receiver-email.util';
import { PaymentsService } from '../payments/payments.service';
import {
  buildBrandedPdf,
  formatPdfAuDateTime,
  loadCloxLogoBuffer,
} from '../trips/branded-pdf.util';
import { writeTripArtifact } from '../trips/pod-artifacts.util';

export type RescueCandidate = {
  vehicleId: string;
  driverId: string;
  score: number;
  classScore: number;
  proximityScore: number;
  vehicle: {
    id: string;
    registration: string | null;
    vehicleClass: string | null;
  };
  driver: {
    id: string;
    name: string | null;
    email: string | null;
    licenceClass: string | null;
  };
  reasons: string[];
};

const OPEN_STATUSES: TripExceptionStatus[] = [
  TripExceptionStatus.OPEN,
  TripExceptionStatus.AWAITING_CARRIER,
  TripExceptionStatus.AWAITING_SENDER_APPROVAL,
  TripExceptionStatus.REASSIGN_IN_PROGRESS,
  TripExceptionStatus.ESCALATED,
];

const PRE_TRIP_STATUSES: TripStatus[] = [TripStatus.PENDING_GATES];

/** What must change when proposing a replacement crew, by exception kind. */
export function replacementRequirements(kind: TripExceptionKind): {
  mustReplaceVehicle: boolean;
  mustReplaceDriver: boolean;
  /** TRAFFIC/OTHER: keep same pair forbidden, but either asset alone may stay. */
  mustChangeAtLeastOne: boolean;
} {
  switch (kind) {
    case TripExceptionKind.VEHICLE_BREAKDOWN:
      return {
        mustReplaceVehicle: true,
        mustReplaceDriver: false,
        mustChangeAtLeastOne: false,
      };
    case TripExceptionKind.DRIVER_UNAVAILABLE:
      return {
        mustReplaceVehicle: false,
        mustReplaceDriver: true,
        mustChangeAtLeastOne: false,
      };
    case TripExceptionKind.ACCIDENT:
      return {
        mustReplaceVehicle: true,
        mustReplaceDriver: true,
        mustChangeAtLeastOne: false,
      };
    default:
      return {
        mustReplaceVehicle: false,
        mustReplaceDriver: false,
        mustChangeAtLeastOne: true,
      };
  }
}

@Injectable()
export class ExceptionsService {
  private readonly logger = new Logger(ExceptionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    @Optional() @Inject(InAppNotificationsService) private readonly inbox: InAppNotificationsService | null,
    private readonly carrier: CarrierService,
    private readonly payments: PaymentsService,
    private readonly config: ConfigService<AppEnv, true>,
  ) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  private mapException(row: {
    id: string;
    jobId: string;
    assignmentId: string;
    tripId: string | null;
    companyId: string;
    reportedByUserId: string;
    kind: TripExceptionKind;
    phase: TripExceptionPhase;
    status: TripExceptionStatus;
    reasonCode: string | null;
    note: string | null;
    gpsLat: number | null;
    gpsLng: number | null;
    photoDocumentId: string | null;
    breakdownPdfStorageKey?: string | null;
    proposedVehicleId?: string | null;
    proposedDriverId?: string | null;
    proposedAt?: Date | null;
    proposedByUserId?: string | null;
    openedAt: Date;
    escalatedAt: Date | null;
    resolvedAt: Date | null;
    resolutionNote: string | null;
    job?: {
      id: string;
      title: string | null;
      rescueDiscountPercent?: number | null;
      rescueCarrierBonusPercent?: number | null;
      marketplacePriority?: boolean;
    } | null;
    assignment?: {
      vehicle?: { id: string; registration: string | null; vehicleClass: string | null } | null;
      driver?: {
        id: string;
        user?: { email: string; name: string | null } | null;
      } | null;
    } | null;
    proposedVehicle?: {
      id: string;
      registration: string | null;
      label: string | null;
      vehicleClass: string | null;
    } | null;
    proposedDriver?: {
      id: string;
      user?: { email: string; name: string | null } | null;
    } | null;
    trip?: { id: string; status: TripStatus } | null;
  }) {
    return {
      id: row.id,
      jobId: row.jobId,
      assignmentId: row.assignmentId,
      tripId: row.tripId,
      tripStatus: row.trip?.status ?? null,
      companyId: row.companyId,
      reportedByUserId: row.reportedByUserId,
      kind: row.kind,
      phase: row.phase,
      status: row.status,
      reasonCode: row.reasonCode,
      note: row.note,
      gpsLat: row.gpsLat,
      gpsLng: row.gpsLng,
      photoDocumentId: row.photoDocumentId,
      breakdownPdfStorageKey: row.breakdownPdfStorageKey ?? null,
      proposedVehicleId: row.proposedVehicleId ?? null,
      proposedDriverId: row.proposedDriverId ?? null,
      proposedAt: row.proposedAt ?? null,
      proposedByUserId: row.proposedByUserId ?? null,
      openedAt: row.openedAt,
      escalatedAt: row.escalatedAt,
      resolvedAt: row.resolvedAt,
      resolutionNote: row.resolutionNote,
      job: row.job
        ? {
            id: row.job.id,
            title: row.job.title,
            rescueDiscountPercent: row.job.rescueDiscountPercent ?? null,
            rescueCarrierBonusPercent: row.job.rescueCarrierBonusPercent ?? null,
            marketplacePriority: row.job.marketplacePriority ?? false,
          }
        : null,
      vehicle: row.assignment?.vehicle ?? null,
      driver: row.assignment?.driver
        ? {
            id: row.assignment.driver.id,
            email: row.assignment.driver.user?.email ?? null,
            name: row.assignment.driver.user?.name ?? null,
          }
        : null,
      proposedVehicle: row.proposedVehicle
        ? {
            id: row.proposedVehicle.id,
            registration: row.proposedVehicle.registration,
            label: row.proposedVehicle.label,
            vehicleClass: row.proposedVehicle.vehicleClass,
          }
        : null,
      proposedDriver: row.proposedDriver
        ? {
            id: row.proposedDriver.id,
            email: row.proposedDriver.user?.email ?? null,
            name: row.proposedDriver.user?.name ?? null,
          }
        : null,
    };
  }

  private detailInclude() {
    return {
      job: {
        select: {
          id: true,
          title: true,
          rescueDiscountPercent: true,
          rescueCarrierBonusPercent: true,
          marketplacePriority: true,
        },
      },
      trip: {
        select: { id: true, status: true },
      },
      assignment: {
        select: {
          vehicle: {
            select: { id: true, registration: true, vehicleClass: true },
          },
          driver: {
            select: {
              id: true,
              user: { select: { email: true, name: true } },
            },
          },
        },
      },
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
    };
  }

  async open(principal: AuthenticatedPrincipal, input: TripExceptionOpenInput) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'DRIVER') {
      throw new ForbiddenException('Driver required');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: { driver: true },
    });
    if (!user?.driver) throw new ForbiddenException('Driver profile required');

    const trip = await this.prisma.trip.findFirst({
      where: { id: input.tripId, assignment: { driverId: user.driver.id } },
      include: {
        stopProgress: {
          select: { jobStopId: true, podStatus: true, exitedAt: true },
        },
        assignment: {
          include: {
            vehicle: { select: { registration: true, label: true } },
            carrierCompany: {
              select: {
                id: true,
                email: true,
                legalName: true,
                users: {
                  where: {
                    role: 'TRANSPORT_COMPANY',
                    status: { in: [UserStatus.ACTIVE, UserStatus.PENDING] },
                  },
                  select: { id: true, email: true },
                  take: 10,
                },
              },
            },
          },
        },
        job: {
          select: {
            id: true,
            title: true,
            senderCompanyId: true,
            originRegionId: true,
            receiverEmail: true,
            receiverAltEmail: true,
            stops: {
              select: {
                id: true,
                stopType: true,
                receiverEmail: true,
                pickupContactEmail: true,
              },
            },
            senderCompany: {
              select: {
                email: true,
                users: {
                  where: {
                    role: 'SENDER',
                    status: { in: [UserStatus.ACTIVE, UserStatus.PENDING] },
                  },
                  select: { id: true, email: true },
                  take: 5,
                },
              },
            },
          },
        },
      },
    });
    if (!trip) throw new NotFoundException('Trip not found');
    if (
      trip.status === TripStatus.COMPLETED ||
      trip.status === TripStatus.CANCELLED
    ) {
      throw new BadRequestException('Cannot open an exception on a finished trip');
    }
    if (trip.assignment.status !== AssignmentStatus.LOCKED) {
      throw new BadRequestException('Assignment must be locked (paid) to open an exception');
    }

    const existing = await this.prisma.tripException.findFirst({
      where: {
        assignmentId: trip.assignmentId,
        status: { in: OPEN_STATUSES },
      },
    });
    if (existing) {
      throw new BadRequestException({
        message: 'An open exception already exists for this assignment',
        code: 'EXCEPTION_ALREADY_OPEN',
        exceptionId: existing.id,
      });
    }

    const phase = PRE_TRIP_STATUSES.includes(trip.status)
      ? TripExceptionPhase.PRE_TRIP
      : TripExceptionPhase.MID_TRIP;
    const forceOffline = input.kind === TripExceptionKind.DRIVER_UNAVAILABLE;
    const setBreakdown = phase === TripExceptionPhase.MID_TRIP;

    if (input.photoDocumentId) {
      const doc = await this.prisma.complianceDocument.findFirst({
        where: {
          id: input.photoDocumentId,
          driverId: user.driver.id,
        },
        select: { id: true, status: true },
      });
      if (!doc) {
        throw new BadRequestException({
          message: 'photoDocumentId not found for this driver',
          code: 'PHOTO_NOT_FOUND',
        });
      }
    } else if (input.kind === TripExceptionKind.VEHICLE_BREAKDOWN) {
      throw new BadRequestException({
        message: 'Photo evidence is required for vehicle breakdown',
        code: 'PHOTO_REQUIRED',
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      if (setBreakdown) {
        await tx.trip.update({
          where: { id: trip.id },
          data: { status: TripStatus.BREAKDOWN },
        });
      }
      if (forceOffline) {
        // Force offline for matching (not assignable). Keep session so driver can see confirmation in-app.
        await tx.driver.update({
          where: { id: user.driver!.id },
          data: {
            status: DriverStatus.SUSPENDED,
            disabledAt: new Date(),
            disabledReason: `UNAVAILABLE_${input.reasonCode ?? input.kind}`,
            disabledNote: input.note,
          },
        });
      }

      return tx.tripException.create({
        data: {
          jobId: trip.jobId,
          assignmentId: trip.assignmentId,
          tripId: trip.id,
          companyId: trip.assignment.carrierCompanyId,
          reportedByUserId: user.id,
          kind: input.kind as TripExceptionKind,
          phase,
          status: TripExceptionStatus.AWAITING_CARRIER,
          reasonCode: input.reasonCode?.trim() || null,
          note: input.note.trim(),
          gpsLat: input.gpsLat ?? null,
          gpsLng: input.gpsLng ?? null,
          photoDocumentId: input.photoDocumentId ?? null,
        },
        include: this.detailInclude(),
      });
    });

    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_OPENED,
      actorUserId: user.id,
      entityType: 'TripException',
      entityId: created.id,
      metadata: {
        kind: created.kind,
        phase: created.phase,
        tripId: trip.id,
        forceOffline,
        setBreakdown,
      },
    });

    if (forceOffline && user.driver?.id) {
      await this.applyDriverReliabilityDelta(user.driver.id, created.id, user.id);
    }
    if (setBreakdown && trip.assignment?.carrierCompanyId) {
      const settings = await this.prisma.platformSettings.upsert({
        where: { id: 'default' },
        create: { id: 'default' },
        update: {},
      });
      const breakdownDelta = Math.max(1, Math.round(settings.carrierMarketplaceReleaseScoreDelta / 2));
      await this.applyCarrierReliabilityDelta(
        trip.assignment.carrierCompanyId,
        created.id,
        breakdownDelta,
        user.id,
        undefined,
        'VEHICLE_BREAKDOWN',
      );
    }

    const carrierEmails = [
      ...trip.assignment.carrierCompany.users.map((u) => u.email),
      ...(trip.assignment.carrierCompany.email
        ? [trip.assignment.carrierCompany.email]
        : []),
    ];
    const senderEmail =
      trip.job.senderCompany.users[0]?.email ??
      trip.job.senderCompany.email ??
      null;
    const completedStopIds = new Set(
      (trip.stopProgress ?? [])
        .filter((sp) => sp.podStatus === 'FINALIZED')
        .map((sp) => sp.jobStopId),
    );
    const completedPickupStopIds = new Set(
      (trip.stopProgress ?? [])
        .filter((sp) => Boolean((sp as { exitedAt?: Date | null }).exitedAt))
        .map((sp) => sp.jobStopId),
    );
    const receiverEmails = collectReceiverEmails(trip.job, undefined, {
      completedStopIds,
    });
    const pickupContactEmails = collectPickupContactEmails(trip.job, {
      completedStopIds: completedPickupStopIds,
    });

    // Async email notification & PDF breakdown generation
    try {
      await this.generateBreakdownPdf({
        exception: created,
        actorUserId: user.id,
        driverEmail: user.email,
        driverName: user.name ?? user.email,
        carrierLegalName: trip.assignment.carrierCompany.legalName,
        vehicleRegistration: trip.assignment.vehicle?.registration ?? null,
        jobTitle: trip.job.title,
        jobRefCode: (trip.job as { refCode?: string | null }).refCode ?? null,
        carrierEmails,
        senderEmail,
      });
    } catch (err) {
      this.logger.warn(`Trip exception PDF generation failed for ${created.id}: ${err}`);
    }

    void (async () => {
      try {
        const notifyResult = await this.notifications.notifyTripExceptionOpened({
          driverEmail: user.email,
          carrierEmails,
          senderEmail,
          receiverEmails,
          pickupContactEmails,
          jobTitle: trip.job.title ?? '',
          jobId: trip.job.id,
          kind: created.kind,
          phase: created.phase,
          reasonCode: created.reasonCode,
          note: created.note ?? input.note,
          exceptionId: created.id,
        });

        await this.audit.recordPlatform({
          action: AuditAction.EXCEPTION_NOTIFIED,
          actorUserId: user.id,
          entityType: 'TripException',
          entityId: created.id,
          metadata: {
            carrierCount: carrierEmails.length,
            senderNotified: Boolean(senderEmail),
            receiverCount:
              created.phase === TripExceptionPhase.MID_TRIP
                ? receiverEmails.length
                : 0,
            notify: notifyResult,
          },
        });
      } catch (err) {
        this.logger.warn(`Trip exception email notify failed for ${created.id}: ${err}`);
      }
    })();

    // In-app notifications for carrier, sender, and Ops admin
    if (this.inbox) {
      void (async () => {
        try {
          const carrierCompanyId =
            created.companyId || trip.assignment.carrierCompany.id;
          const directCarrierUserIds =
            trip.assignment.carrierCompany.users?.map((u) => u.id) ?? [];
          const queryCarrierUserIds = await this.inbox!.userIdsForCompanies({
            companyIds: [carrierCompanyId],
            roles: [PlatformRole.TRANSPORT_COMPANY],
          });
          const carrierUserIds = [
            ...new Set(
              [...directCarrierUserIds, ...queryCarrierUserIds].filter(
                (id): id is string => Boolean(id),
              ),
            ),
          ];

          if (carrierUserIds.length > 0) {
            const kindLabel = created.kind.toLowerCase().replace(/_/g, ' ');
            await this.inbox!.notifyUsersLocalized({
              userIds: carrierUserIds,
              type: NotificationType.TRIP_EXCEPTION,
              titleKey:
                created.kind === TripExceptionKind.VEHICLE_BREAKDOWN
                  ? 'exception.reported.carrier.title'
                  : 'exception.reported.carrier.titleGeneric',
              bodyKey: 'exception.reported.carrier.body',
              vars: {
                kind: created.kind,
                kindLabel,
                vehicle: trip.assignment.vehicle?.registration ?? 'Truck',
                jobTitle: trip.job.title ?? 'job',
              },
              href: `/carrier/exceptions/${created.id}`,
              entityType: 'TripException',
              entityId: created.id,
            });
            this.logger.log(
              `Trip exception ${created.id}: in-app notified ${carrierUserIds.length} carrier user(s)`,
            );
          }

          const senderCompanyId = trip.job.senderCompanyId;
          if (senderCompanyId) {
            const directSenderUserIds =
              trip.job.senderCompany?.users?.map((u) => u.id) ?? [];
            const querySenderUserIds = await this.inbox!.userIdsForCompanies({
              companyIds: [senderCompanyId],
              roles: [PlatformRole.SENDER],
            });
            const senderUserIds = [
              ...new Set(
                [...directSenderUserIds, ...querySenderUserIds].filter(
                  (id): id is string => Boolean(id),
                ),
              ),
            ];

            if (senderUserIds.length > 0) {
              await this.inbox!.notifyUsersLocalized({
                userIds: senderUserIds,
                type: NotificationType.TRIP_EXCEPTION,
                titleKey: 'exception.reported.sender.title',
                bodyKey: 'exception.reported.sender.body',
                vars: {
                  jobTitle: trip.job.title ?? 'your shipment',
                },
                href: `/jobs/${trip.job.id}`,
                entityType: 'TripException',
                entityId: created.id,
              });
            }
          }

          if (trip.job.originRegionId) {
            const adminUserIds =
              await this.inbox!.adminIdsSuperAndStateForRegion(
                trip.job.originRegionId,
              );
            if (adminUserIds.length > 0) {
              await this.inbox!.notifyAdminsLocalized({
                adminUserIds,
                type: NotificationType.TRIP_EXCEPTION,
                titleKey: 'exception.reported.admin.title',
                bodyKey: 'exception.reported.admin.body',
                vars: {
                  kind: created.kind,
                  jobTitle: trip.job.title ?? trip.job.id,
                  carrier: trip.assignment.carrierCompany.legalName,
                },
                href: '/ops/exceptions',
                entityType: 'TripException',
                entityId: created.id,
                regionId: trip.job.originRegionId,
              });
            }
          }
        } catch (err) {
          this.logger.warn(
            `Trip exception in-app notify failed for ${created.id}: ${err}`,
          );
        }
      })();
    }

    let autoReassigned = false;
    let exceptionRow = this.mapException(created);
    if (phase === TripExceptionPhase.PRE_TRIP) {
      try {
        const rescue = await this.buildRescueCandidates({
          companyId: created.companyId,
          assignmentId: created.assignmentId,
          jobId: created.jobId,
          kind: created.kind,
          gpsLat: created.gpsLat,
          gpsLng: created.gpsLng,
        });
        if (rescue.unambiguous && rescue.recommended) {
          const carrierUser = await this.prisma.user.findFirst({
            where: {
              companyId: created.companyId,
              role: 'TRANSPORT_COMPANY',
              status: { in: [UserStatus.ACTIVE, UserStatus.PENDING] },
            },
            select: { id: true, email: true },
          });
          if (carrierUser) {
            const auto = await this.reassign(
              {
                id: carrierUser.id,
                email: carrierUser.email,
                role: 'TRANSPORT_COMPANY',
                kind: 'user',
                regionCodes: [],
                territoryCodes: [],
              },
              created.id,
              {
                vehicleId: rescue.recommended.vehicleId,
                driverId: rescue.recommended.driverId,
                note: 'Auto-proposed: single eligible crew',
              },
            );
            exceptionRow = auto.exception;
            autoReassigned = true; // proposed → AWAITING_SENDER_APPROVAL
          }
        }
      } catch {
        // Leave open for carrier confirm — never fail the driver report.
      }
    }

    return {
      ...exceptionRow,
      forceOffline,
      tripStatus: setBreakdown ? TripStatus.BREAKDOWN : trip.status,
      autoReassigned,
      notified: {
        carrier: carrierEmails.length > 0,
        sender: Boolean(senderEmail),
        driver: true,
      },
    };
  }

  async listForCarrier(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'TRANSPORT_COMPANY') {
      throw new ForbiddenException('Carrier required');
    }
    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new NotFoundException('Carrier company not found');

    const rows = await this.prisma.tripException.findMany({
      where: { companyId: user.companyId },
      include: this.detailInclude(),
      orderBy: { openedAt: 'desc' },
      take: 50,
    });
    const settings = await this.prisma.platformSettings.upsert({
      where: { id: 'default' },
      create: { id: 'default' },
      update: {},
    });
    return {
      items: rows.map((r) => this.mapException(r)),
      marketplaceRelistSlaMs: settings.marketplaceRelistSlaMs,
    };
  }

  async getForPrincipal(principal: AuthenticatedPrincipal, id: string) {
    this.ensureDatabase();
    const row = await this.prisma.tripException.findUnique({
      where: { id },
      include: this.detailInclude(),
    });
    if (!row) throw new NotFoundException('Exception not found');

    if (principal.kind === 'user' && principal.role === 'TRANSPORT_COMPANY') {
      const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
      if (!user?.companyId || user.companyId !== row.companyId) {
        throw new ForbiddenException();
      }
    } else if (principal.kind === 'user' && principal.role === 'SENDER') {
      const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
      const job = await this.prisma.job.findUnique({
        where: { id: row.jobId },
        select: { senderCompanyId: true },
      });
      if (!user?.companyId || !job || user.companyId !== job.senderCompanyId) {
        throw new ForbiddenException();
      }
    } else if (principal.kind === 'user' && principal.role === 'DRIVER') {
      if (row.reportedByUserId !== principal.id) {
        const driver = await this.prisma.driver.findUnique({
          where: { userId: principal.id },
        });
        const assignment = await this.prisma.assignment.findUnique({
          where: { id: row.assignmentId },
          select: { driverId: true },
        });
        if (!driver || assignment?.driverId !== driver.id) {
          throw new ForbiddenException();
        }
      }
    } else if (principal.kind !== 'admin') {
      throw new ForbiddenException();
    }

    const settings = await this.prisma.platformSettings.upsert({
      where: { id: 'default' },
      create: { id: 'default' },
      update: {},
    });
    return {
      ...this.mapException(row),
      marketplaceRelistSlaMs: settings.marketplaceRelistSlaMs,
    };
  }

  /**
   * Carrier proposes replacement crew — does NOT swap assignment until sender approves.
   * Re-propose while AWAITING_SENDER_APPROVAL overwrites the pending proposal.
   */
  async reassign(
    principal: AuthenticatedPrincipal,
    id: string,
    input: TripExceptionReassignInput,
  ) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'TRANSPORT_COMPANY') {
      throw new ForbiddenException('Carrier required');
    }

    const row = await this.prisma.tripException.findUnique({
      where: { id },
      include: {
        job: {
          select: {
            id: true,
            title: true,
            senderCompanyId: true,
            receiverEmail: true,
            senderCompany: {
              select: {
                id: true,
                email: true,
                users: {
                  where: {
                    role: 'SENDER',
                    status: { in: [UserStatus.ACTIVE, UserStatus.PENDING] },
                  },
                  select: { id: true, email: true },
                  take: 10,
                },
              },
            },
          },
        },
        assignment: {
          select: {
            vehicleId: true,
            driverId: true,
            carrierCompany: {
              select: {
                id: true,
                email: true,
                users: {
                  where: {
                    role: 'TRANSPORT_COMPANY',
                    status: { in: [UserStatus.ACTIVE, UserStatus.PENDING] },
                  },
                  select: { id: true, email: true },
                  take: 10,
                },
              },
            },
          },
        },
      },
    });
    if (!row) throw new NotFoundException('Exception not found');

    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId || user.companyId !== row.companyId) {
      throw new ForbiddenException();
    }
    const canPropose =
      OPEN_STATUSES.includes(row.status) ||
      row.status === TripExceptionStatus.AWAITING_SENDER_APPROVAL;
    if (!canPropose) {
      throw new BadRequestException('Exception is already resolved');
    }

    const requirements = replacementRequirements(row.kind);
    const sameVehicle =
      Boolean(row.assignment.vehicleId) && input.vehicleId === row.assignment.vehicleId;
    const sameDriver =
      Boolean(row.assignment.driverId) && input.driverId === row.assignment.driverId;

    if (requirements.mustReplaceVehicle && sameVehicle) {
      throw new BadRequestException({
        message: 'Vehicle breakdown requires a different vehicle',
        code: 'REPLACEMENT_SAME_VEHICLE',
      });
    }
    if (requirements.mustReplaceDriver && sameDriver) {
      throw new BadRequestException({
        message: 'Driver unavailable requires a different driver',
        code: 'REPLACEMENT_SAME_DRIVER',
      });
    }
    if (requirements.mustChangeAtLeastOne && sameVehicle && sameDriver) {
      throw new BadRequestException({
        message: 'Choose a different vehicle or driver than the current crew',
        code: 'REPLACEMENT_SAME_CREW',
      });
    }

    const vehicle = await this.prisma.vehicle.findFirst({
      where: {
        id: input.vehicleId,
        companyId: row.companyId,
        status: VehicleStatus.ACTIVE,
      },
      select: { id: true, registration: true, label: true, vehicleClass: true },
    });
    if (!vehicle) {
      throw new BadRequestException({
        message: 'Active vehicle required',
        code: 'VEHICLE_NOT_ACTIVE',
      });
    }
    const driver = await this.prisma.driver.findFirst({
      where: {
        id: input.driverId,
        companyId: row.companyId,
        status: DriverStatus.ACTIVE,
      },
      include: { user: { select: { email: true, name: true } } },
    });
    if (!driver) {
      throw new BadRequestException({
        message: 'Active driver required',
        code: 'DRIVER_NOT_ACTIVE',
      });
    }

    const licenceCheck = evaluateDriverLicenceFields(
      {
        id: driver.id,
        status: driver.status,
        licenceClass: driver.licenceClass,
        licenceExpiry: driver.licenceExpiry,
        nhvrAcknowledgedAt: driver.nhvrAcknowledgedAt,
      },
      vehicle.vehicleClass,
    );
    if (!licenceCheck.ok) {
      throw new BadRequestException({
        message: `Replacement driver licence is not eligible for ${vehicle.vehicleClass ?? 'this vehicle'}: ${licenceCheck.message}`,
        code: licenceCheck.code ?? 'DRIVER_LICENCE_INCOMPATIBLE',
      });
    }

    const proposed = await this.prisma.tripException.update({
      where: { id },
      data: {
        status: TripExceptionStatus.AWAITING_SENDER_APPROVAL,
        proposedVehicleId: input.vehicleId,
        proposedDriverId: input.driverId,
        proposedAt: new Date(),
        proposedByUserId: principal.id,
        resolutionNote: input.note?.trim() || null,
      },
      include: this.detailInclude(),
    });

    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_REPLACEMENT_PROPOSED,
      actorUserId: principal.id,
      entityType: 'TripException',
      entityId: id,
      metadata: {
        vehicleId: input.vehicleId,
        driverId: input.driverId,
        note: input.note?.trim() || null,
      },
    });

    const carrierEmails = [
      ...row.assignment.carrierCompany.users.map((u) => u.email),
      ...(row.assignment.carrierCompany.email
        ? [row.assignment.carrierCompany.email]
        : []),
    ];
    const senderEmail =
      row.job.senderCompany.users[0]?.email ??
      row.job.senderCompany.email ??
      null;

    const vehicleLabel =
      vehicle.registration ?? vehicle.label ?? input.vehicleId.slice(0, 8);
    const driverName =
      driver.user.name ?? driver.user.email ?? input.driverId.slice(0, 8);

    const emailTargets = [
      ...carrierEmails,
      ...(senderEmail ? [senderEmail] : []),
    ].map((e) => e.toLowerCase());
    const localeRows =
      emailTargets.length > 0
        ? await this.prisma.user.findMany({
            where: { email: { in: emailTargets } },
            select: { email: true, locale: true },
          })
        : [];
    const localeByEmail: Record<string, string> = {};
    for (const u of localeRows) {
      localeByEmail[u.email.toLowerCase()] = u.locale;
    }

    await this.notifications.notifyTripExceptionReplacementProposed({
      carrierEmails,
      senderEmail,
      jobTitle: row.job.title ?? '',
      jobId: row.job.id,
      vehicleLabel,
      driverName,
      exceptionId: id,
      note: input.note?.trim() || null,
      localeByEmail,
    });

    if (this.inbox) {
      try {
        const senderCompanyId =
          row.job.senderCompanyId ?? row.job.senderCompany?.id ?? null;
        const directSenderUserIds =
          row.job.senderCompany?.users?.map((u) => u.id) ?? [];
        const querySenderUserIds =
          senderCompanyId && this.inbox.userIdsForCompanies
            ? await this.inbox.userIdsForCompanies({
                companyIds: [senderCompanyId],
                roles: [PlatformRole.SENDER],
              })
            : [];
        const senderUserIds = [
          ...new Set(
            [...directSenderUserIds, ...querySenderUserIds].filter(
              (uid): uid is string => Boolean(uid),
            ),
          ),
        ];

        if (senderUserIds.length > 0) {
          await this.inbox.notifyUsersLocalized({
            userIds: senderUserIds,
            type: NotificationType.TRIP_EXCEPTION,
            titleKey: 'exception.replacementProposed.title',
            bodyKey: 'exception.replacementProposed.body',
            vars: {
              vehicle: vehicleLabel,
              driver: driverName,
              jobTitle: row.job.title ?? 'your shipment',
            },
            href: `/jobs/${row.job.id}`,
            entityType: 'TripException',
            entityId: id,
          });
        }
      } catch (err) {
        this.logger.warn(
          `Trip exception replacement-proposed in-app notify failed for ${id}: ${err}`,
        );
      }
    }

    return {
      exception: this.mapException(proposed),
      proposal: {
        status: 'AWAITING_SENDER_APPROVAL' as const,
        vehicleId: input.vehicleId,
        driverId: input.driverId,
        message: 'Replacement proposed — waiting for sender approval',
      },
    };
  }

  async approveReplacement(
    principal: AuthenticatedPrincipal,
    id: string,
    input: { note?: string },
  ) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'SENDER') {
      throw new ForbiddenException('Sender required');
    }

    const row = await this.loadExceptionPendingSenderApproval(principal.id, id);
    if (!row.proposedVehicleId || !row.proposedDriverId || !row.proposedByUserId) {
      throw new BadRequestException('No proposed replacement crew');
    }

    const proposer = await this.prisma.user.findUnique({
      where: { id: row.proposedByUserId },
      select: { id: true, email: true, companyId: true },
    });
    if (!proposer?.companyId || proposer.companyId !== row.companyId) {
      throw new BadRequestException('Proposed-by carrier user missing');
    }

    const carrierPrincipal: AuthenticatedPrincipal = {
      id: proposer.id,
      email: proposer.email,
      role: 'TRANSPORT_COMPANY',
      kind: 'user',
      regionCodes: [],
      territoryCodes: [],
    };

    await this.prisma.tripException.update({
      where: { id },
      data: { status: TripExceptionStatus.REASSIGN_IN_PROGRESS },
    });

    const previousDriver = await this.prisma.assignment.findUnique({
      where: { id: row.assignmentId },
      select: {
        driver: { select: { user: { select: { email: true } } } },
      },
    });
    const previousDriverEmail = previousDriver?.driver?.user.email ?? null;

    let reassigned;
    try {
      reassigned = await this.carrier.reassignAssignment(
        carrierPrincipal,
        row.assignmentId,
        {
          vehicleId: row.proposedVehicleId,
          driverId: row.proposedDriverId,
          reason: `Exception ${row.kind}`,
          note: input.note ?? row.resolutionNote ?? undefined,
        },
        { allowExceptionResolution: true },
      );
    } catch (err) {
      // Roll back REASSIGN_IN_PROGRESS -> AWAITING_SENDER_APPROVAL so exception is never bricked (QA-OPS-05).
      await this.prisma.tripException
        .update({
          where: { id },
          data: { status: TripExceptionStatus.AWAITING_SENDER_APPROVAL },
        })
        .catch(() => undefined);
      throw err;
    }

    const resolved = await this.prisma.tripException.update({
      where: { id },
      data: {
        status: TripExceptionStatus.RESOLVED_REASSIGNED,
        resolvedAt: new Date(),
        resolvedByUserId: principal.id,
        resolutionNote:
          input.note?.trim() ||
          row.resolutionNote ||
          'Sender approved replacement',
      },
      include: this.detailInclude(),
    });

    const needsSafetyReset =
      Boolean(reassigned.safetyReset) ||
      (Boolean(row.proposedVehicleId) && row.proposedVehicleId !== row.assignment.vehicle?.id);
    if (row.phase === TripExceptionPhase.MID_TRIP && row.tripId && needsSafetyReset) {
      // Keep in sync with carrier.reassignAssignment: PENDING_GATES must clear
      // startedAt or the driver cab hides Gate A/B behind !startedAt.
      // Note: carrier.reassignAssignment already evaluated replacement driver's
      // DriverSiteInduction and updated/reset induction fields + dedupe timestamps.
      await this.prisma.trip.update({
        where: { id: row.tripId },
        data: {
          status: TripStatus.PENDING_GATES,
          safetyPassedAt: null,
          safetyFailedAt: null,
          startedAt: null,
        },
      });
    } else if (
      row.phase === TripExceptionPhase.MID_TRIP &&
      row.tripId &&
      !needsSafetyReset
    ) {
      await this.prisma.trip.update({
        where: { id: row.tripId },
        data: { status: TripStatus.EN_ROUTE_PICKUP },
      });
    }

    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_REPLACEMENT_APPROVED,
      actorUserId: principal.id,
      entityType: 'TripException',
      entityId: id,
      metadata: {
        vehicleId: row.proposedVehicleId,
        driverId: row.proposedDriverId,
        safetyReset: reassigned.safetyReset,
      },
    });
    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_REASSIGNED,
      actorUserId: principal.id,
      entityType: 'TripException',
      entityId: id,
      metadata: {
        vehicleId: row.proposedVehicleId,
        driverId: row.proposedDriverId,
        safetyReset: reassigned.safetyReset,
      },
    });
    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_RESOLVED,
      actorUserId: principal.id,
      entityType: 'TripException',
      entityId: id,
      metadata: { outcome: 'RESOLVED_REASSIGNED' },
    });
    await this.recordPerformanceStub(principal.id, id, 'RESOLVED_REASSIGNED');

    const notify = await this.loadNotifyTargets(row);
    const vehicleLabel =
      resolved.proposedVehicle?.registration ??
      resolved.proposedVehicle?.label ??
      row.proposedVehicleId.slice(0, 8);
    const driverName =
      resolved.proposedDriver?.user?.name ??
      resolved.proposedDriver?.user?.email ??
      row.proposedDriverId.slice(0, 8);

    await this.notifications.notifyTripExceptionReassigned({
      driverEmail:
        resolved.proposedDriver?.user?.email ?? notify.driverEmail,
      previousDriverEmail,
      carrierEmails: notify.carrierEmails,
      senderEmail: notify.senderEmail,
      receiverEmails: notify.receiverEmails,
      pickupContactEmails: notify.pickupContactEmails,
      jobTitle: notify.jobTitle,
      jobId: notify.jobId,
      vehicleLabel,
      driverName,
      exceptionId: id,
    });

    if (this.inbox) {
      try {
        const queryCarrierUserIds =
          row.companyId && this.inbox.userIdsForCompanies
            ? await this.inbox.userIdsForCompanies({
                companyIds: [row.companyId],
                roles: [PlatformRole.TRANSPORT_COMPANY],
              })
            : [];
        const carrierUserIds = [
          ...new Set(
            [...notify.carrierUserIds, ...queryCarrierUserIds].filter(
              (uid): uid is string => Boolean(uid),
            ),
          ),
        ];

        if (carrierUserIds.length > 0) {
          await this.inbox.notifyUsersLocalized({
            userIds: carrierUserIds,
            type: NotificationType.TRIP_EXCEPTION,
            titleKey: 'exception.replacementApproved.title',
            bodyKey: 'exception.replacementApproved.body',
            vars: {
              vehicle: vehicleLabel,
              driver: driverName,
              jobTitle: notify.jobTitle || 'job',
            },
            href: `/carrier/exceptions/${id}`,
            entityType: 'TripException',
            entityId: id,
          });
        }

        const newDriverUserId =
          row.proposedDriverId && this.inbox.userIdForDriver
            ? await this.inbox.userIdForDriver(row.proposedDriverId)
            : null;
        if (newDriverUserId) {
          await this.inbox.notifyUsersLocalized({
            userIds: [newDriverUserId],
            type: NotificationType.TRIP_EXCEPTION,
            titleKey: 'exception.assignedRescue.title',
            bodyKey: 'exception.assignedRescue.body',
            vars: {
              vehicle: vehicleLabel,
              jobTitle: notify.jobTitle || 'job',
            },
            href: '/driver/trips',
            entityType: 'TripException',
            entityId: id,
          });
        }
      } catch (err) {
        this.logger.warn(
          `Trip exception approve-replacement in-app notify failed for ${id}: ${err}`,
        );
      }
    }

    return {
      exception: this.mapException(resolved),
      reassignment: reassigned,
    };
  }

  async rejectReplacement(
    principal: AuthenticatedPrincipal,
    id: string,
    input: { note?: string },
  ) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'SENDER') {
      throw new ForbiddenException('Sender required');
    }

    const row = await this.loadExceptionPendingSenderApproval(principal.id, id);
    const note = input.note?.trim() || 'Sender rejected replacement';

    const resolved = await this.prisma.$transaction(async (tx) => {
      if (row.tripId) {
        await tx.trip.update({
          where: { id: row.tripId },
          data: { status: TripStatus.CANCELLED, onBreak: false, breakStartedAt: null },
        });
      }
      await tx.assignment.update({
        where: { id: row.assignmentId },
        data: { status: AssignmentStatus.CANCELLED },
      });
      await tx.job.update({
        where: { id: row.jobId },
        data: { status: JobStatus.CANCELLED },
      });
      return tx.tripException.update({
        where: { id },
        data: {
          status: TripExceptionStatus.RESOLVED_CANCELLED,
          resolvedAt: new Date(),
          resolvedByUserId: principal.id,
          resolutionNote: note,
          proposedVehicleId: null,
          proposedDriverId: null,
          proposedAt: null,
          proposedByUserId: null,
        },
        include: this.detailInclude(),
      });
    });

    let refund: { success?: boolean; refundId?: string; message?: string; mock?: boolean } | null =
      null;
    try {
      refund = await this.payments.refundStub(principal, row.jobId);
    } catch (err) {
      refund = {
        success: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }

    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_REPLACEMENT_REJECTED,
      actorUserId: principal.id,
      entityType: 'TripException',
      entityId: id,
      metadata: { note, refund },
    });
    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_RESOLVED,
      actorUserId: principal.id,
      entityType: 'TripException',
      entityId: id,
      metadata: { outcome: 'RESOLVED_CANCELLED' },
    });

    const notify = await this.loadNotifyTargets(row);
    await this.notifications.notifyTripExceptionReplacementRejected({
      carrierEmails: notify.carrierEmails,
      senderEmail: notify.senderEmail,
      driverEmail: notify.driverEmail,
      receiverEmails: notify.receiverEmails,
      jobTitle: notify.jobTitle,
      jobId: notify.jobId,
      note,
      exceptionId: id,
    });

    if (this.inbox) {
      try {
        const queryCarrierUserIds =
          row.companyId && this.inbox.userIdsForCompanies
            ? await this.inbox.userIdsForCompanies({
                companyIds: [row.companyId],
                roles: [PlatformRole.TRANSPORT_COMPANY],
              })
            : [];
        const carrierUserIds = [
          ...new Set(
            [...notify.carrierUserIds, ...queryCarrierUserIds].filter(
              (uid): uid is string => Boolean(uid),
            ),
          ),
        ];

        if (carrierUserIds.length > 0) {
          await this.inbox.notifyUsersLocalized({
            userIds: carrierUserIds,
            type: NotificationType.TRIP_EXCEPTION,
            titleKey: 'exception.replacementRejected.title',
            bodyKey: 'exception.replacementRejected.body',
            vars: {
              jobTitle: notify.jobTitle || 'job',
              note,
            },
            href: `/carrier/exceptions/${id}`,
            entityType: 'TripException',
            entityId: id,
          });
        }

        if (row.reportedByUserId) {
          await this.inbox.notifyUsersLocalized({
            userIds: [row.reportedByUserId],
            type: NotificationType.TRIP_EXCEPTION,
            titleKey: 'exception.tripCancelled.title',
            bodyKey: 'exception.tripCancelled.body',
            vars: {
              jobTitle: notify.jobTitle || 'job',
            },
            href: '/driver/trips',
            entityType: 'TripException',
            entityId: id,
          });
        }
      } catch (err) {
        this.logger.warn(
          `Trip exception reject-replacement in-app notify failed for ${id}: ${err}`,
        );
      }
    }

    return {
      exception: this.mapException(resolved),
      refund,
      cancelled: true as const,
    };
  }

  private async loadExceptionPendingSenderApproval(senderUserId: string, id: string) {
    const user = await this.prisma.user.findUnique({ where: { id: senderUserId } });
    if (!user?.companyId) throw new NotFoundException('Sender company not found');
    const row = await this.loadExceptionRow(id);
    const job = await this.prisma.job.findUnique({
      where: { id: row.jobId },
      select: { senderCompanyId: true },
    });
    if (!job || job.senderCompanyId !== user.companyId) {
      throw new ForbiddenException();
    }
    if (row.status !== TripExceptionStatus.AWAITING_SENDER_APPROVAL) {
      throw new BadRequestException({
        message: 'Exception is not awaiting sender approval',
        code: 'NOT_AWAITING_SENDER_APPROVAL',
      });
    }
    return row;
  }

  async listRescueCandidates(principal: AuthenticatedPrincipal, id: string) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'TRANSPORT_COMPANY') {
      throw new ForbiddenException('Carrier required');
    }
    const row = await this.loadOpenExceptionForCarrier(principal.id, id);
    return this.buildRescueCandidates({
      companyId: row.companyId,
      assignmentId: row.assignmentId,
      jobId: row.jobId,
      kind: row.kind,
      gpsLat: row.gpsLat,
      gpsLng: row.gpsLng,
    });
  }

  async continueTrip(
    principal: AuthenticatedPrincipal,
    id: string,
    input: TripExceptionContinueInput,
  ) {
    this.ensureDatabase();
    if (principal.kind !== 'user' || principal.role !== 'TRANSPORT_COMPANY') {
      throw new ForbiddenException('Carrier required');
    }

    const row = await this.loadOpenExceptionForCarrier(principal.id, id);
    if (row.kind === TripExceptionKind.DRIVER_UNAVAILABLE && row.assignment?.driver?.id) {
      const assignedDriver = await this.prisma.driver.findUnique({
        where: { id: row.assignment.driver.id },
        select: { status: true },
      });
      if (assignedDriver?.status === DriverStatus.SUSPENDED) {
        throw new ConflictException(
          'Cannot continue trip while assigned driver is SUSPENDED — propose a compliant replacement driver',
        );
      }
    }
    const note = input.note.trim();
    const etaNote = input.etaNote?.trim() || null;

    const nextTripStatus =
      row.phase === TripExceptionPhase.PRE_TRIP
        ? TripStatus.PENDING_GATES
        : TripStatus.IN_TRANSIT;

    const resolved = await this.prisma.$transaction(async (tx) => {
      if (row.tripId) {
        await tx.trip.update({
          where: { id: row.tripId },
          data: {
            status: nextTripStatus,
            safetyNotes: etaNote
              ? `[CONTINUE] ${note} | ETA: ${etaNote}`
              : `[CONTINUE] ${note}`,
          },
        });
      }
      return tx.tripException.update({
        where: { id },
        data: {
          status: TripExceptionStatus.RESOLVED_CONTINUED,
          resolvedAt: new Date(),
          resolvedByUserId: principal.id,
          resolutionNote: etaNote ? `${note} | ETA: ${etaNote}` : note,
        },
        include: this.detailInclude(),
      });
    });

    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_RESOLVED,
      actorUserId: principal.id,
      entityType: 'TripException',
      entityId: id,
      metadata: { outcome: 'RESOLVED_CONTINUED', etaNote },
    });
    await this.recordPerformanceStub(principal.id, id, 'RESOLVED_CONTINUED');

    const notify = await this.loadNotifyTargets(row);
    await this.notifications.notifyTripExceptionContinued({
      driverEmail: notify.driverEmail,
      carrierEmails: notify.carrierEmails,
      senderEmail: notify.senderEmail,
      receiverEmails: notify.receiverEmails,
      jobTitle: notify.jobTitle,
      jobId: notify.jobId,
      note,
      etaNote,
      exceptionId: id,
    });

    if (this.inbox) {
      try {
        const querySenderUserIds =
          notify.senderCompanyId && this.inbox.userIdsForCompanies
            ? await this.inbox.userIdsForCompanies({
                companyIds: [notify.senderCompanyId],
                roles: [PlatformRole.SENDER],
              })
            : [];
        const senderUserIds = [
          ...new Set(
            [...notify.senderUserIds, ...querySenderUserIds].filter(
              (uid): uid is string => Boolean(uid),
            ),
          ),
        ];

        const continueDetail = etaNote ? `${note} · ETA: ${etaNote}` : note;
        if (senderUserIds.length > 0) {
          await this.inbox.notifyUsersLocalized({
            userIds: senderUserIds,
            type: NotificationType.TRIP_EXCEPTION,
            titleKey: 'exception.continued.title',
            bodyKey: 'exception.continued.body',
            vars: {
              jobTitle: notify.jobTitle || 'your shipment',
              detail: continueDetail,
            },
            href: `/jobs/${notify.jobId}`,
            entityType: 'TripException',
            entityId: id,
          });
        }

        if (row.reportedByUserId) {
          await this.inbox.notifyUsersLocalized({
            userIds: [row.reportedByUserId],
            type: NotificationType.TRIP_EXCEPTION,
            titleKey: 'exception.continuedDriver.title',
            bodyKey: 'exception.continuedDriver.body',
            vars: {
              jobTitle: notify.jobTitle || 'job',
              detail: continueDetail,
            },
            href: '/driver/trips',
            entityType: 'TripException',
            entityId: id,
          });
        }
      } catch (err) {
        this.logger.warn(
          `Trip exception continue in-app notify failed for ${id}: ${err}`,
        );
      }
    }

    return { exception: this.mapException(resolved) };
  }

  /**
   * Explicit marketplace re-list — cancels current assignment/trip, reopens job for bidding
   * with priority + Super-configured carrier discount. Sender estimate unchanged.
   */
  async releaseToMarketplace(
    principal: AuthenticatedPrincipal,
    id: string,
    input: TripExceptionReleaseInput,
    options?: { automatic?: boolean },
  ) {
    this.ensureDatabase();
    const automatic = options?.automatic === true;
    const isSuper =
      principal.kind === 'admin' && principal.role === AdminRole.SUPER_ADMIN;
    const isCarrier =
      principal.kind === 'user' && principal.role === 'TRANSPORT_COMPANY';

    let row: Awaited<ReturnType<ExceptionsService['loadExceptionRow']>>;
    let actorUserId: string | undefined;
    let actorAdminId: string | undefined;

    if (automatic) {
      row = await this.loadExceptionRow(id);
      if (row.status === TripExceptionStatus.RESOLVED_RELISTED) {
        return {
          exception: this.mapException(row),
          marketplaceRelease: {
            status: 'ALREADY_RELISTED',
            reListJob: true,
            marketplacePriority: true,
            discountPercent: row.job?.rescueDiscountPercent ?? null,
            rescueCarrierBonusPercent: row.job?.rescueCarrierBonusPercent ?? null,
          },
        };
      }
      if (
        row.status !== TripExceptionStatus.AWAITING_CARRIER ||
        row.phase !== TripExceptionPhase.PRE_TRIP
      ) {
        throw new BadRequestException('Exception cannot be auto-relisted');
      }
    } else if (isSuper) {
      actorAdminId = principal.id;
      row = await this.loadExceptionRow(id);
      if (!OPEN_STATUSES.includes(row.status)) {
        throw new BadRequestException('Exception is already resolved');
      }
    } else if (isCarrier) {
      actorUserId = principal.id;
      row = await this.loadOpenExceptionForCarrier(principal.id, id);
      if (row.phase === TripExceptionPhase.MID_TRIP) {
        throw new BadRequestException({
          code: 'MID_TRIP_REQUIRES_OPS',
          message:
            'Mid-trip breakdowns cannot be released directly to the marketplace. Assign an intra-fleet replacement or escalate to CLOX Ops.',
        });
      }
    } else {
      throw new ForbiddenException('Carrier or Super Admin required');
    }

    const note =
      input.note?.trim() ||
      (automatic
        ? 'Auto re-listed to marketplace: no carrier rescue within SLA'
        : 'Released to marketplace');

    const settings = await this.prisma.platformSettings.upsert({
      where: { id: 'default' },
      create: { id: 'default' },
      update: {},
    });
    const discountPercent = Math.min(50, Math.max(0, settings.rescueDiscountPercent ?? 10));
    const configuredBonus = Math.min(
      30,
      Math.max(0, (settings as { rescueCarrierBonusPercent?: number }).rescueCarrierBonusPercent ?? 5),
    );
    // Automatic CLOX-share rescue bonus applies to pre-trip re-lists (0 km driven by Carrier 1).
    const rescueCarrierBonusPercent =
      row.phase === TripExceptionPhase.PRE_TRIP ? configuredBonus : 0;

    const resolved = await this.prisma.$transaction(async (tx) => {
      if (row.tripId) {
        await tx.trip.update({
          where: { id: row.tripId },
          data: { status: TripStatus.CANCELLED, onBreak: false, breakStartedAt: null },
        });
      }
      await tx.assignment.update({
        where: { id: row.assignmentId },
        data: { status: AssignmentStatus.CANCELLED },
      });
      await tx.proposal.updateMany({
        where: {
          jobId: row.jobId,
          status: ProposalStatus.SUBMITTED,
        },
        data: { status: ProposalStatus.EXPIRED },
      });
      await tx.job.update({
        where: { id: row.jobId },
        data: {
          status: JobStatus.BIDDING,
          publishedAt: new Date(),
          marketplacePriority: true,
          rescueDiscountPercent: discountPercent,
          rescueCarrierBonusPercent,
          rescuedFromExceptionId: id,
        },
      });
      return tx.tripException.update({
        where: { id },
        data: {
          status: TripExceptionStatus.RESOLVED_RELISTED,
          resolvedAt: new Date(),
          resolvedByUserId: actorUserId ?? null,
          resolutionNote: note,
        },
        include: this.detailInclude(),
      });
    });

    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_RELEASED,
      actorUserId,
      actorAdminId,
      entityType: 'TripException',
      entityId: id,
      metadata: {
        outcome: 'RESOLVED_RELISTED',
        marketplaceRelease: automatic ? 'AUTOMATIC_SLA' : 'EXPLICIT',
        discountPercent,
        rescueCarrierBonusPercent,
        marketplacePriority: true,
      },
    });
    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_RELISTED,
      actorUserId,
      actorAdminId,
      entityType: 'Job',
      entityId: row.jobId,
      metadata: {
        exceptionId: id,
        discountPercent,
        rescueCarrierBonusPercent,
        automatic,
      },
    });
    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_RESOLVED,
      actorUserId,
      actorAdminId,
      entityType: 'TripException',
      entityId: id,
      metadata: { outcome: 'RESOLVED_RELISTED' },
    });

    await this.applyCarrierReliabilityDelta(
      row.companyId,
      id,
      settings.carrierMarketplaceReleaseScoreDelta,
      actorUserId,
      actorAdminId,
    );

    let stripeAdjustment: {
      status: string;
      amountCents: number | null;
      transferId?: string | null;
      reversalId?: string | null;
      mock?: boolean;
      message?: string;
    };
    try {
      const adj = await this.payments.adjustForMarketplaceRelease(row.jobId);
      stripeAdjustment = {
        status: adj.status,
        amountCents: adj.amountCents ?? null,
        transferId: adj.transferId,
        reversalId: adj.reversalId,
        mock: adj.mock,
        message: adj.message,
      };
    } catch (err) {
      stripeAdjustment = {
        status: 'ADJUSTMENT_FAILED',
        amountCents: null,
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const notify = await this.loadNotifyTargets(row);
    await this.notifications.notifyTripExceptionReleased({
      driverEmail: notify.driverEmail,
      carrierEmails: notify.carrierEmails,
      senderEmail: notify.senderEmail,
      receiverEmails: notify.receiverEmails,
      opsEmail: this.config.get('NOTIFY_EMAIL', { infer: true }) ?? null,
      jobTitle: notify.jobTitle,
      jobId: notify.jobId,
      note: `${note} (priority marketplace · +${rescueCarrierBonusPercent}% carrier rescue bonus from CLOX share; customer price unchanged)`,
      exceptionId: id,
      phase: row.phase,
    });

    if (this.inbox) {
      try {
        const querySenderUserIds =
          notify.senderCompanyId && this.inbox.userIdsForCompanies
            ? await this.inbox.userIdsForCompanies({
                companyIds: [notify.senderCompanyId],
                roles: [PlatformRole.SENDER],
              })
            : [];
        const senderUserIds = [
          ...new Set(
            [...notify.senderUserIds, ...querySenderUserIds].filter(
              (uid): uid is string => Boolean(uid),
            ),
          ),
        ];

        if (senderUserIds.length > 0) {
          await this.inbox.notifyUsersLocalized({
            userIds: senderUserIds,
            type: NotificationType.TRIP_EXCEPTION,
            titleKey: 'exception.relisted.title',
            bodyKey: 'exception.relisted.body',
            vars: {
              jobTitle: notify.jobTitle || 'Your shipment',
              note,
            },
            href: `/jobs/${notify.jobId}`,
            entityType: 'TripException',
            entityId: id,
          });
        }

        const queryCarrierUserIds =
          row.companyId && this.inbox.userIdsForCompanies
            ? await this.inbox.userIdsForCompanies({
                companyIds: [row.companyId],
                roles: [PlatformRole.TRANSPORT_COMPANY],
              })
            : [];
        const carrierUserIds = [
          ...new Set(
            [...notify.carrierUserIds, ...queryCarrierUserIds].filter(
              (uid): uid is string => Boolean(uid),
            ),
          ),
        ];

        if (carrierUserIds.length > 0) {
          await this.inbox.notifyUsersLocalized({
            userIds: carrierUserIds,
            type: NotificationType.TRIP_EXCEPTION,
            titleKey: 'exception.released.title',
            bodyKey: 'exception.released.body',
            vars: {
              jobTitle: notify.jobTitle || 'Job',
              note,
            },
            href: `/carrier/exceptions/${id}`,
            entityType: 'TripException',
            entityId: id,
          });
        }
      } catch (err) {
        this.logger.warn(
          `Trip exception release in-app notify failed for ${id}: ${err}`,
        );
      }
    }

    return {
      exception: this.mapException(resolved),
      marketplaceRelease: {
        status: 'RELISTED',
        reListJob: true,
        marketplacePriority: true,
        discountPercent,
        rescueCarrierBonusPercent,
        message:
          'Job re-listed on marketplace with priority. Sender price unchanged; rescue carrier receives bonus share from CLOX.',
      },
      stripeAdjustment,
    };
  }

  async escalate(
    principal: AuthenticatedPrincipal,
    id: string,
    input: TripExceptionEscalateInput,
    options?: { automatic?: boolean },
  ) {
    this.ensureDatabase();
    const automatic = options?.automatic === true;

    let actorUserId: string | undefined;
    let row: Awaited<ReturnType<ExceptionsService['loadExceptionRow']>>;

    if (automatic) {
      row = await this.loadExceptionRow(id);
      if (row.status === TripExceptionStatus.ESCALATED) {
        return { exception: this.mapException(row), alreadyEscalated: true };
      }
      if (!OPEN_STATUSES.includes(row.status)) {
        throw new BadRequestException('Exception cannot be escalated');
      }
    } else {
      if (principal.kind !== 'user' || principal.role !== 'TRANSPORT_COMPANY') {
        throw new ForbiddenException('Carrier required');
      }
      actorUserId = principal.id;
      row = await this.loadOpenExceptionForCarrier(principal.id, id);
    }

    if (row.status === TripExceptionStatus.ESCALATED) {
      return { exception: this.mapException(row), alreadyEscalated: true };
    }

    const note =
      input.note?.trim() ||
      (automatic
        ? 'Auto-escalated: no carrier action within SLA'
        : 'Carrier escalated to Ops');

    const updated = await this.prisma.tripException.update({
      where: { id },
      data: {
        status: TripExceptionStatus.ESCALATED,
        escalatedAt: new Date(),
        resolutionNote: note,
      },
      include: this.detailInclude(),
    });

    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_ESCALATED,
      actorUserId,
      entityType: 'TripException',
      entityId: id,
      metadata: { automatic, note },
    });

    const notify = await this.loadNotifyTargets(updated);
    await this.notifications.notifyTripExceptionEscalated({
      driverEmail: notify.driverEmail,
      carrierEmails: notify.carrierEmails,
      senderEmail: notify.senderEmail,
      opsEmail: this.config.get('NOTIFY_EMAIL', { infer: true }) ?? null,
      jobTitle: notify.jobTitle,
      jobId: notify.jobId,
      kind: updated.kind,
      phase: updated.phase,
      note,
      automatic,
      exceptionId: id,
    });

    if (this.inbox) {
      const jobLabel = notify.jobTitle || notify.jobId.slice(0, 8);
      const adminUserIds = await this.inbox.adminIdsSuperAndStateForRegion(
        notify.originRegionId,
      );
      void this.inbox.notifyAdmins({
        adminUserIds,
        type: NotificationType.TRIP_EXCEPTION_ESCALATED,
        title: automatic
          ? `Exception auto-escalated: ${jobLabel}`
          : `Exception escalated: ${jobLabel}`,
        body: note,
        href: '/ops/exceptions',
        entityType: 'TripException',
        entityId: id,
        regionId: notify.originRegionId,
      });
    }

    return { exception: this.mapException(updated), alreadyEscalated: false };
  }

  async listForOps(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    if (principal.kind !== 'admin') {
      throw new ForbiddenException('Ops admin required');
    }

    const rows = await this.prisma.tripException.findMany({
      where: {
        status: {
          in: [
            TripExceptionStatus.AWAITING_CARRIER,
            TripExceptionStatus.REASSIGN_IN_PROGRESS,
            TripExceptionStatus.ESCALATED,
            TripExceptionStatus.OPEN,
          ],
        },
      },
      include: {
        ...this.detailInclude(),
        company: { select: { id: true, legalName: true } },
      },
      orderBy: [{ status: 'asc' }, { openedAt: 'desc' }],
      take: 100,
    });

    return {
      items: rows.map((r) => ({
        ...this.mapException(r),
        company: r.company,
      })),
    };
  }

  /** M10 Phase D — breakdown / exception report PDF (all kinds; vehicle breakdown primary). */
  private async generateBreakdownPdf(params: {
    exception: Parameters<ExceptionsService['mapException']>[0];
    actorUserId: string;
    driverEmail: string;
    driverName: string;
    carrierLegalName: string;
    vehicleRegistration: string | null;
    jobTitle: string | null;
    jobRefCode?: string | null;
    carrierEmails: string[];
    senderEmail: string | null;
  }): Promise<Parameters<ExceptionsService['mapException']>[0]> {
    const { exception } = params;
    if (exception.breakdownPdfStorageKey) {
      return exception;
    }
    const tripId = exception.tripId ?? 'unlinked';
    const exShort = exception.id.slice(0, 8);
    const jobCode = params.jobRefCode ?? exception.jobId.slice(0, 8);
    const pdf = await buildBrandedPdf({
      documentTitle: 'Exception report',
      subtitle: `${exception.kind} | Job ${jobCode} | ${exShort}`,
      headerRef: `CLOX-exception-${exShort} | Job ${jobCode}`,
      logo: loadCloxLogoBuffer(),
      footerNote: 'CLOX | Confidential | System-generated exception report',
      sections: [
        {
          title: 'Exception details',
          rows: [
            { label: 'Exception id', value: exception.id },
            { label: 'Job ID', value: jobCode },
            { label: 'Job', value: params.jobTitle || jobCode },
            { label: 'Kind', value: exception.kind },
            { label: 'Phase', value: exception.phase },
            { label: 'Opened', value: formatPdfAuDateTime(exception.openedAt) },
            { label: 'Driver', value: params.driverName },
            { label: 'Carrier', value: params.carrierLegalName },
            {
              label: 'Vehicle',
              value: params.vehicleRegistration || '-',
            },
            { label: 'Reason code', value: exception.reasonCode || '-' },
            {
              label: 'GPS',
              value:
                exception.gpsLat != null && exception.gpsLng != null
                  ? `${exception.gpsLat}, ${exception.gpsLng}`
                  : '-',
            },
            {
              label: 'Photo evidence',
              value: exception.photoDocumentId || 'none',
            },
          ],
        },
        {
          title: 'Driver note',
          paragraphs: [exception.note || '-'],
        },
        {
          title: 'Notes',
          paragraphs: [
            'Generated automatically when the driver opened the exception in CLOX Cab.',
          ],
        },
      ],
    });
    const artifact = await writeTripArtifact({
      rootDir: this.config.get('STORAGE_LOCAL_DIR', { infer: true }) || '.data/uploads',
      tripId,
      stopId: exception.id,
      kind: 'breakdown-pdf',
      ext: 'pdf',
      buffer: pdf,
    });

    const updated = await this.prisma.tripException.update({
      where: { id: exception.id },
      data: { breakdownPdfStorageKey: artifact.storageKey },
      include: this.detailInclude(),
    });

    await this.audit.recordPlatform({
      action: AuditAction.TRIP_BREAKDOWN_PDF_GENERATED,
      actorUserId: params.actorUserId,
      entityType: 'TripException',
      entityId: exception.id,
      metadata: { breakdownPdfStorageKey: artifact.storageKey, kind: exception.kind },
    });

    await this.notifications.notifyBreakdownReport({
      carrierEmails: params.carrierEmails,
      senderEmail: params.senderEmail,
      driverEmail: params.driverEmail,
      jobId: exception.jobId,
      jobTitle: params.jobTitle,
      kind: exception.kind,
      exceptionId: exception.id,
      attachments: [
        {
          filename: `CLOX-exception-${exception.id.slice(0, 8)}.pdf`,
          content: pdf,
          contentType: 'application/pdf',
        },
      ],
    });

    return updated;
  }

  private async recordPerformanceStub(
    actorUserId: string | undefined,
    exceptionId: string,
    outcome: string,
  ) {
    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_PERFORMANCE_STUB,
      actorUserId,
      entityType: 'TripException',
      entityId: exceptionId,
      metadata: {
        outcome,
        score: null,
        note: 'Non-score outcome recorded (reassign/continue)',
      },
    });
  }

  private clampScore(value: number) {
    return Math.max(0, Math.min(100, value));
  }

  private async applyDriverReliabilityDelta(
    driverId: string,
    exceptionId: string,
    actorUserId: string,
  ) {
    const settings = await this.prisma.platformSettings.upsert({
      where: { id: 'default' },
      create: { id: 'default' },
      update: {},
    });
    const delta = settings.driverUnavailableScoreDelta;
    const driver = await this.prisma.driver.findUnique({
      where: { id: driverId },
      select: { reliabilityScore: true },
    });
    if (!driver) return;
    const nextScore = this.clampScore(driver.reliabilityScore - delta);
    await this.prisma.driver.update({
      where: { id: driverId },
      data: { reliabilityScore: nextScore },
    });
    await this.audit.recordPlatform({
      action: AuditAction.EXCEPTION_PERFORMANCE_STUB,
      actorUserId,
      entityType: 'Driver',
      entityId: driverId,
      metadata: {
        exceptionId,
        outcome: 'DRIVER_UNAVAILABLE',
        delta: -delta,
        nextScore,
      },
    });
  }

  private async applyCarrierReliabilityDelta(
    companyId: string,
    exceptionId: string,
    delta: number,
    actorUserId?: string,
    actorAdminId?: string,
    outcome: string = 'MARKETPLACE_RELEASE',
  ) {
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: { reliabilityScore: true },
    });
    if (!company) return;
    const nextScore = this.clampScore(company.reliabilityScore - delta);
    await this.prisma.company.update({
      where: { id: companyId },
      data: { reliabilityScore: nextScore },
    });
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_PERFORMANCE_UPDATED,
      actorUserId,
      actorAdminId,
      entityType: 'Company',
      entityId: companyId,
      metadata: {
        exceptionId,
        outcome,
        delta: -delta,
        nextScore,
      },
    });
  }

  private haversineKm(
    lat1: number,
    lng1: number,
    lat2: number,
    lng2: number,
  ): number {
    const toRad = (d: number) => (d * Math.PI) / 180;
    const r = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  private async buildRescueCandidates(params: {
    companyId: string;
    assignmentId: string;
    jobId: string;
    kind: TripExceptionKind;
    gpsLat: number | null;
    gpsLng: number | null;
  }) {
    const [assignment, job, vehicles, drivers] = await Promise.all([
      this.prisma.assignment.findUnique({
        where: { id: params.assignmentId },
        select: { vehicleId: true, driverId: true },
      }),
      this.prisma.job.findUnique({
        where: { id: params.jobId },
        select: {
          minVehicleClass: true,
          stops: {
            where: { stopType: 'PICKUP' },
            orderBy: { sequence: 'asc' },
            take: 1,
            select: { lat: true, lng: true },
          },
        },
      }),
      this.prisma.vehicle.findMany({
        where: { companyId: params.companyId, status: VehicleStatus.ACTIVE },
        select: {
          id: true,
          registration: true,
          vehicleClass: true,
        },
      }),
      this.prisma.driver.findMany({
        where: { companyId: params.companyId, status: DriverStatus.ACTIVE },
        select: {
          id: true,
          status: true,
          licenceClass: true,
          licenceExpiry: true,
          nhvrAcknowledgedAt: true,
          user: { select: { email: true, name: true } },
        },
      }),
    ]);

    const { rankMap, minLicenceMap } = await loadVehicleClassMaps(this.prisma);
    const minClass = job?.minVehicleClass ?? null;
    const minRank = vehicleClassRank(minClass, rankMap);
    const requirements = replacementRequirements(params.kind);
    const excludeVehicleId = requirements.mustReplaceVehicle
      ? (assignment?.vehicleId ?? null)
      : null;
    const excludeDriverId = requirements.mustReplaceDriver
      ? (assignment?.driverId ?? null)
      : null;
    const now = new Date();

    const originLat =
      params.gpsLat ??
      (job?.stops[0]?.lat != null ? Number(job.stops[0].lat) : null);
    const originLng =
      params.gpsLng ??
      (job?.stops[0]?.lng != null ? Number(job.stops[0].lng) : null);

    const driverIds = drivers.map((d) => d.id);
    const driversWithLicenceDoc = new Set<string>();
    for (const d of drivers) {
      if (await hasUsableDriverLicenceDocument(this.prisma, d.id, now)) {
        driversWithLicenceDoc.add(d.id);
      }
    }
    const vehiclesWithRwc = new Set<string>();
    for (const v of vehicles) {
      if (await hasUsableVehicleRwcDocument(this.prisma, v.id, now)) {
        vehiclesWithRwc.add(v.id);
      }
    }
    const latestByDriver = new Map<string, { lat: number; lng: number }>();
    if (originLat != null && originLng != null && driverIds.length > 0) {
      const recentTrips = await this.prisma.trip.findMany({
        where: {
          assignment: { driverId: { in: driverIds } },
          status: { notIn: [TripStatus.COMPLETED, TripStatus.CANCELLED] },
        },
        select: {
          assignment: { select: { driverId: true } },
          locations: {
            orderBy: { recordedAt: 'desc' },
            take: 1,
            select: { lat: true, lng: true },
          },
        },
        take: 50,
      });
      for (const trip of recentTrips) {
        const drvId = trip.assignment.driverId;
        const loc = trip.locations[0];
        if (!drvId || !loc || latestByDriver.has(drvId)) continue;
        latestByDriver.set(drvId, {
          lat: Number(loc.lat),
          lng: Number(loc.lng),
        });
      }
    }

    const candidates: RescueCandidate[] = [];
    for (const vehicle of vehicles) {
      if (excludeVehicleId && vehicle.id === excludeVehicleId) continue;
      if (!vehiclesWithRwc.has(vehicle.id)) continue;
      if (!isVehicleClassAdequate(vehicle.vehicleClass, minClass, rankMap)) continue;
      const classDelta = Math.max(
        0,
        vehicleClassRank(vehicle.vehicleClass, rankMap) - minRank,
      );
      const classScore = Math.max(20, 100 - classDelta * 12);

      for (const driver of drivers) {
        if (excludeDriverId && driver.id === excludeDriverId) continue;
        if (
          requirements.mustChangeAtLeastOne &&
          assignment?.vehicleId === vehicle.id &&
          assignment?.driverId === driver.id
        ) {
          continue;
        }
        if (!driversWithLicenceDoc.has(driver.id)) continue;
        const licenceGate = evaluateDriverLicenceFields(
          driver,
          vehicle.vehicleClass,
          now,
          minLicenceMap,
        );
        if (!licenceGate.ok) continue;

        let proximityScore = 50;
        const reasons = [
          `exception:${params.kind}`,
          `class_fit:${vehicle.vehicleClass ?? 'na'}`,
        ];
        const last = latestByDriver.get(driver.id);
        if (originLat != null && originLng != null && last) {
          const km = this.haversineKm(originLat, originLng, last.lat, last.lng);
          proximityScore = Math.max(0, Math.round(100 - km * 2));
          reasons.push(`proximity_km:${km.toFixed(1)}`);
        } else {
          reasons.push('proximity:neutral');
        }
        reasons.push(`licence:${driver.licenceClass ?? 'na'}`);

        const score = Math.round(classScore * 0.55 + proximityScore * 0.45);
        candidates.push({
          vehicleId: vehicle.id,
          driverId: driver.id,
          score,
          classScore,
          proximityScore,
          vehicle: {
            id: vehicle.id,
            registration: vehicle.registration,
            vehicleClass: vehicle.vehicleClass,
          },
          driver: {
            id: driver.id,
            name: driver.user.name,
            email: driver.user.email,
            licenceClass: driver.licenceClass,
          },
          reasons,
        });
      }
    }

    candidates.sort((a, b) => b.score - a.score || a.vehicleId.localeCompare(b.vehicleId));
    const top = candidates.slice(0, 20);
    const unambiguous = top.length === 1;
    return {
      items: top,
      recommended: top[0] ?? null,
      unambiguous,
      minVehicleClass: minClass,
    };
  }

  /**
   * Pre-trip AWAITING_CARRIER past marketplace SLA → re-list to marketplace (never silent).
   * Carrier Escalate remains an explicit Ops handoff without re-list.
   */
  async runEscalationWatchdog() {
    if (!this.prisma.isConnected()) {
      return { scanned: 0, escalated: 0, relisted: 0 };
    }
    const settings = await this.prisma.platformSettings.upsert({
      where: { id: 'default' },
      create: { id: 'default' },
      update: {},
    });
    const slaMs =
      settings.marketplaceRelistSlaMs ||
      this.config.get('EXCEPTION_ESCALATION_MS', { infer: true });
    if (!slaMs || slaMs <= 0) {
      return { scanned: 0, escalated: 0, relisted: 0, disabled: true as const };
    }
    const cutoff = new Date(Date.now() - slaMs);
    const due = await this.prisma.tripException.findMany({
      where: {
        phase: TripExceptionPhase.PRE_TRIP,
        status: TripExceptionStatus.AWAITING_CARRIER,
        openedAt: { lte: cutoff },
      },
      select: { id: true },
      take: 25,
    });

    let relisted = 0;
    for (const item of due) {
      try {
        await this.releaseToMarketplace(
          {
            id: 'system',
            email: 'system@clox.local',
            role: AdminRole.SUPER_ADMIN,
            kind: 'admin',
            regionCodes: [],
            territoryCodes: [],
          },
          item.id,
          { note: 'Auto re-listed to marketplace: no carrier rescue within SLA' },
          { automatic: true },
        );
        relisted += 1;
      } catch {
        // continue other rows
      }
    }
    return { scanned: due.length, escalated: 0, relisted };
  }

  private async loadExceptionRow(id: string) {
    const row = await this.prisma.tripException.findUnique({
      where: { id },
      include: this.detailInclude(),
    });
    if (!row) throw new NotFoundException('Exception not found');
    return row;
  }

  private async loadOpenExceptionForCarrier(actorUserId: string, id: string) {
    const user = await this.prisma.user.findUnique({ where: { id: actorUserId } });
    if (!user?.companyId) throw new NotFoundException('Carrier company not found');
    const row = await this.loadExceptionRow(id);
    if (row.companyId !== user.companyId) throw new ForbiddenException();
    if (!OPEN_STATUSES.includes(row.status)) {
      throw new BadRequestException('Exception is already resolved');
    }
    return row;
  }

  private async loadNotifyTargets(row: {
    id: string;
    jobId: string;
    tripId?: string | null;
    companyId: string;
    reportedByUserId: string;
    job?: { id: string; title: string | null } | null;
  }) {
    const [reporter, company, job, completedProgress] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: row.reportedByUserId },
        select: { email: true },
      }),
      this.prisma.company.findUnique({
        where: { id: row.companyId },
        select: {
          email: true,
          users: {
            where: {
              role: 'TRANSPORT_COMPANY',
              status: { in: [UserStatus.ACTIVE, UserStatus.PENDING] },
            },
            select: { id: true, email: true },
            take: 10,
          },
        },
      }),
      this.prisma.job.findUnique({
        where: { id: row.jobId },
        select: {
          id: true,
          title: true,
          senderCompanyId: true,
          originRegionId: true,
          receiverEmail: true,
          receiverAltEmail: true,
          stops: {
            select: {
              id: true,
              stopType: true,
              receiverEmail: true,
              pickupContactEmail: true,
            },
          },
          senderCompany: {
            select: {
              id: true,
              email: true,
              users: {
                where: {
                  role: 'SENDER',
                  status: { in: [UserStatus.ACTIVE, UserStatus.PENDING] },
                },
                select: { id: true, email: true },
                take: 10,
              },
            },
          },
        },
      }),
      row.tripId && this.prisma.tripStopProgress?.findMany
        ? this.prisma.tripStopProgress.findMany({
            where: { tripId: row.tripId },
            select: { jobStopId: true, podStatus: true, exitedAt: true },
          })
        : Promise.resolve(
            [] as Array<{
              jobStopId: string;
              podStatus?: string | null;
              exitedAt?: Date | null;
            }>,
          ),
    ]);

    const carrierEmails = [
      ...(company?.users.map((u) => u.email) ?? []),
      ...(company?.email ? [company.email] : []),
    ];
    const carrierUserIds =
      company?.users.map((u) => u.id).filter((id): id is string => Boolean(id)) ?? [];
    const senderEmail =
      job?.senderCompany?.users[0]?.email ??
      job?.senderCompany?.email ??
      null;
    const completedStopIds = new Set(
      (completedProgress ?? [])
        .filter((sp) => sp.podStatus === 'FINALIZED' || sp.podStatus === undefined)
        .map((sp) => sp.jobStopId),
    );
    const completedPickupStopIds = new Set(
      (completedProgress ?? [])
        .filter((sp) => Boolean((sp as { exitedAt?: Date | null }).exitedAt))
        .map((sp) => sp.jobStopId),
    );
    const receiverEmails = collectReceiverEmails(job, undefined, {
      completedStopIds,
    });
    const pickupContactEmails = collectPickupContactEmails(job, {
      completedStopIds: completedPickupStopIds,
    });
    const senderUserIds =
      job?.senderCompany?.users.map((u) => u.id).filter((id): id is string => Boolean(id)) ?? [];
    const senderCompanyId = job?.senderCompanyId ?? job?.senderCompany?.id ?? null;

    return {
      driverEmail: reporter?.email ?? null,
      carrierEmails,
      carrierUserIds,
      senderEmail,
      receiverEmails,
      pickupContactEmails,
      senderUserIds,
      senderCompanyId,
      jobTitle: job?.title ?? row.job?.title ?? '',
      jobId: job?.id ?? row.jobId,
      originRegionId: job?.originRegionId ?? null,
    };
  }
}
