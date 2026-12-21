import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CompanyStatus,
  CompanyType,
  ComplianceCaseStatus,
  ComplianceCaseType,
  ComplianceDocStatus,
  ComplianceDocType,
  DriverStatus,
  NotificationType,
  PlatformRole,
  UserStatus,
  VehicleFuelLogSource,
  VehicleMaintenanceCause,
  VehicleStatus,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import type { AppEnv } from '../../config/env.validation';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { hashValue } from '../../common/utils/crypto';
import {
  AuditAction,
  type DriverAcceptInviteInput,
  type DriverDefectReportInput,
  type DriverFuelLogInput,
  type DriverProfileInput,
} from '../../shared/types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { NotificationsService } from '../notifications/notifications.service';
import { hasUsableDriverLicenceDocument } from '../jobs/assignment-gates';

/**
 * Document statuses accepted when a driver submits onboarding/renewal files for Ops review
 * (UPLOADED right after confirm, UNDER_REVIEW once attached to a carrier review case,
 * or APPROVED when retaining an already-verified document).
 * Operational assignability gates still strictly require USABLE_COMPLIANCE_DOC_STATUSES (APPROVED only).
 */
const SUBMITTED_DRIVER_DOC_STATUSES: ComplianceDocStatus[] = [
  ComplianceDocStatus.UPLOADED,
  ComplianceDocStatus.UNDER_REVIEW,
  ComplianceDocStatus.APPROVED,
];

