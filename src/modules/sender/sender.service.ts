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
  CompanyStatus,
  CompanyType,
  ComplianceCaseStatus,
  ComplianceCaseType,
  ComplianceDocStatus,
  ComplianceDocType,
  NotificationType,
  PlatformRole,
  SenderAccountType,
  SenderAddressRole,
  UserStatus,
} from '@prisma/client';
import type { AppEnv } from '../../config/env.validation';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { AttributionService } from '../../common/services/attribution.service';
import {
  AuditAction,
  type SenderPaymentConfirmInput,
  type SenderProfileInput,
  type SenderRegisterInput,
  type SenderSavedAddressCreateInput,
  type SenderSubmitVerificationInput,
} from '../../shared/types';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuLocalityService } from '../geolocation/au-locality.service';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { NotificationsService } from '../notifications/notifications.service';
import { companyHasMockSenderPayment } from '../payments/stripe-mock-ids.util';
import { StripeService } from '../payments/stripe.service';

type CompanyInvoiceShape = {
  invoiceLegalName: string | null;
  invoiceAddressLine1: string | null;
  invoiceSuburb: string | null;
  invoiceState: string | null;
  invoicePostcode: string | null;
};

@Injectable()
export class SenderService {
  private readonly logger = new Logger(SenderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly stripe: StripeService,
    private readonly config: ConfigService<AppEnv, true>,
    private readonly notifications: NotificationsService,
    private readonly attribution: AttributionService,
    @Optional() private readonly inbox?: InAppNotificationsService,
    @Optional() private readonly localities?: AuLocalityService,
  ) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  private async requireSender(principal: AuthenticatedPrincipal) {
    if (principal.kind !== 'user' || principal.role !== 'SENDER') {
      throw new ForbiddenException('Sender principal required');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: {
        company: {
          include: {
            homeRegion: true,
            complianceCases: {
              orderBy: { createdAt: 'desc' },
              take: 3,
            },
          },
        },
      },
    });
    if (!user?.company || user.company.type !== CompanyType.SENDER) {
      throw new NotFoundException('Sender company not found');
    }
    return user;
  }

  private invoiceComplete(company: CompanyInvoiceShape) {
    return Boolean(
      company.invoiceLegalName &&
        company.invoiceAddressLine1 &&
        company.invoiceSuburb &&
        company.invoiceState &&
        company.invoicePostcode,
    );
  }

  private goNoGo(company: {
    status: CompanyStatus;
    paymentReady: boolean;
  } & CompanyInvoiceShape) {
    const blocked =
      company.status === CompanyStatus.REJECTED ||
      company.status === CompanyStatus.SUSPENDED;
    const opsApproved =
      company.status === CompanyStatus.PENDING_PAYMENT ||
      company.status === CompanyStatus.ACTIVE;
    const invoiceOk = this.invoiceComplete(company);
    const active = company.status === CompanyStatus.ACTIVE;
    /** Live marketplace publish — Ops approved + invoice (payment is accept-time). */
    const canPublishLive = opsApproved && invoiceOk;
    return {
      opsApproved,
      invoiceComplete: invoiceOk,
      paymentReady: company.paymentReady,
      accountActive: active,
      /** Create/update DRAFT jobs before KYB/KYC completes. */
      canDraft: !blocked,
      canPublishLive,
      /** Alias of canPublishLive (legacy clients / error payloads). */
      canBook: canPublishLive,
    };
  }

  private wizardStep(
    company: {
      status: CompanyStatus;
      senderAccountType: SenderAccountType | null;
      paymentReady: boolean;
    } & CompanyInvoiceShape,
  ): string {
    if (company.status === CompanyStatus.REJECTED) return 'rejected';
    if (company.status === CompanyStatus.SUSPENDED) return 'suspended';
    if (
      company.status === CompanyStatus.ACTIVE ||
      company.status === CompanyStatus.PENDING_PAYMENT
    ) {
      return 'complete';
    }
    if (
      company.status === CompanyStatus.PENDING_REVIEW ||
      company.status === CompanyStatus.PENDING_VERIFICATION
    ) {
      return 'waiting_ops';
    }
    // INFO_REQUESTED / DRAFT — editable wizard steps
    if (!company.senderAccountType) return 'account_type';
    if (!this.invoiceComplete(company)) return 'invoice';
    return 'documents';
  }

  /**
   * Live Stripe: clear mock Customer/PM flags so ACTIVE senders reopen Payment.
   * Returns updated row when mutated, otherwise null.
   */
  private async clearMockSenderPaymentIfLive(company: {
    id: string;
    paymentReady: boolean;
    stripeCustomerId: string | null;
    stripeDefaultPaymentMethodId: string | null;
  }) {
    if (this.stripe.isMockMode()) return null;
    if (!companyHasMockSenderPayment(company)) return null;
    return this.prisma.company.update({
      where: { id: company.id },
      data: {
        stripeCustomerId: null,
        stripeDefaultPaymentMethodId: null,
        paymentReady: false,
      },
    });
  }

  private async maybeNotifyPaymentSetupRequired(userId: string, companyId: string) {
    if (!this.inbox) return;
    const existing = await this.prisma.notification.findFirst({
      where: { userId, type: NotificationType.PAYMENT_SETUP_REQUIRED },
      select: { id: true },
    });
    if (existing) return;
    void this.inbox.notifyUsers({
      userIds: [userId],
      type: NotificationType.PAYMENT_SETUP_REQUIRED,
      title: 'Set up payment to keep booking',
      body: 'Add a live card on Sender onboarding. Mock/practice cards no longer work.',
      href: '/sender/onboarding',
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

  async register(input: SenderRegisterInput, meta?: { ipHash?: string }) {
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
      CompanyType.SENDER,
    );
    const defaultRegion = await this.resolveDefaultRegion();
    const homeRegionId = resolved.homeRegionId ?? defaultRegion?.id ?? null;

    const acceptedAt = new Date();
    const tosVersion = process.env.TOS_ACTIVE_VERSION?.trim() || 'v1.0-prelaunch';

    const createCompanyAndUser = async (
      tx: Pick<PrismaService, 'company' | 'user'>,
    ) => {
      const createdCompany = await tx.company.create({
        data: {
          type: CompanyType.SENDER,
          status: CompanyStatus.DRAFT,
          legalName: input.name,
          email: input.email,
          phone: input.phone,
          alternateEmail: input.alternateEmail ?? null,
          alternatePhone: input.alternatePhone ?? null,
          homeRegionId,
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
          role: PlatformRole.SENDER,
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
      action: AuditAction.SENDER_REGISTERED,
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
        accountType: 'SENDER',
      })
      .catch((error: unknown) => {
        this.logger.error(
          `Failed to send sender registration email for ${user.email}`,
          error instanceof Error ? error.stack : String(error),
        );
      });

    return {
      ok: true,
      message: 'Sender registered. Request an OTP to sign in and continue onboarding.',
      userId: user.id,
      companyId: company.id,
      email: user.email,
    };
  }

  async getOnboarding(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireSender(principal);
    let company = user.company!;
    const cleared = await this.clearMockSenderPaymentIfLive(company);
    if (cleared) {
      company = {
        ...company,
        paymentReady: cleared.paymentReady,
        stripeCustomerId: cleared.stripeCustomerId,
        stripeDefaultPaymentMethodId: cleared.stripeDefaultPaymentMethodId,
      };
    }
    const latestCase = company.complianceCases[0] ?? null;
    const goNoGo = this.goNoGo(company);
    const step = this.wizardStep(company);
    return {
      step,
      paymentRepairRequired: false,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        phone: user.phone,
      },
      company: {
        id: company.id,
        status: company.status,
        legalName: company.legalName,
        tradingName: company.tradingName,
        abn: company.abn,
        acn: company.acn,
        senderAccountType: company.senderAccountType,
        invoiceLegalName: company.invoiceLegalName,
        invoiceAddressLine1: company.invoiceAddressLine1,
        invoiceSuburb: company.invoiceSuburb,
        invoiceState: company.invoiceState,
        invoicePostcode: company.invoicePostcode,
        gstRegistered: company.gstRegistered,
        paymentReady: company.paymentReady,
        stripeCustomerId: company.stripeCustomerId,
        homeRegionCode: company.homeRegion?.code ?? null,
      },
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
    };
  }

  async updateProfile(principal: AuthenticatedPrincipal, input: SenderProfileInput) {
    this.ensureDatabase();
    const user = await this.requireSender(principal);
    const company = user.company!;

    if (
      company.status !== CompanyStatus.DRAFT &&
      company.status !== CompanyStatus.INFO_REQUESTED
    ) {
      throw new BadRequestException('Profile can only be edited in draft or info-requested');
    }

    const region = await this.prisma.region.findUnique({
      where: { code: input.homeRegionCode },
    });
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

    const invoicePatch =
      input.invoiceLegalName !== undefined
        ? {
            invoiceLegalName: input.invoiceLegalName,
            invoiceAddressLine1: input.invoiceAddressLine1,
            invoiceSuburb: input.invoiceSuburb,
            invoiceState: input.invoiceState,
            invoicePostcode: input.invoicePostcode,
            gstRegistered: input.gstRegistered ?? false,
          }
        : {};

    if (
      input.accountType === 'BUSINESS' &&
      input.abn === undefined &&
      !company.abn
    ) {
      throw new BadRequestException({
        message: 'ABN is required for business senders',
        code: 'ABN_REQUIRED',
      });
    }

    await this.prisma.company.update({
      where: { id: company.id },
      data: {
        senderAccountType: input.accountType as SenderAccountType,
        legalName: input.legalName,
        tradingName: input.tradingName,
        ...(input.abn !== undefined ? { abn: input.abn || null } : {}),
        ...(input.acn !== undefined ? { acn: input.acn } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        homeRegionId: region.id,
        ...invoicePatch,
      },
    });

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        name: input.legalName,
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.SENDER_PROFILE_UPDATED,
      actorUserId: user.id,
      entityType: 'Company',
      entityId: company.id,
      metadata: { accountType: input.accountType },
    });

    return this.getOnboarding(principal);
  }

  async submitVerification(
    principal: AuthenticatedPrincipal,
    input: SenderSubmitVerificationInput,
  ) {
    this.ensureDatabase();
    const user = await this.requireSender(principal);
    const company = user.company!;

    if (!company.senderAccountType) {
      throw new BadRequestException('Set account type before submitting');
    }
    if (!this.invoiceComplete(company)) {
      throw new BadRequestException('Complete invoice profile before submitting');
    }

    const caseType =
      company.senderAccountType === SenderAccountType.BUSINESS
        ? ComplianceCaseType.SENDER_KYB
        : ComplianceCaseType.SENDER_KYC;

    const open = await this.prisma.complianceCase.findFirst({
      where: {
        companyId: company.id,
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

    if (caseType === ComplianceCaseType.SENDER_KYB) {
      const hasAbnDoc = docs.some((d) => d.docType === ComplianceDocType.ABN_EXTRACT);
      if (!hasAbnDoc && !company.abn) {
        throw new BadRequestException('Business sender requires ABN extract or ABN on profile');
      }
    } else {
      const hasId = docs.some((d) => d.docType === ComplianceDocType.GOVERNMENT_ID);
      if (!hasId) {
        throw new BadRequestException('Individual sender requires GOVERNMENT_ID');
      }
    }

    const created = await this.prisma.$transaction(async (tx) => {
      let complianceCase = open;
      if (complianceCase?.status === ComplianceCaseStatus.INFO_REQUESTED) {
        complianceCase = await tx.complianceCase.update({
          where: { id: complianceCase.id },
          data: {
            status: ComplianceCaseStatus.OPEN,
            caseType,
            decisionNote: null,
            submittedByUserId: user.id,
          },
        });
      } else {
        complianceCase = await tx.complianceCase.create({
          data: {
            companyId: company.id,
            caseType,
            status: ComplianceCaseStatus.OPEN,
            regionId: company.homeRegionId,
            submittedByUserId: user.id,
          },
        });
      }
      await tx.complianceDocument.updateMany({
        where: { id: { in: input.documentIds } },
        data: { caseId: complianceCase.id, status: ComplianceDocStatus.UNDER_REVIEW },
      });
      // Initial KYB only — do not demote ACTIVE / PENDING_PAYMENT on re-submit.
      if (
        company.status !== CompanyStatus.ACTIVE &&
        company.status !== CompanyStatus.PENDING_PAYMENT
      ) {
        await tx.company.update({
          where: { id: company.id },
          data: { status: CompanyStatus.PENDING_REVIEW },
        });
      }
      return complianceCase;
    });

    await this.audit.recordPlatform({
      action: AuditAction.COMPLIANCE_SUBMITTED,
      actorUserId: user.id,
      entityType: 'ComplianceCase',
      entityId: created.id,
      metadata: { caseType, documentIds: input.documentIds },
    });

    if (this.inbox) {
      const legalName = company.legalName || 'Sender';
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
          ? 'Sender re-submitted documents after info requested.'
          : 'Sender verification submitted for Ops review.',
      });
    }

    return this.getOnboarding(principal);
  }

  /** Saved default card summary for Account → Payment method. */
  async getPaymentMethod(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireSender(principal);
    let company = user.company!;
    const cleared = await this.clearMockSenderPaymentIfLive(company);
    if (cleared) company = { ...company, ...cleared };

    const paymentMethodId = company.stripeDefaultPaymentMethodId;
    if (!company.paymentReady || !paymentMethodId) {
      return {
        paymentReady: false,
        paymentMethodId: null,
        brand: null,
        last4: null,
        expMonth: null,
        expYear: null,
        mock: this.stripe.isMockMode(),
      };
    }

    const summary = await this.stripe.retrievePaymentMethodSummary(paymentMethodId);
    return {
      paymentReady: true,
      paymentMethodId,
      brand: summary?.brand ?? null,
      last4: summary?.last4 ?? null,
      expMonth: summary?.expMonth ?? null,
      expYear: summary?.expYear ?? null,
      mock: summary?.mock ?? this.stripe.isMockMode(),
    };
  }

  async createPaymentSetup(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireSender(principal);
    const company = user.company!;

    if (
      company.status !== CompanyStatus.PENDING_PAYMENT &&
      company.status !== CompanyStatus.ACTIVE
    ) {
      throw new BadRequestException('Payment setup available only after Ops approve');
    }
    if (!this.invoiceComplete(company)) {
      throw new BadRequestException('Invoice profile incomplete');
    }

    let customerId = company.stripeCustomerId;
    // Live mode: replace mock Customer ids so SetupIntent can succeed.
    if (
      customerId &&
      companyHasMockSenderPayment({ stripeCustomerId: customerId }) &&
      !this.stripe.isMockMode()
    ) {
      customerId = null;
    }
    if (!customerId) {
      const customer = await this.stripe.createCustomer({
        email: user.email,
        // invoiceComplete() already requires invoiceLegalName
        name: company.invoiceLegalName!,
        metadata: { companyId: company.id, userId: user.id },
      });
      customerId = customer.id;
      await this.prisma.company.update({
        where: { id: company.id },
        data: {
          stripeCustomerId: customerId,
          stripeDefaultPaymentMethodId: null,
          paymentReady: false,
        },
      });
    }

    const setup = await this.stripe.createSetupIntent(customerId);

    await this.audit.recordPlatform({
      action: AuditAction.SENDER_PAYMENT_SETUP,
      actorUserId: user.id,
      entityType: 'Company',
      entityId: company.id,
      metadata: { setupIntentId: setup.id, mock: setup.mock },
    });

    return {
      customerId,
      setupIntentId: setup.id,
      clientSecret: setup.clientSecret,
      mock: setup.mock,
      publishableKey: this.config.get('STRIPE_PUBLISHABLE_KEY', { infer: true }) ?? null,
    };
  }

  async confirmPayment(principal: AuthenticatedPrincipal, input: SenderPaymentConfirmInput) {
    this.ensureDatabase();
    const user = await this.requireSender(principal);
    const company = user.company!;

    if (
      company.status !== CompanyStatus.PENDING_PAYMENT &&
      company.status !== CompanyStatus.ACTIVE
    ) {
      throw new BadRequestException(
        'Payment confirm available only after Ops approve (PENDING_PAYMENT or ACTIVE repair)',
      );
    }
    if (!company.stripeCustomerId) {
      throw new BadRequestException('Call payment setup first');
    }
    // Live Stripe with leftover mock Customer/PM: force setup again (creates real Customer).
    if (!this.stripe.isMockMode() && companyHasMockSenderPayment(company)) {
      throw new BadRequestException('Call payment setup first');
    }
    if (!this.invoiceComplete(company)) {
      throw new BadRequestException('Invoice profile incomplete');
    }

    const pmId = input.paymentMethodId ?? (this.stripe.isMockMode() ? 'pm_mock_default' : '');
    if (!pmId) {
      throw new BadRequestException('paymentMethodId is required when Stripe is live');
    }

    const attached = await this.stripe.attachPaymentMethod({
      customerId: company.stripeCustomerId,
      paymentMethodId: pmId,
    });

    const activating = company.status === CompanyStatus.PENDING_PAYMENT;
    await this.prisma.company.update({
      where: { id: company.id },
      data: {
        stripeDefaultPaymentMethodId: attached.paymentMethodId,
        paymentReady: true,
        ...(activating ? { status: CompanyStatus.ACTIVE } : {}),
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.SENDER_PAYMENT_READY,
      actorUserId: user.id,
      entityType: 'Company',
      entityId: company.id,
      metadata: {
        paymentMethodId: attached.paymentMethodId,
        mock: attached.mock,
        repair: !activating,
      },
    });
    if (activating) {
      await this.audit.recordPlatform({
        action: AuditAction.SENDER_ACTIVATED,
        actorUserId: user.id,
        entityType: 'Company',
        entityId: company.id,
      });
    }

    return this.getOnboarding(principal);
  }

  async getBookingEligibility(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireSender(principal);
    const goNoGo = this.goNoGo(user.company!);
    const blockers: string[] = [];
    if (!goNoGo.canDraft) blockers.push('COMPANY_BLOCKED');
    if (!goNoGo.opsApproved) blockers.push('OPS_APPROVAL_REQUIRED');
    if (!goNoGo.invoiceComplete) blockers.push('INVOICE_INCOMPLETE');
    return {
      canDraft: goNoGo.canDraft,
      canPublishLive: goNoGo.canPublishLive,
      canBook: goNoGo.canPublishLive,
      goNoGo,
      blockers,
      companyStatus: user.company!.status,
    };
  }

  async listSavedAddresses(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    const user = await this.requireSender(principal);
    const items = await this.prisma.senderSavedAddress.findMany({
      where: { companyId: user.company!.id },
      orderBy: [{ isDefaultPickup: 'desc' }, { createdAt: 'desc' }],
      take: 50,
    });
    return { items };
  }

  async createSavedAddress(
    principal: AuthenticatedPrincipal,
    input: SenderSavedAddressCreateInput,
  ) {
    this.ensureDatabase();
    const user = await this.requireSender(principal);
    const companyId = user.company!.id;
    const state = input.state.trim().toUpperCase();
    let lat = input.lat ?? null;
    let lng = input.lng ?? null;
    if ((lat == null || lng == null) && this.localities) {
      const resolved = this.localities.resolveCoordinates({
        suburb: input.suburb,
        state,
        postcode: input.postcode,
      });
      lat = resolved.lat;
      lng = resolved.lng;
    }
    const created = await this.prisma.$transaction(async (tx) => {
      if (input.isDefaultPickup) {
        await tx.senderSavedAddress.updateMany({
          where: { companyId, isDefaultPickup: true },
          data: { isDefaultPickup: false },
        });
      }
      return tx.senderSavedAddress.create({
        data: {
          companyId,
          label: input.label.trim(),
          role: input.role as SenderAddressRole,
          addressLine: input.addressLine.trim(),
          suburb: input.suburb.trim(),
          state,
          postcode: input.postcode.trim(),
          lat,
          lng,
          defaultContactName: input.defaultContactName?.trim() || null,
          defaultContactPhone: input.defaultContactPhone?.trim() || null,
          defaultContactEmail: input.defaultContactEmail?.trim() || null,
          isDefaultPickup: Boolean(input.isDefaultPickup),
        },
      });
    });
    return created;
  }

  async deleteSavedAddress(principal: AuthenticatedPrincipal, id: string) {
    this.ensureDatabase();
    const user = await this.requireSender(principal);
    const existing = await this.prisma.senderSavedAddress.findFirst({
      where: { id, companyId: user.company!.id },
    });
    if (!existing) throw new NotFoundException('Saved address not found');
    await this.prisma.senderSavedAddress.delete({ where: { id: existing.id } });
    return { deleted: true, id: existing.id };
  }
}