@Injectable()
export class DriverService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService<AppEnv, true>,
    @Optional() private readonly inbox?: InAppNotificationsService,
  ) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  inviteTtlHours() {
    return this.config.get('DRIVER_INVITE_TTL_HOURS', { infer: true });
  }

  inviteBaseUrl() {
    return this.config.get('ADMIN_APP_URL', { infer: true }).replace(/\/$/, '');
  }

  createInviteToken() {
    const raw = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + this.inviteTtlHours() * 60 * 60 * 1000);
    return { raw, hash: hashValue(raw), expiresAt };
  }

  inviteUrl(rawToken: string) {
    return `${this.inviteBaseUrl()}/driver/invite/${rawToken}`;
  }

  async sendInviteMail(params: {
    email: string;
    name: string;
    companyName: string;
    rawToken: string;
  }) {
    return this.notifications.sendDriverInviteEmail({
      to: params.email,
      driverName: params.name,
      companyName: params.companyName,
      inviteUrl: this.inviteUrl(params.rawToken),
      expiresHours: this.inviteTtlHours(),
    });
  }

  private hasPersonalDetails(driver: {
    emergencyContactName: string | null;
    emergencyContactPhone: string | null;
    addressLine1: string | null;
    suburb: string | null;
    state: string | null;
    postcode: string | null;
  }) {
    return Boolean(
      driver.emergencyContactName?.trim() &&
        driver.emergencyContactPhone?.trim() &&
        driver.addressLine1?.trim() &&
        driver.suburb?.trim() &&
        driver.state?.trim() &&
        driver.postcode?.trim(),
    );
  }

  private wizardStep(
    driver: {
      status: DriverStatus;
      inviteAcceptedAt: Date | null;
      licenceNo: string | null;
      licenceClass: string | null;
      licenceExpiry: Date | null;
      nhvrAcknowledgedAt: Date | null;
      emergencyContactName: string | null;
      emergencyContactPhone: string | null;
      addressLine1: string | null;
      suburb: string | null;
      state: string | null;
      postcode: string | null;
    },
    user: { name: string | null; phone: string | null },
  ) {
    if (driver.status === DriverStatus.ACTIVE) return 'complete';
    if (driver.status === DriverStatus.SUSPENDED) return 'suspended';
    if (!driver.inviteAcceptedAt) return 'accept';
    const personalOk =
      Boolean(user.name?.trim()) &&
      Boolean(user.phone?.trim()) &&
      this.hasPersonalDetails(driver);
    if (
      !personalOk ||
      !driver.licenceNo ||
      !driver.licenceClass ||
      !driver.licenceExpiry ||
      !driver.nhvrAcknowledgedAt
    ) {
      return 'licence';
    }
    return 'complete';
  }

  private goNoGo(
    driver: {
      status: DriverStatus;
      companyId: string | null;
      licenceClass: string | null;
      licenceExpiry: Date | null;
      nhvrAcknowledgedAt: Date | null;
      emergencyContactName: string | null;
      emergencyContactPhone: string | null;
      addressLine1: string | null;
      suburb: string | null;
      state: string | null;
      postcode: string | null;
    },
    opts?: {
      licenceDocumentUploaded?: boolean;
      userName?: string | null;
      userPhone?: string | null;
    },
  ) {
    const linked = Boolean(driver.companyId);
    const licenceOk =
      Boolean(driver.licenceClass) &&
      Boolean(driver.licenceExpiry) &&
      (driver.licenceExpiry as Date) > new Date();
    const nhvrOk = Boolean(driver.nhvrAcknowledgedAt);
    const licenceDocumentUploaded = opts?.licenceDocumentUploaded ?? false;
    const personalDetailsComplete =
      Boolean(opts?.userName?.trim()) &&
      Boolean(opts?.userPhone?.trim()) &&
      this.hasPersonalDetails(driver);
    const active = driver.status === DriverStatus.ACTIVE;
    return {
      companyLinked: linked,
      licenceValid: licenceOk,
      licenceDocumentUploaded,
      nhvrAcknowledged: nhvrOk,
      personalDetailsComplete,
      active,
      // Personal details are mandatory on submitProfile; already-ACTIVE drivers stay assignable.
      canBeAssigned: linked && active && licenceOk && nhvrOk && licenceDocumentUploaded,
      tripApisNote: 'Trip execution APIs are live — use GET /trips/mine and trip detail gates',
    };
  }

  private async requireDriver(principal: AuthenticatedPrincipal) {
    if (principal.kind !== 'user' || principal.role !== 'DRIVER') {
      throw new ForbiddenException('Driver principal required');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: {
        driver: {
          include: {
            company: { select: { id: true, legalName: true, status: true } },
          },
        },
      },
    });
    if (!user?.driver) {
      throw new NotFoundException('Driver profile not found');
    }
    return user;
  }

  async peekInvite(token: string) {
    this.ensureDatabase();
    const hash = hashValue(token.trim());
    const driver = await this.prisma.driver.findFirst({
      where: { inviteTokenHash: hash },
      include: {
        user: { select: { email: true, name: true } },
        company: { select: { legalName: true } },
      },
    });
    if (!driver) {
      throw new NotFoundException('Invite not found');
    }
    const consumed = Boolean(driver.inviteAcceptedAt);
    const expired = !consumed && (!driver.inviteExpiresAt || driver.inviteExpiresAt < new Date());
    return {
      email: driver.user.email,
      name: driver.user.name,
      companyName: driver.company?.legalName ?? 'Unknown company',
      status: driver.status,
      expired,
      consumed,
      canAccept: !expired && !consumed && driver.status === DriverStatus.INVITED,
    };
  }

  async acceptInvite(input: DriverAcceptInviteInput) {
    this.ensureDatabase();
    const hash = hashValue(input.token.trim());
    const driver = await this.prisma.driver.findFirst({
      where: { inviteTokenHash: hash },
      include: {
        user: true,
        company: { select: { legalName: true } },
      },
    });
    if (!driver) {
      throw new NotFoundException('Invite not found');
    }
    if (driver.inviteAcceptedAt) {
      throw new BadRequestException('Invite already accepted');
    }
    if (!driver.inviteExpiresAt || driver.inviteExpiresAt < new Date()) {
      throw new BadRequestException('Invite expired — ask carrier to resend');
    }
    if (driver.status !== DriverStatus.INVITED) {
      throw new BadRequestException('Invite no longer valid');
    }

    await this.prisma.$transaction([
      this.prisma.driver.update({
        where: { id: driver.id },
        data: {
          inviteAcceptedAt: new Date(),
          status: DriverStatus.PENDING_REVIEW,
        },
      }),
      this.prisma.user.update({
        where: { id: driver.userId },
        data: { status: UserStatus.ACTIVE },
      }),
    ]);

    await this.audit.recordPlatform({
      action: AuditAction.DRIVER_INVITE_ACCEPTED,
      actorUserId: driver.userId,
      entityType: 'Driver',
      entityId: driver.id,
      metadata: { email: driver.user.email },
    });

    return {
      email: driver.user.email,
      companyName: driver.company?.legalName ?? 'Unknown company',
      message: 'Invite accepted — request OTP to sign in, then complete licence & safety acknowledgement',
      next: 'otp_login',
    };
  }

  async getOnboarding(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireDriver(principal);
    const driver = user.driver!;
    const now = new Date();
    const [licenceDocumentApproved, submittedLicenceDoc, bfmDoc, dgDoc] =
      await Promise.all([
        hasUsableDriverLicenceDocument(this.prisma, driver.id, now),
        this.prisma.complianceDocument?.findFirst
          ? this.prisma.complianceDocument.findFirst({
              where: {
                driverId: driver.id,
                docType: ComplianceDocType.DRIVER_LICENCE,
                status: { in: SUBMITTED_DRIVER_DOC_STATUSES },
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
              },
              select: { id: true },
            })
          : Promise.resolve(null),
        this.prisma.complianceDocument?.findFirst
          ? this.prisma.complianceDocument.findFirst({
              where: {
                driverId: driver.id,
                docType: ComplianceDocType.BFM_CERTIFICATE,
                status: { in: SUBMITTED_DRIVER_DOC_STATUSES },
              },
              orderBy: { updatedAt: 'desc' },
              select: { id: true, status: true, expiresAt: true },
            })
          : Promise.resolve(null),
        this.prisma.complianceDocument?.findFirst
          ? this.prisma.complianceDocument.findFirst({
              where: {
                driverId: driver.id,
                docType: ComplianceDocType.DG_LICENCE,
                status: { in: SUBMITTED_DRIVER_DOC_STATUSES },
              },
              orderBy: { updatedAt: 'desc' },
              select: { id: true, status: true, expiresAt: true },
            })
          : Promise.resolve(null),
      ]);
    const licenceDocumentSubmitted = Boolean(submittedLicenceDoc);
    const goNoGo = this.goNoGo(driver, {
      licenceDocumentUploaded: licenceDocumentApproved,
      userName: user.name,
      userPhone: user.phone,
    });
    let step = this.wizardStep(driver, { name: user.name, phone: user.phone });
    // Stay on licence until a submitted DRIVER_LICENCE file exists (even if fields + NHVR are set).
    if (
      !licenceDocumentSubmitted &&
      driver.inviteAcceptedAt &&
      driver.status !== DriverStatus.SUSPENDED &&
      step !== 'accept'
    ) {
      step = 'licence';
    }
    return {
      step,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        phone: user.phone,
      },
      driver: {
        id: driver.id,
        status: driver.status,
        licenceNo: driver.licenceNo,
        licenceClass: driver.licenceClass,
        licenceExpiry: driver.licenceExpiry,
        operatingScope: driver.operatingScope,
        nhvrAcknowledgedAt: driver.nhvrAcknowledgedAt,
        inviteAcceptedAt: driver.inviteAcceptedAt,
        emergencyContactName: driver.emergencyContactName,
        emergencyContactPhone: driver.emergencyContactPhone,
        addressLine1: driver.addressLine1,
        suburb: driver.suburb,
        state: driver.state,
        postcode: driver.postcode,
        facePhotoDocumentId:
          (driver as { facePhotoDocumentId?: string | null }).facePhotoDocumentId ??
          null,
        bfmDocument: bfmDoc
          ? { id: bfmDoc.id, status: bfmDoc.status, expiresAt: bfmDoc.expiresAt }
          : null,
        dgDocument: dgDoc
          ? { id: dgDoc.id, status: dgDoc.status, expiresAt: dgDoc.expiresAt }
          : null,
      },
      company: driver.company
        ? { id: driver.company.id, legalName: driver.company.legalName, status: driver.company.status }
        : null,
      goNoGo,
    };
  }

  async submitProfile(principal: AuthenticatedPrincipal, input: DriverProfileInput) {
    this.ensureDatabase();
    const user = await this.requireDriver(principal);
    const driver = user.driver!;
    if (!driver.companyId) {
      throw new ForbiddenException('Driver must be linked to a transport company');
    }
    if (!driver.inviteAcceptedAt && driver.status === DriverStatus.INVITED) {
      throw new BadRequestException('Accept invite first');
    }

    const expiry =
      input.licenceExpiry.length === 10
        ? new Date(`${input.licenceExpiry}T23:59:59.000Z`)
        : new Date(input.licenceExpiry);
    if (Number.isNaN(expiry.getTime()) || expiry <= new Date()) {
      throw new BadRequestException('licenceExpiry must be a future date');
    }

    const doc = await this.prisma.complianceDocument.findFirst({
      where: {
        id: input.licenceDocumentId,
        driverId: driver.id,
        docType: ComplianceDocType.DRIVER_LICENCE,
        status: { in: SUBMITTED_DRIVER_DOC_STATUSES },
      },
    });
    if (!doc) {
      throw new BadRequestException({
        message: 'Usable DRIVER_LICENCE document required before activation',
        code: 'DRIVER_LICENCE_DOC_REQUIRED',
      });
    }

    let facePhotoDocumentId: string | null = null;
    if (input.facePhotoDocumentId) {
      const face = await this.prisma.complianceDocument.findFirst({
        where: {
          id: input.facePhotoDocumentId,
          driverId: driver.id,
          docType: ComplianceDocType.SELFIE,
          status: { in: SUBMITTED_DRIVER_DOC_STATUSES },
        },
      });
      if (!face) {
        throw new BadRequestException({
          message: 'Usable SELFIE document required when facePhotoDocumentId is set',
          code: 'DRIVER_FACE_PHOTO_INVALID',
        });
      }
      facePhotoDocumentId = face.id;
    }

    if (input.bfmDocumentId) {
      const bfm = await this.prisma.complianceDocument.findFirst({
        where: {
          id: input.bfmDocumentId,
          driverId: driver.id,
          docType: ComplianceDocType.BFM_CERTIFICATE,
          status: { in: SUBMITTED_DRIVER_DOC_STATUSES },
        },
      });
      if (!bfm) {
        throw new BadRequestException({
          message: 'Usable BFM_CERTIFICATE document required when bfmDocumentId is set',
          code: 'DRIVER_BFM_DOC_INVALID',
        });
      }
    }

    if (input.dgDocumentId) {
      const dg = await this.prisma.complianceDocument.findFirst({
        where: {
          id: input.dgDocumentId,
          driverId: driver.id,
          docType: ComplianceDocType.DG_LICENCE,
          status: { in: SUBMITTED_DRIVER_DOC_STATUSES },
        },
      });
      if (!dg) {
        throw new BadRequestException({
          message: 'Usable DG_LICENCE document required when dgDocumentId is set',
          code: 'DRIVER_DG_DOC_INVALID',
        });
      }
    }

    const company = await this.prisma.company.findUnique({
      where: { id: driver.companyId },
      select: {
        id: true,
        status: true,
        homeRegionId: true,
        type: true,
        legalName: true,
      },
    });
    const isCarrierCompany = company?.type === CompanyType.CARRIER;
    const isPostKybCarrier =
      isCarrierCompany &&
      (company.status === CompanyStatus.BID_ELIGIBLE ||
        company.status === CompanyStatus.ACTIVE);
    // Proactive licence renewal (QA-CMP-04):
    // Keep an already-ACTIVE driver with an unexpired licence ACTIVE ONLY if licenceClass
    // is unchanged — never allow instant self-upgrade (e.g. C -> MC Road Train) or self-extended
    // live licenceExpiry before Ops approves the renewal document!
    const classChanged =
      Boolean(driver.licenceClass) &&
      input.licenceClass.trim().toUpperCase() !== driver.licenceClass!.trim().toUpperCase();
    const isProactiveRenewal = Boolean(
      driver.status === DriverStatus.ACTIVE &&
        driver.licenceExpiry &&
        driver.licenceExpiry > new Date() &&
        !classChanged,
    );
    const nextStatus =
      isPostKybCarrier && !isProactiveRenewal
        ? DriverStatus.PENDING_REVIEW
        : DriverStatus.ACTIVE;

    const [updated] = await this.prisma.$transaction([
      this.prisma.driver.update({
        where: { id: driver.id },
        data: {
          licenceNo: input.licenceNo,
          // Keep verified licenceClass & licenceExpiry intact during proactive renewal until Ops approves.
          licenceClass: isProactiveRenewal ? driver.licenceClass! : input.licenceClass,
          licenceExpiry: isProactiveRenewal ? driver.licenceExpiry! : expiry,
          nhvrAcknowledgedAt: new Date(),
          emergencyContactName: input.emergencyContactName,
          emergencyContactPhone: input.emergencyContactPhone,
          addressLine1: input.addressLine1,
          suburb: input.suburb,
          state: input.state,
          postcode: input.postcode,
          // Scalar added in migration 20261119220000; cast until prisma generate unlocks.
          ...(facePhotoDocumentId
            ? ({ facePhotoDocumentId } as { facePhotoDocumentId: string })
            : {}),
          status: nextStatus,
        },
      }),
      this.prisma.user.update({
        where: { id: user.id },
        data: {
          name: input.name,
          phone: input.phone,
        },
      }),
    ]);

    await this.audit.recordPlatform({
      action: AuditAction.DRIVER_PROFILE_SUBMITTED,
      actorUserId: user.id,
      entityType: 'Driver',
      entityId: driver.id,
      metadata: {
        licenceClass: input.licenceClass,
        licenceDocumentId: input.licenceDocumentId,
        facePhotoDocumentId,
        status: nextStatus,
        state: input.state,
        postcode: input.postcode,
      },
    });

    if (isCarrierCompany && company) {
      await this.attachDriverLicenceToReviewCase(
        company,
        driver.id,
        input.licenceDocumentId,
      );
    }
    if (!isPostKybCarrier) {
      await this.audit.recordPlatform({
        action: AuditAction.DRIVER_ACTIVATED,
        actorUserId: user.id,
        entityType: 'Driver',
        entityId: updated.id,
        metadata: { auto: true },
      });
    }

    return this.getOnboarding(principal);
  }

  /**
   * Driver licence (and any other driver compliance docs) opens/joins CARRIER_DRIVER_LICENCE
   * for Super Admin review without changing company status.
   */
  private async attachDriverLicenceToReviewCase(
    company: {
      id: string;
      homeRegionId: string | null;
      legalName?: string | null;
    },
    driverId: string,
    documentId: string,
  ) {
    if (!this.prisma.complianceCase?.findFirst) return;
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

    if (!reviewCase) {
      reviewCase = await this.prisma.complianceCase.create({
        data: {
          companyId: company.id,
          caseType: ComplianceCaseType.CARRIER_DRIVER_LICENCE,
          status: ComplianceCaseStatus.OPEN,
          regionId: company.homeRegionId,
        },
      });
    } else if (reviewCase.status === ComplianceCaseStatus.INFO_REQUESTED) {
      reviewCase = await this.prisma.complianceCase.update({
        where: { id: reviewCase.id },
        data: {
          status: ComplianceCaseStatus.OPEN,
          decisionNote: null,
        },
      });
    }

    const orphanDriverDocs =
      (await this.prisma.complianceDocument.findMany({
        where: {
          companyId: company.id,
          driverId: { not: null },
          // Face / profile selfies stay off licence review cases.
          docType: { not: ComplianceDocType.SELFIE },
          status: {
            in: [ComplianceDocStatus.UPLOADED, ComplianceDocStatus.UNDER_REVIEW],
          },
          OR: [{ caseId: null }, { id: documentId }, { driverId }],
        },
        select: { id: true, driverId: true },
      })) ?? [];
    const currentDriverIds = [
      ...new Set([
        documentId,
        ...orphanDriverDocs
          .filter((d) => !d.driverId || d.driverId === driverId)
          .map((d) => d.id),
      ]),
    ];
    await this.prisma.complianceDocument.updateMany({
      where: { id: { in: currentDriverIds } },
      data: {
        caseId: reviewCase.id,
        status: ComplianceDocStatus.UNDER_REVIEW,
        driverId,
      },
    });
    const otherOrphanIds = [
      ...new Set(
        orphanDriverDocs
          .filter((d) => d.driverId && d.driverId !== driverId)
          .map((d) => d.id),
      ),
    ];
    if (otherOrphanIds.length > 0) {
      await this.prisma.complianceDocument.updateMany({
        where: { id: { in: otherOrphanIds } },
        data: {
          caseId: reviewCase.id,
          status: ComplianceDocStatus.UNDER_REVIEW,
        },
      });
    }

    if (this.inbox) {
      void this.inbox.notifyComplianceCaseToOps({
        caseId: reviewCase.id,
        regionId: reviewCase.regionId ?? company.homeRegionId,
        type: NotificationType.DRIVER_LICENCE_REVIEW_OPENED,
        title: `Licence review: ${company.legalName || 'Carrier'}`,
        body: 'Driver licence submitted for Ops review.',
      });
    }
  }

  async getAssignability(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireDriver(principal);
    const licenceDocumentUploaded = await hasUsableDriverLicenceDocument(
      this.prisma,
      user.driver!.id,
    );
    const goNoGo = this.goNoGo(user.driver!, {
      licenceDocumentUploaded,
      userName: user.name,
      userPhone: user.phone,
    });
    return {
      canBeAssigned: goNoGo.canBeAssigned,
      goNoGo,
      reason: !goNoGo.companyLinked
        ? 'ORPHAN_DRIVER'
        : !goNoGo.active
          ? 'DRIVER_NOT_ACTIVE'
          : !goNoGo.licenceValid
            ? 'LICENCE_INVALID'
            : !goNoGo.nhvrAcknowledged
              ? 'NHVR_REQUIRED'
              : !goNoGo.licenceDocumentUploaded
                ? 'DRIVER_LICENCE_DOC_REQUIRED'
                : null,
    };
  }

  /** Used by expiry watchdog */
  async suspendExpiredLicences() {
    if (!this.prisma.isConnected()) {
      return { suspended: 0 };
    }
    const now = new Date();
    const expired = await this.prisma.driver.findMany({
      where: {
        status: DriverStatus.ACTIVE,
        licenceExpiry: { lte: now },
      },
    });
    let suspended = 0;
    for (const d of expired) {
      await this.prisma.driver.update({
        where: { id: d.id },
        data: { status: DriverStatus.SUSPENDED },
      });
      await this.audit.recordPlatform({
        action: AuditAction.DRIVER_SUSPENDED,
        entityType: 'Driver',
        entityId: d.id,
        metadata: { reason: 'licence_expiry', licenceExpiry: d.licenceExpiry },
      });
      suspended += 1;
    }
    return { suspended };
  }

  /**
   * Notifies ACTIVE drivers whose licence expires within `withinDays` (default 14).
   * Deduplicated to at most once per 7 days per driver so hourly watchdogs do not spam.
   */
  async notifyExpiringDriverLicences(
    withinDays = 14,
    now: Date = new Date(),
  ): Promise<{ notified: number }> {
    if (!this.prisma.isConnected() || !this.inbox) {
      return { notified: 0 };
    }
    const cutoff = new Date(now.getTime() + withinDays * 24 * 60 * 60 * 1000);
    const recentWindow = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const expiring = await this.prisma.driver.findMany({
      where: {
        status: DriverStatus.ACTIVE,
        licenceExpiry: { gt: now, lte: cutoff },
      },
      select: { id: true, userId: true, licenceExpiry: true },
      take: 100,
    });

    let notified = 0;
    for (const d of expiring) {
      if (!d.userId || !d.licenceExpiry) continue;
      const alreadyNotified = await this.prisma.notification.findFirst({
        where: {
          userId: d.userId,
          type: NotificationType.DOCUMENT_EXPIRING,
          entityType: 'Driver',
          entityId: d.id,
          createdAt: { gte: recentWindow },
        },
        select: { id: true },
      });
      if (alreadyNotified) continue;

      const daysLeft = Math.max(
        1,
        Math.ceil((d.licenceExpiry.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)),
      );
      const count = await this.inbox.notifyUsersLocalized({
        userIds: [d.userId],
        type: NotificationType.DOCUMENT_EXPIRING,
        titleKey: 'document.expiring.title',
        bodyKey: 'document.expiring.body',
        vars: {
          docLabel: 'driver licence',
          days: daysLeft,
        },
        href: '/driver/onboarding',
        entityType: 'Driver',
        entityId: d.id,
      });
      if (count > 0) notified += 1;
    }

    return { notified };
  }

  private async requireAssignedTripVehicle(
    principal: AuthenticatedPrincipal,
    tripId: string,
  ) {
    this.ensureDatabase();
    const user = await this.requireDriver(principal);
    const driver = user.driver!;
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: {
        id: true,
        jobId: true,
        status: true,
        assignment: {
          select: {
            driverId: true,
            vehicleId: true,
            carrierCompanyId: true,
            vehicle: {
              select: { id: true, registration: true, label: true, status: true },
            },
          },
        },
      },
    });
    if (!trip) throw new NotFoundException('Trip not found');
    if (trip.assignment?.driverId !== driver.id) {
      throw new ForbiddenException('You are not assigned to this trip');
    }
    if (!trip.assignment.vehicleId || !trip.assignment.carrierCompanyId) {
      throw new BadRequestException('Trip has no assigned vehicle');
    }
    return {
      user,
      driver,
      trip,
      vehicleId: trip.assignment.vehicleId,
      companyId: trip.assignment.carrierCompanyId,
      vehicle: trip.assignment.vehicle,
    };
  }

  /** Driver roadside fuel fill-up → writes into carrier VehicleFuelLog (feeds Fleet+ & odometer watchdog). */
  async logTripFuel(
    principal: AuthenticatedPrincipal,
    tripId: string,
    input: DriverFuelLogInput,
  ) {
    const { user, vehicleId, companyId } = await this.requireAssignedTripVehicle(
      principal,
      tripId,
    );
    const driverLabel = user.name?.trim() || user.email;
    const notes = input.notes?.trim()
      ? `[Driver: ${driverLabel}] ${input.notes.trim()}`
      : `[Driver: ${driverLabel}] Roadside fill-up`;

    const row = await this.prisma.vehicleFuelLog.create({
      data: {
        vehicleId,
        companyId,
        liters: input.liters,
        amountAud: input.amountAud,
        odometerKm: input.odometerKm,
        notes,
        loggedAt: new Date(),
        source: VehicleFuelLogSource.MANUAL,
      },
    });
    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_VEHICLE_FUEL_LOGGED,
      actorUserId: user.id,
      entityType: 'VehicleFuelLog',
      entityId: row.id,
      metadata: {
        vehicleId,
        tripId,
        amountAud: input.amountAud,
        liters: input.liters,
        odometerKm: input.odometerKm ?? null,
        loggedBy: 'DRIVER',
      },
    });
    return {
      id: row.id,
      vehicleId: row.vehicleId,
      liters: Number(row.liters),
      amountAud: Number(row.amountAud),
      odometerKm: row.odometerKm,
      loggedAt: row.loggedAt,
    };
  }

  /** Driver defect report → opens VehicleMaintenanceWorkOrder on carrier fleet; UNSAFE also grounds the vehicle. */
  async reportTripDefect(
    principal: AuthenticatedPrincipal,
    tripId: string,
    input: DriverDefectReportInput,
  ) {
    const { user, vehicleId, companyId, vehicle } =
      await this.requireAssignedTripVehicle(principal, tripId);
    const driverLabel = user.name?.trim() || user.email;
    const isUnsafe = input.severity === 'UNSAFE';
    const cause = isUnsafe
      ? VehicleMaintenanceCause.SAFETY_FAIL
      : VehicleMaintenanceCause.MANUAL;
    const noteParts = [
      `[Driver: ${driverLabel}]`,
      `[${input.severity}]`,
      input.summary.trim(),
      input.odometerKm != null ? `(Odo: ${input.odometerKm} km)` : null,
    ].filter(Boolean);
    const notes = noteParts.join(' ');

    if (
      isUnsafe &&
      vehicle &&
      vehicle.status !== VehicleStatus.RETIRED &&
      vehicle.status !== VehicleStatus.DRAFT
    ) {
      await this.prisma.vehicle.update({
        where: { id: vehicleId },
        data: {
          status: VehicleStatus.MAINTENANCE,
          maintenanceCause: cause,
          maintenanceStartedAt: new Date(),
        },
      });
    }

    const workOrder = await this.prisma.vehicleMaintenanceWorkOrder.create({
      data: {
        vehicleId,
        companyId,
        cause,
        notes,
        tripId,
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.CARRIER_VEHICLE_MAINTENANCE_OPENED,
      actorUserId: user.id,
      entityType: 'Vehicle',
      entityId: vehicleId,
      metadata: {
        cause,
        severity: input.severity,
        workOrderId: workOrder.id,
        tripId,
        reportedBy: 'DRIVER',
      },
    });

    if (this.inbox?.userIdsForCompanies) {
      try {
        const carrierUserIds = await this.inbox.userIdsForCompanies({
          companyIds: [companyId],
          roles: [PlatformRole.TRANSPORT_COMPANY],
        });
        if (carrierUserIds.length > 0) {
          const rego = vehicle?.registration || vehicle?.label || vehicleId.slice(0, 8);
          await this.inbox.notifyUsers({
            userIds: carrierUserIds,
            type: NotificationType.TRIP_EXCEPTION,
            title: isUnsafe
              ? `Unsafe vehicle defect reported (${rego})`
              : `Vehicle defect reported (${rego})`,
            body: notes,
            href: '/carrier/fleet',
            entityType: 'VehicleMaintenanceWorkOrder',
            entityId: workOrder.id,
          });
        }
      } catch {
        // non-blocking notification
      }
    }

    return {
      workOrderId: workOrder.id,
      vehicleId,
      severity: input.severity,
      vehicleGrounded: isUnsafe,
    };
  }
}
