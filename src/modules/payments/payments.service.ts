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
  forwardRef,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AssignmentStatus,
  DisputeStatus,
  JobStatus,
  NotificationType,
  PaymentEventStatus,
  PaymentEventType,
  PlatformRole,
  ProposalStatus,
  SettlementLineStatus,
  SettlementRecipientType,
  SurchargeKind,
  SurchargeStatus,
  TripExceptionStatus,
  TripStatus,
  type Prisma,
} from '@prisma/client';
import { hashValue } from '../../common/utils/crypto';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import type { AppEnv } from '../../config/env.validation';
import { AuditAction } from '../../shared/types';
import {
  computeInductionDeadlineAt,
  computeInductionStatus,
} from '../trips/induction-status.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RevenueSplitService } from '../settlements/revenue-split.service';
import { FinancialDocumentsService } from '../settlements/financial-documents.service';
import { AbrService } from '../compliance/abr.service';
import {
  allocateTwoStage,
  applySenderPlatformFee,
  DEFAULT_CLOX_POOL,
} from '../settlements/revenue-split.types';
import { TripsService } from '../trips/trips.service';
import { effectivePlatformGstPercent, splitIncGst } from '../trips/geofence.util';
import {
  isAssignmentPaidAndConfirmed,
  pickPrimaryFarePaymentEvent,
  isAssignmentPendingPayment,
} from '../jobs/assignment-status.util';
import { carrierNetPayoutCents } from '../jobs/job-pricing.util';
import {
  assertCrewNotBusyElsewhere,
  assertDriverAvailabilityForWindow,
  calculateJobExecutionWindow,
} from '../matching/driver-schedule.util';
import {
  isMockStripeCustomerId,
  isMockStripePaymentMethodId,
} from './stripe-mock-ids.util';
import { StripeService } from './stripe.service';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  /** Abandoned SCA / pending accept PaymentIntent TTL before auto-unwind. */
  private static readonly ACCEPT_SCA_TTL_MS = 45 * 60 * 1000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly stripe: StripeService,
    @Inject(forwardRef(() => TripsService))
    private readonly trips: TripsService,
    @Optional() private readonly notifications?: NotificationsService,
    /** Optional so unit specs that construct PaymentsService manually stay valid. */
    @Optional() private readonly config?: ConfigService<AppEnv, true>,
    @Optional() private readonly revenueSplit?: RevenueSplitService,
    @Optional() private readonly inbox?: InAppNotificationsService,
    @Optional() private readonly financialDocs?: FinancialDocumentsService,
    @Optional() private readonly abr?: AbrService,
  ) {}

  private async carrierClearingDays(): Promise<number> {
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
    return this.config?.get('STRIPE_CARRIER_CLEARING_DAYS', { infer: true }) ?? 7;
  }

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  idempotencyKey(jobId: string, proposalId: string) {
    return `accept:${jobId}:${proposalId}`;
  }

  /**
   * Model A accept: create Assignment PENDING + on-session PaymentIntent (idempotent).
   * Sender always confirms in UI (saved/default card or new card); lock after confirm/webhook.
   * Marketplace rescue re-accept may reuse a prior succeeded charge (no new PI).
   */
  async acceptProposal(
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
      include: { company: true },
    });
    if (!user?.companyId || !user.company) {
      throw new NotFoundException('Sender company not found');
    }

    const isLive =
      typeof this.stripe.isMockMode === 'function' ? !this.stripe.isMockMode() : false;
    let stripeCustomerId =
      isLive && isMockStripeCustomerId(user.company.stripeCustomerId)
        ? null
        : user.company.stripeCustomerId;

    if (!stripeCustomerId) {
      const customer = await this.stripe.createCustomer({
        email: user.email,
        name: user.company.legalName || user.name || 'Sender',
        metadata: { companyId: user.company.id, userId: user.id },
      });
      stripeCustomerId = customer.id;
      await this.prisma.company.update({
        where: { id: user.company.id },
        data: {
          stripeCustomerId,
          ...(isLive && isMockStripePaymentMethodId(user.company.stripeDefaultPaymentMethodId)
            ? { stripeDefaultPaymentMethodId: null, paymentReady: false }
            : {}),
        },
      });
    }

    const key = this.idempotencyKey(jobId, proposalId);

    let existing = await this.prisma.paymentEvent.findUnique({
      where: { idempotencyKey: key },
      include: { job: { include: { assignment: true } } },
    });

    // Recover stuck accepts so a fresh attempt can proceed.
    let replayPiStatus: string | null = null;
    if (existing) {
      const assignmentStatus = existing.job?.assignment?.status;
      const locked = isAssignmentPaidAndConfirmed(assignmentStatus);
      const ageMs = Date.now() - new Date(existing.createdAt).getTime();
      const scaTimedOut =
        !locked &&
        ageMs > PaymentsService.ACCEPT_SCA_TTL_MS &&
        existing.stripePaymentIntentId &&
        (existing.status === PaymentEventStatus.PENDING ||
          existing.status === PaymentEventStatus.REQUIRES_ACTION) &&
        assignmentStatus === AssignmentStatus.PENDING;

      const recoverableStatus =
        existing.status === PaymentEventStatus.FAILED ||
        (existing.status === PaymentEventStatus.PENDING &&
          !existing.stripePaymentIntentId) ||
        existing.status === PaymentEventStatus.CANCELLED;

      let deadPi = false;
      let liveSucceeded = false;
      if (
        !locked &&
        !recoverableStatus &&
        existing.stripePaymentIntentId &&
        (existing.status === PaymentEventStatus.PENDING ||
          existing.status === PaymentEventStatus.REQUIRES_ACTION) &&
        assignmentStatus === AssignmentStatus.PENDING
      ) {
        const piStatus = await this.stripe.retrievePaymentIntentStatus(
          existing.stripePaymentIntentId,
        );
        replayPiStatus = piStatus;
        if (piStatus === 'succeeded') {
          liveSucceeded = true;
        } else if (piStatus === 'canceled') {
          deadPi = true;
        } else if (scaTimedOut && piStatus !== 'processing' && piStatus !== 'requires_action') {
          // Timed out and not mid-SCA / processing — safe to unwind.
          deadPi = true;
        }
        // scaTimedOut + requires_action/processing: keep waiting (do not orphan a live charge).
      }

      if (liveSucceeded && existing.stripePaymentIntentId) {
        await this.markPaidAndLock({
          paymentEventId: existing.id,
          paymentIntentId: existing.stripePaymentIntentId,
          source: 'accept_replay_pi_succeeded',
        });
        existing = await this.prisma.paymentEvent.findUnique({
          where: { idempotencyKey: key },
          include: { job: { include: { assignment: true } } },
        });
      } else if (!locked && (recoverableStatus || deadPi)) {
        if (existing.stripePaymentIntentId) {
          await this.stripe.cancelPaymentIntent(existing.stripePaymentIntentId);
        }
        await this.unwindFailedAccept(existing);
        existing = null;
      }
    }

    if (existing) {
      const base = this.buildAcceptResponse(existing, existing.job?.assignment ?? null, true);
      const needsSca =
        existing.status === PaymentEventStatus.REQUIRES_ACTION ||
        existing.status === PaymentEventStatus.PENDING;
      if (needsSca && existing.stripePaymentIntentId) {
        const clientSecret = await this.stripe.retrievePaymentIntentClientSecret(
          existing.stripePaymentIntentId,
        );
        const customerSessionClientSecret = clientSecret
          ? await this.stripe.createCustomerSessionForPaymentElement?.(stripeCustomerId)
          : null;
        return {
          ...base,
          clientSecret,
          ...(customerSessionClientSecret ? { customerSessionClientSecret } : {}),
          publishableKey: this.stripe.publishableKey(),
          ...(replayPiStatus ? { stripeStatus: replayPiStatus } : {}),
          message: 'Idempotent replay — complete SCA with clientSecret if required',
        };
      }
      return base;
    }

    const job = await this.prisma.job.findFirst({
      where: { id: jobId, senderCompanyId: user.companyId },
      include: {
        proposals: { where: { id: proposalId } },
        assignment: true,
      },
    });
    if (!job) throw new NotFoundException('Job not found');
    if (job.assignment && job.assignment.status !== AssignmentStatus.CANCELLED) {
      throw new ConflictException({
        message: 'Job already has an active assignment',
        code: 'JOB_ALREADY_ASSIGNED',
      });
    }
    if (job.status !== JobStatus.BIDDING && job.status !== JobStatus.PUBLISHED) {
      throw new BadRequestException('Job is not open for accept');
    }

    const proposal = job.proposals[0];
    if (!proposal || proposal.status !== ProposalStatus.SUBMITTED) {
      throw new NotFoundException('Proposal not found or not submittable');
    }

    // Re-check leave/busy at accept (bid→accept race); same gates as bid submit + reassign.
    await this.assertProposalCrewAvailableAtAccept({
      jobId: job.id,
      vehicleId: proposal.vehicleId,
      driverId: proposal.driverId,
      pickupAt: job.pickupAt,
      routeDurationMinutes: job.routeDurationMinutes,
      routeFatigueBreakMinutes: job.routeFatigueBreakMinutes,
      excludeAssignmentId:
        job.assignment?.status === AssignmentStatus.CANCELLED ? job.assignment.id : null,
    });

    const feeApplied = await this.resolveProposalSenderFee(
      proposal,
      job.senderCompanyId,
    );
    const effectiveGstPercent = await this.getEffectiveGstPercent();
    const charged = splitIncGst(feeApplied.chargeIncGstCents, effectiveGstPercent);
    const amountInc = charged.amountIncGstCents;
    const amountEx = charged.amountExGstCents;
    const amountGst = charged.amountGstCents;

    // Marketplace rescue re-list: fare already captured (and unrefunded) — do not charge sender again.
    const priorCharge = await this.findUnrefundedPriorCharge(job.id);
    if (priorCharge?.stripePaymentIntentId) {
      return this.acceptWithPriorCharge({
        userId: user.id,
        jobId: job.id,
        proposal,
        chargeIncGstCents: feeApplied.chargeIncGstCents,
        priorCharge,
        acceptKey: key,
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      // Row-level lock on Job prevents concurrent double-accept race on rescue jobs (QA-OPS-03).
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await tx.$executeRaw`SELECT id FROM "Job" WHERE id = ${job.id} FOR UPDATE`;
      }
      let assignment;
      if (job.assignment) {
        const claimed = await tx.assignment.updateMany({
          where: { id: job.assignment.id, status: AssignmentStatus.CANCELLED },
          data: {
            proposalId: proposal.id,
            carrierCompanyId: proposal.carrierCompanyId,
            vehicleId: proposal.vehicleId,
            driverId: proposal.driverId,
            status: AssignmentStatus.PENDING,
            lockedAt: null,
          },
        });
        if (claimed.count !== 1) {
          throw new ConflictException('Another proposal was already accepted for this job');
        }
        assignment = await tx.assignment.findUniqueOrThrow({ where: { id: job.assignment.id } });
      } else {
        assignment = await tx.assignment.create({
          data: {
            jobId: job.id,
            proposalId: proposal.id,
            carrierCompanyId: proposal.carrierCompanyId,
            vehicleId: proposal.vehicleId,
            driverId: proposal.driverId,
            status: AssignmentStatus.PENDING,
          },
        });
      }

      await tx.proposal.update({
        where: { id: proposal.id },
        data: { status: ProposalStatus.ACCEPTED },
      });

      // Expire conflicting proposals: same job OR same vehicle/driver on other open jobs
      const conflictPeers = await tx.proposal.findMany({
        where: {
          status: ProposalStatus.SUBMITTED,
          OR: [
            { jobId: job.id, id: { not: proposal.id } },
            ...(proposal.vehicleId
              ? [{ vehicleId: proposal.vehicleId, id: { not: proposal.id } }]
              : []),
            ...(proposal.driverId
              ? [{ driverId: proposal.driverId, id: { not: proposal.id } }]
              : []),
          ],
        },
      });
      if (conflictPeers.length > 0) {
        await tx.proposal.updateMany({
          where: { id: { in: conflictPeers.map((p) => p.id) } },
          data: { status: ProposalStatus.EXPIRED },
        });
      }

      await tx.job.update({
        where: { id: job.id },
        data: {
          status: JobStatus.ASSIGNED,
          marketplacePriority: false,
          rescueDiscountPercent: null,
          rescueCarrierBonusPercent: null,
        },
      });

      const paymentEvent = await tx.paymentEvent.create({
        data: {
          jobId: job.id,
          type: PaymentEventType.CHARGE,
          status: PaymentEventStatus.PENDING,
          amountExGstCents: amountEx,
          amountGstCents: amountGst,
          amountIncGstCents: amountInc,
          currency: 'AUD',
          idempotencyKey: key,
          metadata: {
            proposalId: proposal.id,
            assignmentId: assignment.id,
            acceptKey: key,
            conflictIds: conflictPeers.map((p) => p.id),
            baseIncGstCents: feeApplied.baseIncGstCents,
            senderFeePercent: feeApplied.feePercent,
            senderFeeMode: feeApplied.mode,
            senderFeeIncGstCents: feeApplied.feeIncGstCents,
            senderFeeOverrideId: feeApplied.senderFeeOverrideId,
            settlementGrossIncGstCents: feeApplied.chargeIncGstCents,
          },
        },
      });

      return { assignment, paymentEvent, conflictIds: conflictPeers.map((p) => p.id) };
    });

    for (const cid of created.conflictIds) {
      await this.audit.recordPlatform({
        action: AuditAction.PROPOSAL_EXPIRED_CONFLICT,
        actorUserId: user.id,
        entityType: 'Proposal',
        entityId: cid,
        metadata: { jobId, acceptedProposalId: proposalId },
      });
    }

    await this.audit.recordPlatform({
      action: AuditAction.PROPOSAL_ACCEPTED,
      actorUserId: user.id,
      entityType: 'Proposal',
      entityId: proposalId,
      metadata: { jobId, assignmentId: created.assignment.id },
    });

    let pi;
    try {
      // Always collect confirmation in the sender UI (saved/default card or new card).
      // Do not silent off-session charge on accept — even when a default PM exists.
      pi = await this.stripe.createPaymentIntent({
        amountCents: amountInc,
        customerId: stripeCustomerId,
        paymentMethodId: null,
        confirmOffSession: false,
        // PE-scoped key so retries after unwind never hit a stale Stripe idempotency cache.
        idempotencyKey: `${key}:pe:${created.paymentEvent.id}`,
        metadata: {
          jobId,
          proposalId,
          assignmentId: created.assignment.id,
          paymentEventId: created.paymentEvent.id,
        },
      });
    } catch (err) {
      await this.prisma.paymentEvent.update({
        where: { id: created.paymentEvent.id },
        data: {
          status: PaymentEventStatus.FAILED,
          metadata: {
            ...((created.paymentEvent.metadata as Record<string, unknown>) ?? {}),
            error: err instanceof Error ? err.message : String(err),
            conflictIds: created.conflictIds,
          } as Prisma.InputJsonValue,
        },
      });
      await this.unwindFailedAccept({
        id: created.paymentEvent.id,
        jobId: job.id,
        status: PaymentEventStatus.FAILED,
        metadata: {
          proposalId: proposal.id,
          assignmentId: created.assignment.id,
          conflictIds: created.conflictIds,
        },
      });
      throw new BadRequestException({
        message: 'Failed to create PaymentIntent — accept rolled back; retry allowed',
        code: 'PAYMENT_INTENT_FAILED',
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    const peStatus =
      pi.status === 'succeeded'
        ? PaymentEventStatus.SUCCEEDED
        : pi.status === 'requires_action'
          ? PaymentEventStatus.REQUIRES_ACTION
          : PaymentEventStatus.PENDING;

    const paymentEvent = await this.prisma.paymentEvent.update({
      where: { id: created.paymentEvent.id },
      data: {
        stripePaymentIntentId: pi.id,
        status: peStatus,
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.PAYMENT_INTENT_CREATED,
      actorUserId: user.id,
      entityType: 'PaymentEvent',
      entityId: paymentEvent.id,
      metadata: { pi: pi.id, status: pi.status, mock: pi.mock },
    });

    // Mock or already-succeeded PI: lock immediately (webhook is source of truth for live)
    if (pi.status === 'succeeded') {
      await this.markPaidAndLock({
        paymentEventId: paymentEvent.id,
        paymentIntentId: pi.id,
        source: pi.mock ? 'mock' : 'pi_immediate',
      });
    }

    const assignment = await this.prisma.assignment.findUnique({
      where: { id: created.assignment.id },
    });

    const customerSessionClientSecret =
      pi.status !== 'succeeded' && pi.clientSecret
        ? await this.stripe.createCustomerSessionForPaymentElement?.(stripeCustomerId)
        : null;

    return {
      ...this.buildAcceptResponse(paymentEvent, assignment, false),
      clientSecret: pi.clientSecret,
      ...(customerSessionClientSecret ? { customerSessionClientSecret } : {}),
      publishableKey: this.stripe.publishableKey(),
      stripeStatus: pi.status,
      mock: pi.mock,
      message:
        pi.status === 'succeeded'
          ? 'Payment succeeded — assignment locked'
          : pi.status === 'requires_action'
            ? 'Complete SCA with clientSecret'
            : pi.status === 'requires_payment_method' || pi.status === 'requires_confirmation'
              ? 'Complete card payment to lock assignment'
              : 'Payment pending — wait for webhook',
    };
  }

  /** Resolve PI success — route CHARGE vs SURCHARGE by PaymentEvent.type / metadata. */
  async resolvePaymentIntentSucceeded(params: {
    paymentEventId: string;
    paymentIntentId: string;
    source: string;
  }) {
    const pe = await this.prisma.paymentEvent.findUnique({
      where: { id: params.paymentEventId },
    });
    if (!pe) return { skipped: true as const };
    if (pe.type === PaymentEventType.SURCHARGE) {
      return this.markSurchargePaid(params);
    }
    return this.markPaidAndLock(params);
  }

  /**
   * Create WAITING or MASS surcharge + PaymentIntent (idempotent).
   * Mock PI auto-marks paid. Used by trips mass/geofence and sender pay retry.
   */
  async createSurcharge(params: {
    jobId: string;
    tripId: string;
    kind: SurchargeKind;
    amountIncGstCents: number;
    idempotencyKey: string;
    stopProgressId?: string | null;
    metadata?: Record<string, unknown>;
    /** When true, create PE + Surcharge but do not charge yet (rare). Default charges. */
    chargeNow?: boolean;
  }): Promise<{
    id: string;
    jobId: string;
    tripId: string;
    kind: SurchargeKind;
    status: SurchargeStatus;
    amountExGstCents: number;
    amountGstCents: number;
    amountIncGstCents: number;
    [key: string]: unknown;
  }> {
    this.ensureDatabase();
    const existing = await this.prisma.surcharge.findUnique({
      where: { idempotencyKey: params.idempotencyKey },
      include: { paymentEvent: true },
    });
    if (existing) {
      // Waiting dwell grows until a PaymentIntent exists — then freeze base row.
      // Further dwell after PI creates an additive sibling surcharge (T1).
      const piCreated = Boolean(existing.paymentEvent?.stripePaymentIntentId);
      if (
        existing.status === SurchargeStatus.PENDING_PAYMENT &&
        !piCreated &&
        params.amountIncGstCents > existing.amountIncGstCents
      ) {
        const effectiveGstPercent = await this.getEffectiveGstPercent();
        const amounts = splitIncGst(params.amountIncGstCents, effectiveGstPercent);
        const nextMeta = {
          ...((existing.metadata as Record<string, unknown>) ?? {}),
          ...(params.metadata ?? {}),
        } as Prisma.InputJsonValue;
        const nextPeMeta = {
          ...((existing.paymentEvent?.metadata as Record<string, unknown>) ?? {}),
          ...(params.metadata ?? {}),
        } as Prisma.InputJsonValue;
        const updated = await this.prisma.$transaction(async (tx) => {
          if (existing.paymentEventId) {
            await tx.paymentEvent.update({
              where: { id: existing.paymentEventId },
              data: {
                ...amounts,
                metadata: nextPeMeta,
              },
            });
          }
          return tx.surcharge.update({
            where: { id: existing.id },
            data: {
              ...amounts,
              metadata: nextMeta,
            },
            include: { paymentEvent: true },
          });
        });
        return this.mapSurcharge(updated);
      }

      if (
        params.kind === SurchargeKind.WAITING &&
        piCreated &&
        params.amountIncGstCents > existing.amountIncGstCents &&
        (existing.status === SurchargeStatus.PENDING_PAYMENT ||
          existing.status === SurchargeStatus.PAID)
      ) {
        const delta = params.amountIncGstCents - existing.amountIncGstCents;
        if (delta > 0) {
          return this.createSurcharge({
            ...params,
            amountIncGstCents: delta,
            idempotencyKey: `${params.idempotencyKey}:postpi:${params.amountIncGstCents}`,
            chargeNow: false,
            metadata: {
              ...(params.metadata ?? {}),
              parentSurchargeId: existing.id,
              accruedToCents: params.amountIncGstCents,
            },
          });
        }
      }

      return this.mapSurcharge(existing);
    }

    const job = await this.prisma.job.findUnique({
      where: { id: params.jobId },
      include: { senderCompany: true },
    });
    if (!job?.senderCompany) throw new NotFoundException('Job/sender not found');

    // Product: CLOX platform fee applies to freight only. Surcharges charge at
    // face value and settle 100% to the carrier (no sender fee top-up).
    const effectiveGstPercent = await this.getEffectiveGstPercent();
    const amounts = splitIncGst(params.amountIncGstCents, effectiveGstPercent);
    const chargeNow = params.chargeNow !== false;
    const feeMeta = {
      baseIncGstCents: params.amountIncGstCents,
      senderFeePercent: 0,
      senderFeeMode: 'EXCLUSIVE' as const,
      senderFeeIncGstCents: 0,
      senderFeeOverrideId: null as string | null,
      settlementGrossIncGstCents: params.amountIncGstCents,
      surchargeSettlement: 'CARRIER_100',
    };

    const created = await this.prisma.$transaction(async (tx) => {
      const paymentEvent = await tx.paymentEvent.create({
        data: {
          jobId: params.jobId,
          type: PaymentEventType.SURCHARGE,
          status: PaymentEventStatus.PENDING,
          ...amounts,
          idempotencyKey: `pe:${params.idempotencyKey}`,
          metadata: {
            kind: params.kind,
            tripId: params.tripId,
            surchargeKind: params.kind,
            ...feeMeta,
            ...(params.metadata ?? {}),
          },
        },
      });
      const surcharge = await tx.surcharge.create({
        data: {
          jobId: params.jobId,
          tripId: params.tripId,
          kind: params.kind,
          status: SurchargeStatus.PENDING_PAYMENT,
          ...amounts,
          paymentEventId: paymentEvent.id,
          stopProgressId: params.stopProgressId ?? null,
          idempotencyKey: params.idempotencyKey,
          metadata: {
            ...feeMeta,
            ...(params.metadata ?? {}),
          } as object,
        },
        include: { paymentEvent: true },
      });
      return { paymentEvent, surcharge };
    });

    await this.audit.recordPlatform({
      action: AuditAction.SURCHARGE_CREATED,
      entityType: 'Surcharge',
      entityId: created.surcharge.id,
      metadata: {
        kind: params.kind,
        amountIncGstCents: amounts.amountIncGstCents,
        tripId: params.tripId,
        ...feeMeta,
      },
    });

    if (params.kind === SurchargeKind.WAITING && this.inbox) {
      void this.notifyDetentionStartedSafe({
        jobId: params.jobId,
        tripId: params.tripId,
        jobTitle: job.title ?? '',
        senderCompanyId: job.senderCompanyId,
      });
    }

    if (!chargeNow) {
      return this.mapSurcharge(created.surcharge);
    }

    if (!job.senderCompany.stripeCustomerId) {
      throw new BadRequestException({
        message: 'Sender payment method not ready for surcharge',
        code: 'SENDER_NOT_PAYMENT_READY',
      });
    }

    return this.chargeSurcharge(created.surcharge.id, {
      customerId: job.senderCompany.stripeCustomerId,
      paymentMethodId: job.senderCompany.stripeDefaultPaymentMethodId,
    });
  }

  private mapSurcharge(s: {
    id: string;
    jobId: string;
    tripId: string;
    kind: SurchargeKind;
    status: SurchargeStatus;
    amountExGstCents: number;
    amountGstCents: number;
    amountIncGstCents: number;
    paymentEventId: string | null;
    stopProgressId: string | null;
    idempotencyKey: string;
    paidAt: Date | null;
    waivedAt: Date | null;
    metadata: unknown;
    paymentEvent?: {
      id: string;
      status: PaymentEventStatus;
      stripePaymentIntentId: string | null;
    } | null;
  }) {
    return {
      id: s.id,
      jobId: s.jobId,
      tripId: s.tripId,
      kind: s.kind,
      status: s.status,
      amountExGstCents: s.amountExGstCents,
      amountGstCents: s.amountGstCents,
      amountIncGstCents: s.amountIncGstCents,
      paymentEventId: s.paymentEventId,
      stopProgressId: s.stopProgressId,
      idempotencyKey: s.idempotencyKey,
      paidAt: s.paidAt,
      waivedAt: s.waivedAt,
      metadata: s.metadata,
      payment: s.paymentEvent
        ? {
            id: s.paymentEvent.id,
            status: s.paymentEvent.status,
            stripePaymentIntentId: s.paymentEvent.stripePaymentIntentId,
          }
        : null,
    };
  }

  async chargeSurcharge(
    surchargeId: string,
    stripe?: { customerId: string; paymentMethodId?: string | null },
  ) {
    this.ensureDatabase();
    const surcharge = await this.prisma.surcharge.findUnique({
      where: { id: surchargeId },
      include: {
        paymentEvent: true,
        job: { include: { senderCompany: true } },
      },
    });
    if (!surcharge?.paymentEvent) throw new NotFoundException('Surcharge not found');
    if (surcharge.status === SurchargeStatus.PAID || surcharge.status === SurchargeStatus.WAIVED) {
      return this.mapSurcharge(surcharge);
    }

    const customerId =
      stripe?.customerId ?? surcharge.job.senderCompany?.stripeCustomerId ?? null;
    const paymentMethodId =
      stripe?.paymentMethodId ?? surcharge.job.senderCompany?.stripeDefaultPaymentMethodId ?? null;
    if (!customerId) {
      throw new BadRequestException({
        message: 'Sender payment method not ready',
        code: 'SENDER_NOT_PAYMENT_READY',
      });
    }

    let pe = surcharge.paymentEvent;
    const peMeta = (pe.metadata as Record<string, unknown> | null) ?? {};
    let stripeAttempt = Number(peMeta.stripeAttempt ?? 0);
    if (
      pe.status === PaymentEventStatus.FAILED ||
      pe.status === PaymentEventStatus.CANCELLED
    ) {
      stripeAttempt += 1;
      pe = await this.prisma.paymentEvent.update({
        where: { id: pe.id },
        data: {
          status: PaymentEventStatus.PENDING,
          stripePaymentIntentId: null,
          metadata: { ...peMeta, stripeAttempt } as Prisma.InputJsonValue,
        },
      });
    }

    let pi;
    try {
      // Amount + attempt scoped so waiting accrual / failed PI retries do not reuse a stale PI.
      pi = await this.stripe.createPaymentIntent({
        amountCents: surcharge.amountIncGstCents,
        customerId,
        paymentMethodId,
        idempotencyKey: `${surcharge.idempotencyKey}:amt:${surcharge.amountIncGstCents}:att:${stripeAttempt}`,
        metadata: {
          paymentEventId: pe.id,
          surchargeId: surcharge.id,
          kind: surcharge.kind,
          tripId: surcharge.tripId,
          jobId: surcharge.jobId,
          paymentKind: 'SURCHARGE',
        },
      });
    } catch (err) {
      await this.prisma.paymentEvent.update({
        where: { id: pe.id },
        data: {
          status: PaymentEventStatus.FAILED,
          metadata: {
            ...((pe.metadata as Record<string, unknown>) ?? {}),
            stripeAttempt,
            error: err instanceof Error ? err.message : String(err),
          } as Prisma.InputJsonValue,
        },
      });
      throw new BadRequestException({
        message: 'Failed to create surcharge PaymentIntent',
        code: 'SURCHARGE_PI_FAILED',
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    const peStatus =
      pi.status === 'succeeded'
        ? PaymentEventStatus.SUCCEEDED
        : pi.status === 'requires_action'
          ? PaymentEventStatus.REQUIRES_ACTION
          : PaymentEventStatus.PENDING;

    await this.prisma.paymentEvent.update({
      where: { id: pe.id },
      data: {
        stripePaymentIntentId: pi.id,
        status: peStatus,
      },
    });

    if (pi.status === 'succeeded') {
      await this.markSurchargePaid({
        paymentEventId: pe.id,
        paymentIntentId: pi.id,
        source: pi.mock ? 'mock' : 'pi_immediate',
      });
    } else if (peStatus === PaymentEventStatus.REQUIRES_ACTION && this.inbox) {
      void this.notifySurchargeActionRequiredSafe({
        jobId: surcharge.jobId,
        tripId: surcharge.tripId,
        jobTitle: surcharge.job?.title ?? '',
        senderCompanyId: surcharge.job?.senderCompanyId ?? null,
        amountIncGstCents: surcharge.amountIncGstCents,
      });
    }

    const refreshed = await this.prisma.surcharge.findUnique({
      where: { id: surcharge.id },
      include: { paymentEvent: true },
    });
    return {
      ...this.mapSurcharge(refreshed!),
      clientSecret: pi.clientSecret,
      publishableKey: this.config?.get('STRIPE_PUBLISHABLE_KEY', { infer: true }) ?? '',
      stripeStatus: pi.status,
      mock: pi.mock,
    };
  }

  /**
   * Accrue SettlementLines for a paid surcharge — 100% to carrier.
   * No CLOX / admin pool share; no sender platform fee on surcharges.
   * Idempotent via surcharge.metadata.settlementAccrued.
   */
  private async accrueSurchargeSettlementLines(
    tx: Prisma.TransactionClient,
    surcharge: {
      id: string;
      jobId: string;
      amountIncGstCents: number;
      metadata: unknown;
    },
  ): Promise<boolean> {
    const meta =
      surcharge.metadata && typeof surcharge.metadata === 'object'
        ? { ...(surcharge.metadata as Record<string, unknown>) }
        : {};
    if (meta.settlementAccrued === true) return false;
    if (!surcharge.jobId || !Number.isFinite(surcharge.amountIncGstCents)) return false;
    if (surcharge.amountIncGstCents <= 0) {
      await tx.surcharge.update({
        where: { id: surcharge.id },
        data: {
          metadata: {
            ...meta,
            settlementAccrued: true,
            settlementAccruedAt: new Date().toISOString(),
            settlementAccruedSkip: 'zero_amount',
          },
        },
      });
      return false;
    }

    await tx.settlementLine.createMany({
      data: [
        {
          jobId: surcharge.jobId,
          recipientType: SettlementRecipientType.CARRIER,
          sharePercent: 100,
          amountCents: surcharge.amountIncGstCents,
          status: SettlementLineStatus.ACCRUED,
        },
      ],
    });

    await tx.surcharge.update({
      where: { id: surcharge.id },
      data: {
        metadata: {
          ...meta,
          settlementAccrued: true,
          settlementAccruedAt: new Date().toISOString(),
          surchargeSettlement: 'CARRIER_100',
        },
      },
    });
    return true;
  }

  /** Self-heal: paid surcharges without ledger lines get accrued (webhook retry / backfill). */
  private async ensureSurchargeSettlementAccrued(surcharge: {
    id: string;
    jobId: string;
    amountIncGstCents: number;
    metadata: unknown;
  }): Promise<void> {
    const meta =
      surcharge.metadata && typeof surcharge.metadata === 'object'
        ? (surcharge.metadata as Record<string, unknown>)
        : {};
    if (meta.settlementAccrued === true) return;
    if (!surcharge.jobId || !Number.isFinite(surcharge.amountIncGstCents)) return;

    await this.prisma.$transaction(async (tx) => {
      // Re-read inside tx to avoid double accrual under concurrent webhooks.
      const fresh = await tx.surcharge.findUnique({
        where: { id: surcharge.id },
        select: {
          id: true,
          jobId: true,
          amountIncGstCents: true,
          metadata: true,
        },
      });
      if (!fresh) return;
      await this.accrueSurchargeSettlementLines(tx, fresh);
    });
  }

  async markSurchargePaid(params: {
    paymentEventId: string;
    paymentIntentId: string;
    source: string;
  }) {
    const pe = await this.prisma.paymentEvent.findUnique({
      where: { id: params.paymentEventId },
      include: { surcharge: true },
    });
    if (!pe?.surcharge) return { skipped: true as const };

    if (pe.surcharge.status === SurchargeStatus.PAID) {
      await this.ensureSurchargeSettlementAccrued(pe.surcharge);
      return { skipped: true as const, alreadyPaid: true as const };
    }

    // Waive wins over a late webhook — never flip WAIVED → PAID.
    if (pe.surcharge.status === SurchargeStatus.WAIVED) {
      if (params.paymentIntentId) {
        await this.stripe.cancelPaymentIntent(params.paymentIntentId).catch(() => undefined);
        // Late success after waive: refund stub so money is not kept.
        await this.stripe
          .createRefundStub({
            paymentIntentId: params.paymentIntentId,
            idempotencyKey: `refund:waived:${pe.surcharge.id}`,
          })
          .catch(() => undefined);
      }
      await this.audit.recordPlatform({
        action: AuditAction.SURCHARGE_PAID,
        entityType: 'Surcharge',
        entityId: pe.surcharge.id,
        metadata: {
          skipped: true,
          reason: 'already_waived',
          paymentIntentId: params.paymentIntentId,
          source: params.source,
        },
      });
      return { skipped: true as const, waived: true as const };
    }

    // Ignore stale PI success after a retry created a newer intent.
    if (
      pe.stripePaymentIntentId &&
      params.paymentIntentId &&
      pe.stripePaymentIntentId !== params.paymentIntentId
    ) {
      await this.audit.recordPlatform({
        action: AuditAction.SURCHARGE_PAID,
        entityType: 'Surcharge',
        entityId: pe.surcharge.id,
        metadata: {
          skipped: true,
          reason: 'stale_payment_intent',
          currentPi: pe.stripePaymentIntentId,
          webhookPi: params.paymentIntentId,
          source: params.source,
        },
      });
      return { skipped: true as const, stalePi: true as const };
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.paymentEvent.update({
        where: { id: pe.id },
        data: {
          status: PaymentEventStatus.SUCCEEDED,
          stripePaymentIntentId: params.paymentIntentId,
        },
      });
      await tx.surcharge.update({
        where: { id: pe.surcharge!.id },
        data: {
          status: SurchargeStatus.PAID,
          paidAt: new Date(),
        },
      });
      if (pe.surcharge!.kind === SurchargeKind.MASS) {
        const meta = pe.surcharge!.metadata as Record<string, unknown> | null;
        const paidActualKg = typeof meta?.actualMassKg === 'number' ? meta.actualMassKg : null;
        await tx.trip.update({
          where: { id: pe.surcharge!.tripId },
          data: {
            massCheckOk: true,
            massOverDeclared: false,
            ...(paidActualKg ? { declaredMassKg: paidActualKg, actualMassKg: paidActualKg } : {}),
          },
        });
      }
      await this.accrueSurchargeSettlementLines(tx, pe.surcharge!);
    });

    await this.audit.recordPlatform({
      action: AuditAction.SURCHARGE_PAID,
      entityType: 'Surcharge',
      entityId: pe.surcharge.id,
      metadata: {
        paymentIntentId: params.paymentIntentId,
        source: params.source,
        kind: pe.surcharge.kind,
        settlementAccrued: true,
      },
    });

    return { skipped: false as const };
  }

  async listSenderSurcharges(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    if (principal.role === 'SUPER_ADMIN' && principal.kind === 'admin') {
      const rows = await this.prisma.surcharge.findMany({
        include: {
          paymentEvent: true,
          job: { select: { id: true, title: true, status: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      return rows.map((s) => ({
        ...this.mapSurcharge(s),
        job: s.job,
        canWaive: s.status === SurchargeStatus.PENDING_PAYMENT,
      }));
    }
    if (principal.role !== 'SENDER') throw new ForbiddenException('Sender required');
    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new NotFoundException();

    const rows = await this.prisma.surcharge.findMany({
      where: { job: { senderCompanyId: user.companyId } },
      include: {
        paymentEvent: true,
        job: { select: { id: true, title: true, status: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map((s) => ({
      ...this.mapSurcharge(s),
      job: s.job,
    }));
  }

  async paySurcharge(principal: AuthenticatedPrincipal, surchargeId: string) {
    this.ensureDatabase();
    if (principal.role !== 'SENDER') throw new ForbiddenException('Sender required');
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: { company: true },
    });
    if (!user?.companyId || !user.company) throw new NotFoundException();

    const surcharge = await this.prisma.surcharge.findFirst({
      where: { id: surchargeId, job: { senderCompanyId: user.companyId } },
    });
    if (!surcharge) throw new NotFoundException('Surcharge not found');
    if (surcharge.status !== SurchargeStatus.PENDING_PAYMENT) {
      throw new BadRequestException('Surcharge is not pending payment');
    }

    return this.chargeSurcharge(surcharge.id, {
      customerId: user.company.stripeCustomerId!,
      paymentMethodId: user.company.stripeDefaultPaymentMethodId,
    });
  }

  /**
   * Sync a surcharge PaymentIntent from Stripe after 3DS / PaymentElement confirmation (QA-FIN-08).
   */
  async syncSurchargePayment(principal: AuthenticatedPrincipal, surchargeId: string) {
    this.ensureDatabase();
    if (principal.role !== 'SENDER') throw new ForbiddenException('Sender required');
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      select: { companyId: true },
    });
    if (!user?.companyId) throw new NotFoundException();

    const surcharge = await this.prisma.surcharge.findFirst({
      where: { id: surchargeId, job: { senderCompanyId: user.companyId } },
      include: { paymentEvent: true },
    });
    if (!surcharge) throw new NotFoundException('Surcharge not found');
    if (surcharge.status === SurchargeStatus.PAID || surcharge.status === SurchargeStatus.WAIVED) {
      return this.mapSurcharge(surcharge);
    }

    const pe = surcharge.paymentEvent;
    if (pe?.stripePaymentIntentId) {
      const piStatus = await this.stripe.retrievePaymentIntentStatus(pe.stripePaymentIntentId);
      if (piStatus === 'succeeded') {
        await this.markSurchargePaid({
          paymentEventId: pe.id,
          paymentIntentId: pe.stripePaymentIntentId,
          source: 'client_sync',
        });
      }
    }

    const refreshed = await this.prisma.surcharge.findUnique({
      where: { id: surcharge.id },
      include: { paymentEvent: true },
    });
    return this.mapSurcharge(refreshed!);
  }

  async waiveSurcharge(principal: AuthenticatedPrincipal, surchargeId: string) {
    this.ensureDatabase();
    if (principal.kind !== 'admin' || principal.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Super Admin required');
    }
    const surcharge = await this.prisma.surcharge.findUnique({
      where: { id: surchargeId },
      include: { paymentEvent: true },
    });
    if (!surcharge) throw new NotFoundException('Surcharge not found');
    if (surcharge.status === SurchargeStatus.PAID) {
      throw new BadRequestException('Already paid');
    }
    if (surcharge.status === SurchargeStatus.WAIVED) {
      return this.mapSurcharge(surcharge);
    }

    const waived = await this.prisma.surcharge.updateMany({
      where: { id: surcharge.id, status: SurchargeStatus.PENDING_PAYMENT },
      data: {
        status: SurchargeStatus.WAIVED,
        waivedAt: new Date(),
        waivedByAdminId: principal.id,
      },
    });
    if (waived.count === 0) {
      const latest = await this.prisma.surcharge.findUnique({
        where: { id: surcharge.id },
        include: { paymentEvent: true },
      });
      if (latest?.status === SurchargeStatus.PAID) {
        throw new BadRequestException('Already paid');
      }
      return this.mapSurcharge(latest!);
    }

    if (surcharge.paymentEventId) {
      await this.prisma.paymentEvent.update({
        where: { id: surcharge.paymentEventId },
        data: { status: PaymentEventStatus.CANCELLED },
      });
    }
    if (surcharge.kind === SurchargeKind.MASS) {
      const meta = surcharge.metadata as Record<string, unknown> | null;
      const paidActualKg = typeof meta?.actualMassKg === 'number' ? meta.actualMassKg : null;
      await this.prisma.trip.update({
        where: { id: surcharge.tripId },
        data: {
          massCheckOk: true,
          massOverDeclared: false,
          ...(paidActualKg ? { declaredMassKg: paidActualKg, actualMassKg: paidActualKg } : {}),
        },
      });
    }

    if (surcharge.paymentEvent?.stripePaymentIntentId) {
      await this.stripe.cancelPaymentIntent(surcharge.paymentEvent.stripePaymentIntentId);
    }

    await this.audit.recordPlatform({
      action: AuditAction.SURCHARGE_WAIVED,
      actorAdminId: principal.id,
      entityType: 'Surcharge',
      entityId: surcharge.id,
      metadata: { kind: surcharge.kind },
    });

    const refreshed = await this.prisma.surcharge.findUnique({
      where: { id: surcharge.id },
      include: { paymentEvent: true },
    });
    return this.mapSurcharge(refreshed!);
  }

  async listCarrierExceptions(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    if (principal.role !== 'TRANSPORT_COMPANY') {
      throw new ForbiddenException('Carrier required');
    }
    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new NotFoundException();

    const rows = await this.prisma.surcharge.findMany({
      where: {
        job: { assignment: { carrierCompanyId: user.companyId } },
        status: { in: [SurchargeStatus.PENDING_PAYMENT, SurchargeStatus.PAID] },
      },
      include: {
        job: { select: { id: true, title: true, status: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map((s) => ({
      id: s.id,
      jobId: s.jobId,
      kind: s.kind,
      status: s.status,
      amountIncGstCents: s.amountIncGstCents,
      job: s.job,
      tripId: s.tripId,
      readOnly: true as const,
    }));
  }

  /**
   * Undo a failed accept so the sender can retry.
   * Deletes PENDING assignment + FAILED/orphan PE, restores proposal/job, un-expires conflict peers.
   */
  private async unwindFailedAccept(pe: {
    id: string;
    jobId: string | null;
    status: PaymentEventStatus;
    metadata: unknown;
    stripePaymentIntentId?: string | null;
  }) {
    if (!pe.jobId) {
      await this.prisma.paymentEvent.delete({ where: { id: pe.id } }).catch(() => undefined);
      return;
    }
    const meta = (pe.metadata ?? {}) as {
      proposalId?: string;
      assignmentId?: string;
      conflictIds?: string[];
    };
    const jobId = pe.jobId;

    await this.prisma.$transaction(async (tx) => {
      const assignment = meta.assignmentId
        ? await tx.assignment.findUnique({ where: { id: meta.assignmentId } })
        : await tx.assignment.findUnique({ where: { jobId } });

      const jobForPeers = await tx.job.findUnique({ where: { id: jobId } });
      const canRestorePeers =
        Boolean(assignment && assignment.status === AssignmentStatus.PENDING) &&
        Boolean(
          jobForPeers &&
            (jobForPeers.status === JobStatus.BIDDING ||
              jobForPeers.status === JobStatus.PUBLISHED ||
              jobForPeers.status === JobStatus.ASSIGNED),
        );

      if (assignment && assignment.status === AssignmentStatus.PENDING) {
        await tx.assignment.delete({ where: { id: assignment.id } });
      }

      if (meta.proposalId) {
        const proposal = await tx.proposal.findUnique({ where: { id: meta.proposalId } });
        if (proposal && proposal.status === ProposalStatus.ACCEPTED) {
          await tx.proposal.update({
            where: { id: proposal.id },
            data: { status: ProposalStatus.SUBMITTED },
          });
        }
      }

      if (meta.conflictIds?.length && canRestorePeers) {
        await tx.proposal.updateMany({
          where: {
            id: { in: meta.conflictIds },
            status: ProposalStatus.EXPIRED,
          },
          data: { status: ProposalStatus.SUBMITTED },
        });
      }

      const job = await tx.job.findUnique({ where: { id: jobId } });
      if (job && job.status === JobStatus.ASSIGNED) {
        const stillAssigned = await tx.assignment.findUnique({ where: { jobId } });
        if (!stillAssigned) {
          await tx.job.update({
            where: { id: jobId },
            data: { status: JobStatus.BIDDING },
          });
        }
      }

      await tx.paymentEvent.delete({ where: { id: pe.id } });
    });

    await this.audit.recordPlatform({
      action: AuditAction.PAYMENT_FAILED,
      entityType: 'PaymentEvent',
      entityId: pe.id,
      metadata: { unwound: true, jobId, reason: 'accept_pi_failed_rollback' },
    });
  }

  private buildAcceptResponse(
    paymentEvent: {
      id: string;
      status: PaymentEventStatus;
      amountIncGstCents: number;
      stripePaymentIntentId: string | null;
      jobId: string | null;
      metadata?: unknown;
    },
    assignment: { id: string; status: AssignmentStatus; lockedAt: Date | null } | null,
    idempotentReplay: boolean,
  ) {
    const meta =
      paymentEvent.metadata && typeof paymentEvent.metadata === 'object'
        ? (paymentEvent.metadata as Record<string, unknown>)
        : {};
    const baseInc =
      typeof meta.baseIncGstCents === 'number' ? meta.baseIncGstCents : paymentEvent.amountIncGstCents;
    const feeInc = typeof meta.senderFeeIncGstCents === 'number' ? meta.senderFeeIncGstCents : 0;
    const feePercent = typeof meta.senderFeePercent === 'number' ? meta.senderFeePercent : 0;
    const feeMode =
      meta.senderFeeMode === 'INCLUSIVE' || meta.senderFeeMode === 'EXCLUSIVE'
        ? meta.senderFeeMode
        : 'EXCLUSIVE';

    return {
      paymentEventId: paymentEvent.id,
      paymentStatus: paymentEvent.status,
      amountIncGstCents: paymentEvent.amountIncGstCents,
      stripePaymentIntentId: paymentEvent.stripePaymentIntentId,
      jobId: paymentEvent.jobId,
      assignmentId: assignment?.id ?? null,
      assignmentStatus: assignment?.status ?? null,
      lockedAt: assignment?.lockedAt ?? null,
      paidAndConfirmed: isAssignmentPaidAndConfirmed(assignment?.status),
      idempotentReplay,
      senderFee: {
        mode: feeMode,
        feePercent,
        baseIncGstCents: baseInc,
        feeIncGstCents: feeInc,
        chargeIncGstCents: paymentEvent.amountIncGstCents,
      },
    };
  }

  /** Sender preview: base / fee / charge before accept. */
  async previewProposalCharge(principal: AuthenticatedPrincipal, jobId: string, proposalId: string) {
    this.ensureDatabase();
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: { company: { select: { stripeCustomerId: true } } },
    });
    if (!user?.companyId) throw new NotFoundException('Sender company not found');

    const job = await this.prisma.job.findFirst({
      where: { id: jobId, senderCompanyId: user.companyId },
      include: { proposals: { where: { id: proposalId } } },
    });
    if (!job) throw new NotFoundException('Job not found');
    const proposal = job.proposals[0];
    if (!proposal) throw new NotFoundException('Proposal not found');

    const [fee, effectiveGstPercent] = await Promise.all([
      this.resolveProposalSenderFee(proposal, job.senderCompanyId),
      this.getEffectiveGstPercent(),
    ]);
    const gstSplit = splitIncGst(fee.chargeIncGstCents, effectiveGstPercent);
    const priorCharge = await this.findUnrefundedPriorCharge(job.id);
    const reusesPriorCharge = Boolean(
      priorCharge?.stripePaymentIntentId &&
        priorCharge.amountIncGstCents === fee.chargeIncGstCents,
    );
    return {
      proposalId: proposal.id,
      jobId: job.id,
      ...fee,
      gstPercent: effectiveGstPercent,
      chargeExGstCents: gstSplit.amountExGstCents,
      chargeGstCents: gstSplit.amountGstCents,
      reusesPriorCharge,
      priorChargeIncGstCents: priorCharge?.amountIncGstCents ?? null,
    };
  }

  private async getEffectiveGstPercent(): Promise<number> {
    try {
      const settings = await this.prisma.platformSettings?.findUnique?.({
        where: { id: 'default' },
        select: { gstPercent: true, cloxGstRegistered: true },
      });
      return effectivePlatformGstPercent(settings);
    } catch {
      return 10;
    }
  }

  /**
   * Latest succeeded fare CHARGE on a job that has NOT been refunded.
   * Prevents reusing a refunded charge on rescue re-accept.
   */
  private async findUnrefundedPriorCharge(jobId: string) {
    if (!this.prisma.paymentEvent?.findFirst) return null;
    const charge = await this.prisma.paymentEvent.findFirst({
      where: {
        jobId,
        type: PaymentEventType.CHARGE,
        status: PaymentEventStatus.SUCCEEDED,
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!charge) return null;
    const refund = await this.prisma.paymentEvent.findFirst({
      where: {
        jobId,
        type: PaymentEventType.REFUND,
        status: PaymentEventStatus.SUCCEEDED,
        ...(charge.createdAt ? { createdAt: { gte: charge.createdAt } } : {}),
      },
      select: { id: true },
    });
    if (refund) return null;
    return charge;
  }

  /**
   * Honor fee terms locked on the Proposal at bid submission time so later
   * PlatformSettings changes never drift open proposals; fall back to live fee
   * for legacy proposals without a snapshot.
   */
  private async resolveProposalSenderFee(
    proposal: {
      amountIncGstCents: number;
      lockedFeePercent?: number | null;
      lockedFeeMode?: 'EXCLUSIVE' | 'INCLUSIVE' | null;
    },
    senderCompanyId: string | null,
  ) {
    if (proposal.lockedFeePercent != null && proposal.lockedFeeMode != null) {
      return {
        ...applySenderPlatformFee({
          baseIncGstCents: proposal.amountIncGstCents,
          feePercent: proposal.lockedFeePercent,
          mode: proposal.lockedFeeMode,
        }),
        senderFeeOverrideId: null as string | null,
      };
    }
    return this.resolveSenderFeeOrZero(proposal.amountIncGstCents, senderCompanyId);
  }

  private async resolveSenderFeeOrZero(baseIncGstCents: number, senderCompanyId: string | null) {
    if (this.revenueSplit) {
      return this.revenueSplit.resolveSenderFee({
        baseIncGstCents,
        senderCompanyId,
      });
    }
    return {
      ...applySenderPlatformFee({
        baseIncGstCents,
        feePercent: 0,
        mode: 'EXCLUSIVE',
      }),
      senderFeeOverrideId: null as string | null,
    };
  }

  async markPaidAndLock(params: {
    paymentEventId: string;
    paymentIntentId: string;
    source: string;
  }) {
    const pe = await this.prisma.paymentEvent.findUnique({
      where: { id: params.paymentEventId },
    });
    if (!pe?.jobId) return { skipped: true as const };

    if (pe.status === PaymentEventStatus.SUCCEEDED) {
      const assignment = await this.prisma.assignment.findUnique({
        where: { jobId: pe.jobId },
      });
      if (isAssignmentPaidAndConfirmed(assignment?.status)) {
        if (assignment?.status === AssignmentStatus.LOCKED) {
          await this.trips.ensureTripForAssignment(assignment.id);
        }
        return { skipped: true as const, alreadyPaid: true as const };
      }
    }

    const meta = (pe.metadata ?? {}) as { assignmentId?: string };
    const assignmentId = meta.assignmentId;

    let jobCancelled = false;
    await this.prisma.$transaction(async (tx) => {
      // Row-level lock on PaymentEvent prevents concurrent webhook + /sync double-accrual (QA-FIN-05).
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await tx.$executeRaw`SELECT id FROM "PaymentEvent" WHERE id = ${pe.id} FOR UPDATE`;
      }

      const currentJob = await tx.job.findUnique({
        where: { id: pe.jobId! },
        select: {
          status: true,
          originRegionId: true,
          originTerritoryId: true,
          senderCompanyId: true,
          assignment: {
            select: {
              id: true,
              status: true,
              carrierCompanyId: true,
              carrierCompany: { select: { gstRegistered: true } },
              proposal: {
                select: {
                  id: true,
                  lockedCarrierPercent: true,
                  lockedPolicyVersionId: true,
                  lockedCarrierUpliftId: true,
                },
              },
            },
          },
        },
      });

      // Do not resurrect a CANCELLED job/assignment on late webhook (QA-OPS-03).
      if (
        currentJob?.status === JobStatus.CANCELLED ||
        currentJob?.assignment?.status === AssignmentStatus.CANCELLED
      ) {
        jobCancelled = true;
        return;
      }

      await tx.paymentEvent.update({
        where: { id: pe.id },
        data: {
          status: PaymentEventStatus.SUCCEEDED,
          stripePaymentIntentId: params.paymentIntentId,
        },
      });

      if (assignmentId) {
        await tx.assignment.update({
          where: { id: assignmentId },
          data: {
            status: AssignmentStatus.LOCKED,
            lockedAt: new Date(),
          },
        });
      } else {
        await tx.assignment.updateMany({
          where: { jobId: pe.jobId! },
          data: { status: AssignmentStatus.LOCKED, lockedAt: new Date() },
        });
      }

      await tx.job.update({
        where: { id: pe.jobId! },
        data: { status: JobStatus.ASSIGNED },
      });

      // Ledger accrual (Principal GST model — QA-FIN-02). Ignore VOID rows.
      const existingLines = await tx.settlementLine.count({
        where: {
          jobId: pe.jobId!,
          status: { not: SettlementLineStatus.VOID },
        },
      });
      if (existingLines === 0) {
        const platformSettings = await tx.platformSettings?.findUnique?.({
          where: { id: 'default' },
          select: { gstPercent: true, cloxGstRegistered: true },
        });
        const carrierGstRegistered = Boolean(
          currentJob?.assignment?.carrierCompany?.gstRegistered,
        );
        const acceptedProposal = (
          currentJob?.assignment as {
            proposal?: {
              lockedCarrierPercent?: number | null;
              lockedPolicyVersionId?: string | null;
              lockedCarrierUpliftId?: string | null;
            } | null;
          } | null
        )?.proposal;
        const resolved = this.revenueSplit
          ? await this.revenueSplit.resolveForJob({
              grossIncGstCents: pe.amountIncGstCents,
              grossExGstCents: pe.amountExGstCents,
              carrierGstRegistered,
              gstPercent: platformSettings?.gstPercent ?? 10,
              cloxGstRegistered: platformSettings?.cloxGstRegistered ?? true,
              originRegionId: currentJob?.originRegionId ?? null,
              originTerritoryId: currentJob?.originTerritoryId ?? null,
              senderCompanyId: currentJob?.senderCompanyId ?? null,
              carrierCompanyId: currentJob?.assignment?.carrierCompanyId ?? null,
              lockedCarrierPercent: acceptedProposal?.lockedCarrierPercent ?? null,
              lockedPolicyVersionId: acceptedProposal?.lockedPolicyVersionId ?? null,
              lockedCarrierUpliftId: acceptedProposal?.lockedCarrierUpliftId ?? null,
            })
          : null;

        if (resolved) {
          await tx.settlementLine.createMany({
            data: resolved.lines.map((line) => ({
              jobId: pe.jobId!,
              recipientType: line.recipientType,
              sharePercent: line.sharePercent,
              amountCents: line.amountCents,
              status: SettlementLineStatus.ACCRUED,
              regionId: line.regionId,
              territoryId: line.territoryId,
              policyVersionId: resolved.policyVersionId,
              overrideId: resolved.overrideId,
              adminPackageId: resolved.adminPackageId,
              adminUserId: line.adminUserId,
            })),
          });
        } else {
          // Specs / fallback when RevenueSplitService not injected
          const staged = allocateTwoStage(
            pe.amountIncGstCents,
            acceptedProposal?.lockedCarrierPercent ?? 70,
            DEFAULT_CLOX_POOL,
          );
          await tx.settlementLine.createMany({
            data: [
              {
                jobId: pe.jobId!,
                recipientType: SettlementRecipientType.CARRIER,
                sharePercent: staged.grossPercents.carrierPercent,
                amountCents: staged.carrier,
                status: SettlementLineStatus.ACCRUED,
              },
              {
                jobId: pe.jobId!,
                recipientType: SettlementRecipientType.SUPER_ADMIN,
                sharePercent: staged.grossPercents.superPercent,
                amountCents: staged.superShare,
                status: SettlementLineStatus.ACCRUED,
              },
              {
                jobId: pe.jobId!,
                recipientType: SettlementRecipientType.STATE_MASTER,
                sharePercent: staged.grossPercents.statePercent,
                amountCents: staged.stateShare,
                status: SettlementLineStatus.ACCRUED,
              },
              {
                jobId: pe.jobId!,
                recipientType: SettlementRecipientType.LOCAL_BDE,
                sharePercent: staged.grossPercents.localPercent,
                amountCents: staged.localShare,
                status: SettlementLineStatus.ACCRUED,
              },
            ],
          });
        }
      }
    });

    if (jobCancelled) {
      this.logger.warn(
        `Skipping markPaidAndLock for cancelled job=${pe.jobId} pe=${pe.id} (prevented zombie resurrection)`,
      );
      return { skipped: true as const, jobCancelled: true as const };
    }

    await this.audit.recordPlatform({
      action: AuditAction.PAYMENT_SUCCEEDED,
      entityType: 'PaymentEvent',
      entityId: pe.id,
      metadata: { paymentIntentId: params.paymentIntentId, source: params.source },
    });
    await this.audit.recordPlatform({
      action: AuditAction.ASSIGNMENT_LOCKED,
      entityType: 'Job',
      entityId: pe.jobId,
      metadata: { paymentEventId: pe.id, source: params.source },
    });

    const locked = await this.prisma.assignment.findUnique({
      where: { jobId: pe.jobId },
      include: {
        job: {
          select: {
            id: true,
            title: true,
            pickupAt: true,
            receiverName: true,
            receiverEmail: true,
            receiverAltEmail: true,
            senderCompany: {
              select: {
                email: true,
                users: {
                  where: { role: PlatformRole.SENDER },
                  select: { email: true },
                  take: 10,
                },
              },
            },
            stops: {
              orderBy: { sequence: 'asc' },
              select: {
                stopType: true,
                receiverName: true,
                receiverEmail: true,
                pickupContactName: true,
                pickupContactEmail: true,
                weightKg: true,
                addressLine: true,
                suburb: true,
                state: true,
                postcode: true,
              },
            },
          },
        },
        vehicle: { select: { registration: true, label: true } },
        driver: {
          select: {
            userId: true,
            user: { select: { id: true, email: true, name: true } },
          },
        },
        carrierCompany: {
          select: {
            email: true,
            users: {
              where: { role: PlatformRole.TRANSPORT_COMPANY },
              select: { id: true, email: true },
              take: 10,
            },
          },
        },
      },
    });
    if (locked) {
      const ensuredTrip = await this.trips.ensureTripForAssignment(locked.id);
      await this.notifyAssignmentLockedAfterPay({
        jobId: pe.jobId,
        tripId: ensuredTrip?.id ?? null,
        jobTitle: locked.job?.title ?? '',
        amountIncGstCents: pe.amountIncGstCents,
        vehicleLabel:
          locked.vehicle?.registration ?? locked.vehicle?.label ?? 'Vehicle',
        driverUserId: locked.driver?.user?.id ?? locked.driver?.userId ?? null,
        driverName: locked.driver?.user.name ?? locked.driver?.user.email ?? 'Driver',
        driverEmail: locked.driver?.user.email ?? null,
        carrierUserIds: locked.carrierCompany?.users?.map((u) => u.id) ?? [],
        carrierEmails: [
          ...(locked.carrierCompany?.users?.map((u) => u.email) ?? []),
          ...(locked.carrierCompany?.email ? [locked.carrierCompany.email] : []),
        ],
        pickupAt: locked.job?.pickupAt ?? null,
        receivers: this.collectJobReceiversForNotify(locked.job),
        pickupContacts: this.collectJobPickupContactsForNotify(locked.job),
        senderEmails: [
          ...(locked.job?.senderCompany?.users?.map((u) => u.email) ?? []),
          ...(locked.job?.senderCompany?.email ? [locked.job.senderCompany.email] : []),
        ],
      });
      await this.notifyExpiredPeerCarriersAfterLock({
        jobId: pe.jobId,
        jobTitle: locked.job?.title ?? '',
        winningCarrierCompanyId: locked.carrierCompanyId,
      });
    }

    await this.syncSenderDefaultPaymentMethodFromIntent(pe.jobId, params.paymentIntentId);

    return { skipped: false as const };
  }

  /**
   * Best-effort: when a job PaymentIntent succeeds, save its payment method on the
   * sender company so future bid accepts and surcharges can charge off-session.
   */
  private async syncSenderDefaultPaymentMethodFromIntent(
    jobId: string,
    paymentIntentId: string,
  ): Promise<void> {
    if (
      !paymentIntentId ||
      typeof this.stripe.retrievePaymentIntentPaymentMethod !== 'function' ||
      !this.prisma.job?.findUnique ||
      !this.prisma.company?.update
    ) {
      return;
    }
    try {
      const pmId = await this.stripe.retrievePaymentIntentPaymentMethod(paymentIntentId);
      if (!pmId) return;
      const job = await this.prisma.job.findUnique({
        where: { id: jobId },
        select: {
          senderCompany: {
            select: {
              id: true,
              stripeCustomerId: true,
              stripeDefaultPaymentMethodId: true,
              paymentReady: true,
            },
          },
        },
      });
      const co = job?.senderCompany;
      if (!co) return;
      if (co.stripeDefaultPaymentMethodId === pmId && co.paymentReady) {
        return;
      }
      if (co.stripeCustomerId && typeof this.stripe.attachPaymentMethod === 'function') {
        await this.stripe
          .attachPaymentMethod({
            customerId: co.stripeCustomerId,
            paymentMethodId: pmId,
          })
          .catch(() => undefined);
      }
      await this.prisma.company.update({
        where: { id: co.id },
        data: {
          stripeDefaultPaymentMethodId: pmId,
          paymentReady: true,
        },
      });
    } catch (err) {
      this.logger.warn(
        `syncSenderDefaultPaymentMethodFromIntent job=${jobId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** Job-level + per-dropoff receiver contacts for assignment-locked email. */
  private collectJobReceiversForNotify(
    job:
      | {
          receiverName: string | null;
          receiverEmail: string | null;
          receiverAltEmail?: string | null;
          stops: Array<{
            stopType?: string | null;
            receiverName: string | null;
            receiverEmail: string | null;
            addressLine: string | null;
            suburb: string | null;
            state: string | null;
            postcode: string | null;
          }>;
        }
      | null
      | undefined,
  ): Array<{
    email: string;
    name: string | null;
    dropSuburb: string | null;
    dropAddress: string | null;
  }> {
    if (!job) return [];
    const out: Array<{
      email: string;
      name: string | null;
      dropSuburb: string | null;
      dropAddress: string | null;
    }> = [];
    const seen = new Set<string>();

    const push = (params: {
      email: string | null | undefined;
      name: string | null | undefined;
      suburb: string | null | undefined;
      addressLine: string | null | undefined;
      state: string | null | undefined;
      postcode: string | null | undefined;
    }) => {
      const email = params.email?.trim().toLowerCase();
      if (!email?.includes('@') || seen.has(email)) return;
      seen.add(email);
      const dropAddress = [
        params.addressLine,
        params.suburb,
        params.state,
        params.postcode,
      ]
        .filter(Boolean)
        .join(', ');
      out.push({
        email,
        name: params.name?.trim() || null,
        dropSuburb: params.suburb?.trim() || null,
        dropAddress: dropAddress || null,
      });
    };

    const dropoffStops = job.stops.filter(
      (s) => !s.stopType || s.stopType === 'DROPOFF',
    );
    for (const stop of dropoffStops) {
      push({
        email: stop.receiverEmail || job.receiverEmail,
        name: stop.receiverName || job.receiverName,
        suburb: stop.suburb,
        addressLine: stop.addressLine,
        state: stop.state,
        postcode: stop.postcode,
      });
    }
    // Single-drop / job-level only (no DROPOFF stop rows yet)
    if (out.length === 0) {
      push({
        email: job.receiverEmail,
        name: job.receiverName,
        suburb: null,
        addressLine: null,
        state: null,
        postcode: null,
      });
    }
    if (job.receiverAltEmail) {
      const jobEmailNorm = job.receiverEmail?.trim().toLowerCase() ?? null;
      const primaryDrop = dropoffStops.find(
        (s) =>
          !s.receiverEmail?.trim() ||
          (jobEmailNorm !== null &&
            s.receiverEmail.trim().toLowerCase() === jobEmailNorm),
      );
      push({
        email: job.receiverAltEmail,
        name: job.receiverName,
        suburb: primaryDrop?.suburb ?? null,
        addressLine: primaryDrop?.addressLine ?? null,
        state: primaryDrop?.state ?? null,
        postcode: primaryDrop?.postcode ?? null,
      });
    }
    return out;
  }

  /** Optional per-PICKUP-stop warehouse / supplier contacts for assignment-locked email. */
  private collectJobPickupContactsForNotify(
    job:
      | {
          stops: Array<{
            stopType?: string | null;
            pickupContactName?: string | null;
            pickupContactEmail?: string | null;
            weightKg?: number | null;
            addressLine: string | null;
            suburb: string | null;
            state: string | null;
            postcode: string | null;
          }>;
        }
      | null
      | undefined,
  ): Array<{
    email: string;
    name: string | null;
    pickupSuburb: string | null;
    pickupAddress: string | null;
    weightKg: number | null;
  }> {
    if (!job?.stops?.length) return [];
    const out: Array<{
      email: string;
      name: string | null;
      pickupSuburb: string | null;
      pickupAddress: string | null;
      weightKg: number | null;
    }> = [];
    const seen = new Set<string>();
    for (const stop of job.stops) {
      if (stop.stopType !== 'PICKUP') continue;
      const email = stop.pickupContactEmail?.trim().toLowerCase();
      if (!email?.includes('@') || seen.has(email)) continue;
      seen.add(email);
      const pickupAddress = [
        stop.addressLine,
        stop.suburb,
        stop.state,
        stop.postcode,
      ]
        .filter(Boolean)
        .join(', ');
      out.push({
        email,
        name: stop.pickupContactName?.trim() || null,
        pickupSuburb: stop.suburb?.trim() || null,
        pickupAddress: pickupAddress || null,
        weightKg: typeof stop.weightKg === 'number' ? stop.weightKg : null,
      });
    }
    return out;
  }

  private async notifyAssignmentLockedAfterPay(params: {
    jobId: string;
    tripId?: string | null;
    jobTitle: string;
    amountIncGstCents: number;
    vehicleLabel: string;
    driverUserId?: string | null;
    driverName: string;
    driverEmail: string | null;
    carrierUserIds: string[];
    carrierEmails: string[];
    receivers: Array<{
      email: string;
      name: string | null;
      dropSuburb: string | null;
      dropAddress: string | null;
    }>;
    pickupContacts?: Array<{
      email: string;
      name: string | null;
      pickupSuburb: string | null;
      pickupAddress: string | null;
      weightKg?: number | null;
    }>;
    senderEmails?: string[];
    pickupAt: Date | null;
  }) {
    const jobLabel = params.jobTitle || params.jobId.slice(0, 8);
    if (this.inbox && params.carrierUserIds.length > 0) {
      void this.inbox.notifyUsers({
        userIds: params.carrierUserIds,
        type: NotificationType.BID_ACCEPTED,
        title: `Bid accepted: ${jobLabel}`,
        body: 'Your bid was accepted and the assignment is locked. Prepare for trip.',
        href: `/jobs/${params.jobId}`,
        entityType: 'Job',
        entityId: params.jobId,
      });
    }
    if (this.inbox && params.driverUserId) {
      void this.inbox.notifyUsersLocalized({
        userIds: [params.driverUserId],
        type: NotificationType.TRIP_ASSIGNED,
        titleKey: 'trip.assigned.title',
        bodyKey: 'trip.assigned.body',
        vars: {
          jobTitle: jobLabel,
          vehicle: params.vehicleLabel,
        },
        href: params.tripId ? `/trips/${params.tripId}` : `/jobs/${params.jobId}`,
        entityType: params.tripId ? 'Trip' : 'Job',
        entityId: params.tripId ?? params.jobId,
      });
    }
    if (!this.notifications) return;
    try {
      await this.notifications.notifyAssignmentLocked(params);
    } catch (err) {
      this.logger.warn(
        `Assignment-locked email failed for job ${params.jobId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async notifyExpiredPeerCarriersAfterLock(params: {
    jobId: string;
    jobTitle: string;
    winningCarrierCompanyId: string;
  }) {
    if (!this.inbox || !this.prisma.proposal?.findMany) return;
    try {
      const expiredPeers = await this.prisma.proposal.findMany({
        where: {
          jobId: params.jobId,
          status: ProposalStatus.EXPIRED,
          carrierCompanyId: { not: params.winningCarrierCompanyId },
        },
        select: {
          id: true,
          carrierCompany: {
            select: {
              users: {
                where: { role: PlatformRole.TRANSPORT_COMPANY },
                select: { id: true },
                take: 10,
              },
            },
          },
        },
      });
      const peerUserIds = Array.from(
        new Set(
          expiredPeers.flatMap((p) => p.carrierCompany?.users.map((u) => u.id) ?? []),
        ),
      );
      if (peerUserIds.length > 0) {
        const jobLabel = params.jobTitle || params.jobId.slice(0, 8);
        void this.inbox.notifyUsers({
          userIds: peerUserIds,
          type: NotificationType.BID_RECEIVED,
          title: `Bid expired: ${jobLabel}`,
          body: 'Another carrier was selected for this job. Your committed vehicle and driver are now available.',
          href: '/carrier/fleet',
          entityType: 'Job',
          entityId: params.jobId,
        });
      }
    } catch (err) {
      this.logger.warn(
        `Expired-bid notify failed for job ${params.jobId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async notifyDetentionStartedSafe(params: {
    jobId: string;
    tripId: string;
    jobTitle: string;
    senderCompanyId: string | null;
  }) {
    if (!this.inbox) return;
    try {
      const senderIds = params.senderCompanyId
        ? await this.inbox.userIdsForCompanies({
            companyIds: [params.senderCompanyId],
            roles: [PlatformRole.SENDER],
          })
        : [];
      let driverUserId: string | null = null;
      if (this.prisma.trip?.findUnique) {
        const tripRow = await this.prisma.trip.findUnique({
          where: { id: params.tripId },
          select: {
            assignment: { select: { driver: { select: { userId: true } } } },
          },
        });
        driverUserId = tripRow?.assignment?.driver?.userId ?? null;
      }
      const jobLabel = params.jobTitle || params.jobId.slice(0, 8);
      if (senderIds.length > 0) {
        await this.inbox.notifyUsersLocalized({
          userIds: senderIds,
          type: NotificationType.DETENTION_STARTED,
          titleKey: 'surcharge.detention.title',
          bodyKey: 'surcharge.detention.body',
          vars: { jobTitle: jobLabel },
          href: `/surcharges`,
          entityType: 'Trip',
          entityId: params.tripId,
        });
      }
      if (driverUserId) {
        await this.inbox.notifyUsersLocalized({
          userIds: [driverUserId],
          type: NotificationType.DETENTION_STARTED,
          titleKey: 'surcharge.detention.title',
          bodyKey: 'surcharge.detention.body',
          vars: { jobTitle: jobLabel },
          href: `/trips/${params.tripId}`,
          entityType: 'Trip',
          entityId: params.tripId,
        });
      }
    } catch (err) {
      this.logger.warn(
        `Detention notify failed for trip ${params.tripId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async notifySurchargeActionRequiredSafe(params: {
    jobId: string;
    tripId: string;
    jobTitle: string;
    senderCompanyId: string | null;
    amountIncGstCents: number;
  }) {
    if (!this.inbox || !params.senderCompanyId) return;
    try {
      const senderIds = await this.inbox.userIdsForCompanies({
        companyIds: [params.senderCompanyId],
        roles: [PlatformRole.SENDER],
      });
      if (senderIds.length === 0) return;
      const jobLabel = params.jobTitle || params.jobId.slice(0, 8);
      const amount = (params.amountIncGstCents / 100).toFixed(2);
      await this.inbox.notifyUsersLocalized({
        userIds: senderIds,
        type: NotificationType.SURCHARGE_ACTION_REQUIRED,
        titleKey: 'surcharge.actionRequired.title',
        bodyKey: 'surcharge.actionRequired.body',
        vars: { jobTitle: jobLabel, amount },
        href: `/surcharges`,
        entityType: 'Trip',
        entityId: params.tripId,
      });
    } catch (err) {
      this.logger.warn(
        `Surcharge action-required notify failed for trip ${params.tripId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async markPaymentFailed(params: {
    paymentEventId?: string;
    paymentIntentId: string;
  }) {
    const pe = params.paymentEventId
      ? await this.prisma.paymentEvent.findUnique({ where: { id: params.paymentEventId } })
      : await this.prisma.paymentEvent.findFirst({
          where: { stripePaymentIntentId: params.paymentIntentId },
        });
    if (!pe) return;

    // Never corrupt a successful charge or locked assignment.
    if (
      pe.status === PaymentEventStatus.SUCCEEDED ||
      pe.status === PaymentEventStatus.CANCELLED
    ) {
      return;
    }

    if (pe.jobId && pe.type === PaymentEventType.CHARGE) {
      const assignment = await this.prisma.assignment.findUnique({
        where: { jobId: pe.jobId },
      });
      if (assignment?.status === AssignmentStatus.LOCKED) {
        return;
      }
    }

    await this.prisma.paymentEvent.update({
      where: { id: pe.id },
      data: { status: PaymentEventStatus.FAILED },
    });
    await this.audit.recordPlatform({
      action: AuditAction.PAYMENT_FAILED,
      entityType: 'PaymentEvent',
      entityId: pe.id,
      metadata: { paymentIntentId: params.paymentIntentId },
    });

    // Accept CHARGE with PENDING assignment: unwind so retry works.
    if (pe.type === PaymentEventType.CHARGE && pe.jobId) {
      const assignment = await this.prisma.assignment.findUnique({
        where: { jobId: pe.jobId },
      });
      if (!assignment || assignment.status === AssignmentStatus.PENDING) {
        if (pe.stripePaymentIntentId) {
          await this.stripe.cancelPaymentIntent(pe.stripePaymentIntentId);
        }
        await this.unwindFailedAccept({
          ...pe,
          status: PaymentEventStatus.FAILED,
        });
      }
    }
  }

  async handleStripeWebhook(rawBody: Buffer, signature: string | undefined) {
    this.ensureDatabase();

    if (this.stripe.isMockMode()) {
      // Allow synthetic mock webhook for QA
      let parsed: { id?: string; type?: string; data?: { object?: { id?: string; metadata?: Record<string, string> } } };
      try {
        parsed = JSON.parse(rawBody.toString('utf8')) as typeof parsed;
      } catch {
        throw new BadRequestException('Invalid mock webhook JSON');
      }
      const eventId = parsed.id ?? `evt_mock_${Date.now()}`;
      const type = parsed.type ?? 'payment_intent.succeeded';
      const dup = await this.prisma.stripeWebhookEvent.findUnique({
        where: { stripeEventId: eventId },
      });
      if (dup) return { received: true, duplicate: true };

      const piId = parsed.data?.object?.id;
      const paymentEventId = parsed.data?.object?.metadata?.paymentEventId;
      // Process before recording so a thrown error lets Stripe/mock retry.
      if (type === 'payment_intent.succeeded' && piId) {
        if (paymentEventId) {
          await this.resolvePaymentIntentSucceeded({
            paymentEventId,
            paymentIntentId: piId,
            source: 'mock_webhook',
          });
        } else {
          const pe = await this.prisma.paymentEvent.findFirst({
            where: { stripePaymentIntentId: piId },
          });
          if (pe) {
            await this.resolvePaymentIntentSucceeded({
              paymentEventId: pe.id,
              paymentIntentId: piId,
              source: 'mock_webhook',
            });
          }
        }
      }
      if (type === 'payment_intent.payment_failed' && piId) {
        await this.markPaymentFailed({ paymentEventId, paymentIntentId: piId });
      }

      await this.prisma.stripeWebhookEvent.create({
        data: { stripeEventId: eventId, type, payload: parsed as object },
      });
      return { received: true, mock: true };
    }

    if (!signature) {
      throw new BadRequestException('Missing Stripe-Signature');
    }

    let event;
    try {
      event = this.stripe.constructWebhookEvent(rawBody, signature);
    } catch (err) {
      this.logger.warn(`Webhook signature failed: ${err instanceof Error ? err.message : err}`);
      throw new BadRequestException('Invalid webhook signature');
    }

    // Atomic claim at entry prevents concurrent duplicate webhook deliveries (QA-FIN-05).
    const dup = await this.prisma.stripeWebhookEvent.findUnique({
      where: { stripeEventId: event.id },
    });
    if (dup) return { received: true, duplicate: true };

    let claimedWebhookEvent = false;
    try {
      await this.prisma.stripeWebhookEvent.create({
        data: {
          stripeEventId: event.id,
          type: event.type,
          payload: event as unknown as object,
        },
      });
      claimedWebhookEvent = true;
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') {
        return { received: true, duplicate: true };
      }
      throw err;
    }

    try {
      if (event.type === 'payment_intent.succeeded') {
        const pi = event.data.object as {
          id: string;
          metadata?: Record<string, string>;
        };
        const paymentEventId = pi.metadata?.paymentEventId;
        if (paymentEventId) {
          await this.resolvePaymentIntentSucceeded({
            paymentEventId,
            paymentIntentId: pi.id,
            source: 'webhook',
          });
        } else {
          const pe = await this.prisma.paymentEvent.findFirst({
            where: { stripePaymentIntentId: pi.id },
          });
          if (pe) {
            await this.resolvePaymentIntentSucceeded({
              paymentEventId: pe.id,
              paymentIntentId: pi.id,
              source: 'webhook',
            });
          }
        }
      }

      if (event.type === 'payment_intent.payment_failed') {
        const pi = event.data.object as {
          id: string;
          metadata?: Record<string, string>;
        };
        await this.markPaymentFailed({
          paymentEventId: pi.metadata?.paymentEventId,
          paymentIntentId: pi.id,
        });
      }

      if (event.type === 'charge.dispute.created' || event.type === 'charge.dispute.updated') {
        const disputeObj = event.data.object as {
          id?: string;
          payment_intent?: string;
          amount?: number;
          reason?: string;
          status?: string;
        };
        const piId = typeof disputeObj.payment_intent === 'string' ? disputeObj.payment_intent : null;
        const pe = piId
          ? await this.prisma.paymentEvent.findFirst({ where: { stripePaymentIntentId: piId } })
          : null;
        this.logger.error(
          `STRIPE CHARGEBACK (${event.type}) dispute=${disputeObj.id} pi=${piId} jobId=${pe?.jobId ?? 'unknown'} amount=${disputeObj.amount} reason=${disputeObj.reason}`,
        );
        await this.audit.recordPlatform({
          action: AuditAction.DISPUTE_OPENED,
          entityType: 'PaymentEvent',
          entityId: pe?.id ?? disputeObj.id ?? event.id,
          metadata: {
            source: 'stripe_webhook_chargeback',
            stripeEventType: event.type,
            stripeDisputeId: disputeObj.id,
            stripePaymentIntentId: piId,
            jobId: pe?.jobId ?? null,
            amountCents: disputeObj.amount ?? null,
            reason: disputeObj.reason ?? null,
          },
        });
      }

      if (event.type === 'charge.refunded' || event.type === 'transfer.reversed') {
        const obj = event.data.object as { id?: string; payment_intent?: string; amount_refunded?: number; amount_reversed?: number };
        await this.audit.recordPlatform({
          action: AuditAction.PAYMENT_REFUND_CREATED,
          entityType: 'StripeEvent',
          entityId: obj.id ?? event.id,
          metadata: {
            source: 'stripe_webhook',
            stripeEventType: event.type,
            stripeObjectId: obj.id ?? null,
            paymentIntentId: typeof obj.payment_intent === 'string' ? obj.payment_intent : null,
            amountRefundedCents: obj.amount_refunded ?? obj.amount_reversed ?? null,
          },
        });
      }

      if (event.type === 'account.updated') {
        const acct = event.data.object as {
          id?: string;
          payouts_enabled?: boolean;
          capabilities?: { transfers?: string };
        };
        if (acct.id) {
          const company = await this.prisma.company.findFirst({
            where: { stripeConnectAccountId: acct.id },
            select: { id: true, stripeConnectPayoutsEnabled: true },
          });
          if (company) {
            const nextEnabled = Boolean(
              acct.payouts_enabled || acct.capabilities?.transfers === 'active',
            );
            if (company.stripeConnectPayoutsEnabled !== nextEnabled) {
              await this.prisma.company.update({
                where: { id: company.id },
                data: { stripeConnectPayoutsEnabled: nextEnabled },
              });
              this.logger.log(
                `Synced Connect payoutsEnabled=${nextEnabled} for company ${company.id} (${acct.id}) via account.updated webhook`,
              );
            }
          }
        }
      }
    } catch (err) {
      // Release claim on transient failure so Stripe retries succeed.
      if (claimedWebhookEvent) {
        await this.prisma.stripeWebhookEvent
          .delete({ where: { stripeEventId: event.id } })
          .catch(() => undefined);
      }
      throw err;
    }

    return { received: true };
  }

  async getJobPaymentStatus(principal: AuthenticatedPrincipal, jobId: string) {
    this.ensureDatabase();
    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new ForbiddenException();

    const job = await this.prisma.job.findFirst({
      where: {
        id: jobId,
        OR: [
          { senderCompanyId: user.companyId },
          { assignment: { carrierCompanyId: user.companyId } },
        ],
      },
      include: {
        assignment: true,
        paymentEvents: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
    });
    if (!job) throw new NotFoundException('Job not found');

    const charge = pickPrimaryFarePaymentEvent(job.paymentEvents);
    return {
      jobId: job.id,
      jobStatus: job.status,
      assignment: job.assignment
        ? {
            id: job.assignment.id,
            status: job.assignment.status,
            lockedAt: job.assignment.lockedAt,
            paidAndConfirmed: isAssignmentPaidAndConfirmed(job.assignment.status),
          }
        : null,
      payment: charge
        ? {
            id: charge.id,
            status: charge.status,
            amountIncGstCents: charge.amountIncGstCents,
            stripePaymentIntentId: charge.stripePaymentIntentId,
          }
        : null,
      canStartTrip: job.assignment?.status === AssignmentStatus.LOCKED,
    };
  }

  async listCarrierAssignments(principal: AuthenticatedPrincipal) {
    this.ensureDatabase();
    if (principal.role !== 'TRANSPORT_COMPANY') {
      throw new ForbiddenException('Carrier required');
    }
    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user?.companyId) throw new NotFoundException();

    const rows = await this.prisma.assignment.findMany({
      where: { carrierCompanyId: user.companyId },
      include: {
        job: {
          select: {
            id: true,
            title: true,
            status: true,
            pricingModel: true,
            estimateIncGstCents: true,
            minVehicleClass: true,
            pickupAt: true,
            requiresSiteInduction: true,
            siteInductionUrl: true,
            siteInductionNotes: true,
            siteInductionMode: true,
            siteInductionDeadlineHours: true,
          },
        },
        proposal: { select: { amountIncGstCents: true, etaMinutes: true } },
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
        trip: {
          include: {
            surcharges: {
              where: { status: SurchargeStatus.PENDING_PAYMENT },
              select: { id: true, kind: true, status: true, amountIncGstCents: true },
            },
          },
        },
        tripExceptions: {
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
          select: { id: true, status: true, kind: true },
          orderBy: { openedAt: 'desc' as const },
          take: 1,
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    const carrierPercent = this.revenueSplit
      ? (
          await this.revenueSplit.resolvePercents({
            referredByAdminUserId: null,
            carrierCompanyId: user.companyId,
            at: new Date(),
          })
        ).percents.carrierPercent
      : 70;

    return rows.map((a) => {
      const tripPreArrival =
        !!a.trip &&
        (a.trip.status === TripStatus.PENDING_GATES ||
          a.trip.status === TripStatus.EN_ROUTE_PICKUP);
      const openTripException = a.tripExceptions?.[0] ?? null;
      const amountIncGstCents = a.proposal.amountIncGstCents;
      const hasSiteInduction = Boolean(a.job.requiresSiteInduction || a.job.siteInductionUrl);
      const inductionDeadlineAt =
        a.trip?.inductionDeadlineAt ??
        (hasSiteInduction
          ? computeInductionDeadlineAt({
              pickupAt: a.job.pickupAt,
              deadlineHours: a.job.siteInductionDeadlineHours,
            })
          : null);
      const inductionStatus = computeInductionStatus({
        hasSiteInduction,
        confirmedAt: a.trip?.driverInductionConfirmedAt,
        deadlineAt: inductionDeadlineAt,
      });
      return {
        id: a.id,
        status: a.status,
        lockedAt: a.lockedAt,
        paidAndConfirmed: isAssignmentPaidAndConfirmed(a.status),
        job: a.job,
        vehicle: a.vehicle,
        driver: a.driver,
        trip: a.trip
          ? { id: a.trip.id, status: a.trip.status }
          : null,
        induction: hasSiteInduction
          ? {
              url: a.job.siteInductionUrl ?? null,
              notes: a.job.siteInductionNotes ?? null,
              mode: a.job.siteInductionMode ?? 'REQUIRED_AFTER_AWARD',
              deadlineAt: inductionDeadlineAt,
              status: inductionStatus,
              confirmedAt: a.trip?.driverInductionConfirmedAt ?? null,
              reference: a.trip?.driverInductionReference ?? null,
              previouslyCompleted: Boolean(a.trip?.driverInductionPreviouslyCompleted),
            }
          : null,
        amountIncGstCents,
        /** Expected carrier net from accepted bid (same base as settlement / earnings). */
        netToCarrierCents: carrierNetPayoutCents(amountIncGstCents, carrierPercent),
        carrierPercent,
        etaMinutes: a.proposal.etaMinutes,
        tripBlockedUntilPaid: isAssignmentPendingPayment(a.status),
        /** Direct assign-board reassign: only before arrival at pickup and without an open exception. */
        canReassign:
          a.status === AssignmentStatus.LOCKED && tripPreArrival && !openTripException,
        openTripExceptionId: openTripException?.id ?? null,
        openTripExceptionStatus: openTripException?.status ?? null,
        openTripExceptionKind: openTripException?.kind ?? null,
        exceptions: a.trip?.surcharges ?? [],
      };
    });
  }

  /**
   * Bid→accept race guard: same leave/busy/open-bid gates as submitProposal + reassign.
   */
  private async assertProposalCrewAvailableAtAccept(params: {
    jobId: string;
    vehicleId: string | null;
    driverId: string | null;
    pickupAt: Date | null;
    routeDurationMinutes: number | null;
    routeFatigueBreakMinutes: number | null;
    excludeAssignmentId?: string | null;
  }) {
    if (!params.vehicleId || !params.driverId) {
      throw new BadRequestException({
        message: 'Proposal must have vehicle and driver before accept',
        code: 'CREW_REQUIRED_FOR_ACCEPT',
      });
    }
    const executionWindow = calculateJobExecutionWindow({
      pickupAt: params.pickupAt,
      routeDurationMinutes: params.routeDurationMinutes,
      routeFatigueBreakMinutes: params.routeFatigueBreakMinutes,
    });
    await assertDriverAvailabilityForWindow(this.prisma, {
      driverId: params.driverId,
      windowStart: executionWindow.windowStart,
      windowEnd: executionWindow.windowEnd,
      excludeJobId: params.jobId,
    });
    await assertCrewNotBusyElsewhere(this.prisma, {
      vehicleId: params.vehicleId,
      driverId: params.driverId,
      excludeJobId: params.jobId,
      excludeAssignmentId: params.excludeAssignmentId ?? undefined,
      windowStart: executionWindow.windowStart,
      windowEnd: executionWindow.windowEnd,
    });
  }

  /**
   * Re-accept after marketplace re-list: reuse succeeded fare charge (no second PI).
   */
  private async acceptWithPriorCharge(params: {
    userId: string;
    jobId: string;
    proposal: {
      id: string;
      carrierCompanyId: string;
      vehicleId: string | null;
      driverId: string | null;
      amountIncGstCents: number;
      amountExGstCents: number;
      amountGstCents: number;
    };
    /** Settlement gross inc GST after applying sender platform fee (matches priorCharge.amountIncGstCents). */
    chargeIncGstCents?: number;
    priorCharge: {
      id: string;
      stripePaymentIntentId: string | null;
      amountIncGstCents: number;
      metadata: Prisma.JsonValue;
    };
    acceptKey: string;
  }) {
    const { userId, jobId, proposal, priorCharge, acceptKey } = params;
    const expectedChargeIncGstCents = params.chargeIncGstCents ?? proposal.amountIncGstCents;
    if (!priorCharge.stripePaymentIntentId) {
      throw new BadRequestException('Prior charge missing PaymentIntent id');
    }

    // Never silently settle Carrier 2 on a mismatched prior charge amount (QA-OPS-04).
    // Compare settlement gross (base + exclusive fee when configured) against priorCharge.
    if (expectedChargeIncGstCents !== priorCharge.amountIncGstCents) {
      throw new BadRequestException({
        code: 'RESCUE_PRICE_MISMATCH',
        message: `Rescue charge (${expectedChargeIncGstCents}c) differs from prior held charge (${priorCharge.amountIncGstCents}c). Refund prior charge and create a fresh charge for the new bid.`,
        proposalAmountIncGstCents: proposal.amountIncGstCents,
        expectedChargeIncGstCents,
        priorChargeAmountIncGstCents: priorCharge.amountIncGstCents,
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      // Row-level lock on Job prevents concurrent double-accept race on rescue re-accept (QA-OPS-03).
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await tx.$executeRaw`SELECT id FROM "Job" WHERE id = ${jobId} FOR UPDATE`;
      }
      const existingAssignment = await tx.assignment.findUnique({ where: { jobId } });
      let assignment;
      if (existingAssignment) {
        const claimed = await tx.assignment.updateMany({
          where: { id: existingAssignment.id, status: AssignmentStatus.CANCELLED },
          data: {
            proposalId: proposal.id,
            carrierCompanyId: proposal.carrierCompanyId,
            vehicleId: proposal.vehicleId,
            driverId: proposal.driverId,
            status: AssignmentStatus.PENDING,
            lockedAt: null,
          },
        });
        if (claimed.count !== 1) {
          throw new ConflictException('Another proposal was already accepted for this job');
        }
        assignment = await tx.assignment.findUniqueOrThrow({ where: { id: existingAssignment.id } });
      } else {
        assignment = await tx.assignment.create({
          data: {
            jobId,
            proposalId: proposal.id,
            carrierCompanyId: proposal.carrierCompanyId,
            vehicleId: proposal.vehicleId,
            driverId: proposal.driverId,
            status: AssignmentStatus.PENDING,
          },
        });
      }

      await tx.proposal.update({
        where: { id: proposal.id },
        data: { status: ProposalStatus.ACCEPTED },
      });

      const conflictPeers = await tx.proposal.findMany({
        where: {
          status: ProposalStatus.SUBMITTED,
          OR: [
            { jobId, id: { not: proposal.id } },
            ...(proposal.vehicleId
              ? [{ vehicleId: proposal.vehicleId, id: { not: proposal.id } }]
              : []),
            ...(proposal.driverId
              ? [{ driverId: proposal.driverId, id: { not: proposal.id } }]
              : []),
          ],
        },
      });
      if (conflictPeers.length > 0) {
        await tx.proposal.updateMany({
          where: { id: { in: conflictPeers.map((p) => p.id) } },
          data: { status: ProposalStatus.EXPIRED },
        });
      }

      await tx.job.update({
        where: { id: jobId },
        data: {
          status: JobStatus.ASSIGNED,
          marketplacePriority: false,
          rescueDiscountPercent: null,
          rescueCarrierBonusPercent: null,
        },
      });

      const priorMeta =
        priorCharge.metadata && typeof priorCharge.metadata === 'object'
          ? (priorCharge.metadata as Record<string, unknown>)
          : {};
      await tx.paymentEvent.update({
        where: { id: priorCharge.id },
        data: {
          metadata: {
            ...priorMeta,
            proposalId: proposal.id,
            assignmentId: assignment.id,
            acceptKey,
            reusedCharge: true,
            conflictIds: conflictPeers.map((p) => p.id),
          } as Prisma.InputJsonValue,
        },
      });

      return { assignment, conflictIds: conflictPeers.map((p) => p.id) };
    });

    for (const cid of created.conflictIds) {
      await this.audit.recordPlatform({
        action: AuditAction.PROPOSAL_EXPIRED_CONFLICT,
        actorUserId: userId,
        entityType: 'Proposal',
        entityId: cid,
        metadata: { jobId, acceptedProposalId: proposal.id, reusedCharge: true },
      });
    }
    await this.audit.recordPlatform({
      action: AuditAction.PROPOSAL_ACCEPTED,
      actorUserId: userId,
      entityType: 'Proposal',
      entityId: proposal.id,
      metadata: {
        jobId,
        assignmentId: created.assignment.id,
        reusedCharge: true,
        paymentEventId: priorCharge.id,
      },
    });

    await this.markPaidAndLock({
      paymentEventId: priorCharge.id,
      paymentIntentId: priorCharge.stripePaymentIntentId,
      source: 'rescue_reaccept_prior_charge',
    });

    const paymentEvent = await this.prisma.paymentEvent.findUnique({
      where: { id: priorCharge.id },
    });
    const assignment = await this.prisma.assignment.findUnique({
      where: { id: created.assignment.id },
    });

    return {
      ...this.buildAcceptResponse(
        paymentEvent ?? {
          id: priorCharge.id,
          status: PaymentEventStatus.SUCCEEDED,
          amountIncGstCents: priorCharge.amountIncGstCents,
          stripePaymentIntentId: priorCharge.stripePaymentIntentId,
          jobId,
        },
        assignment,
        false,
      ),
      clientSecret: null,
      publishableKey: this.stripe.publishableKey(),
      stripeStatus: 'succeeded',
      mock: this.stripe.isMockMode(),
      message: 'Prior fare reused — assignment locked (marketplace rescue)',
    };
  }

  async refundStub(principal: AuthenticatedPrincipal, jobId: string) {
    this.ensureDatabase();
    if (principal.role !== 'SENDER' && principal.kind !== 'admin') {
      throw new ForbiddenException();
    }

    let jobWhere: { id: string; senderCompanyId?: string } = { id: jobId };
    if (principal.kind === 'user') {
      const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
      if (!user?.companyId) throw new NotFoundException('Sender company not found');
      jobWhere = { id: jobId, senderCompanyId: user.companyId };
    }

    const job = await this.prisma.job.findFirst({
      where: jobWhere,
      include: {
        trip: {
          select: {
            id: true,
            status: true,
            startedAt: true,
            completedAt: true,
            podStorageKey: true,
          },
        },
      },
    });
    if (!job) {
      throw new NotFoundException('Job not found');
    }

    // Senders cannot self-refund once a trip has started, is in transit, or has been completed/POD-finalized.
    // Admins may still issue refunds as part of dispute resolution.
    if (principal.kind !== 'admin') {
      const tripActiveOrDone = Boolean(
        job.trip &&
          (job.trip.startedAt ||
            job.trip.completedAt ||
            job.trip.podStorageKey ||
            job.trip.status === TripStatus.EN_ROUTE_PICKUP ||
            job.trip.status === TripStatus.AT_PICKUP ||
            job.trip.status === TripStatus.IN_TRANSIT ||
            job.trip.status === TripStatus.AT_DROPOFF ||
            job.trip.status === TripStatus.COMPLETED),
      );
      if (
        tripActiveOrDone ||
        job.status === JobStatus.IN_TRANSIT ||
        job.status === JobStatus.COMPLETED
      ) {
        throw new BadRequestException(
          'Cannot self-refund a job once the trip has started or been completed. Please open a dispute or contact CLOX Support.',
        );
      }
    }

    const pe = await this.prisma.paymentEvent.findFirst({
      where: {
        jobId,
        type: PaymentEventType.CHARGE,
        status: PaymentEventStatus.SUCCEEDED,
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!pe?.stripePaymentIntentId) {
      throw new BadRequestException('No succeeded charge to refund');
    }

    // Reverse carrier payout first if already transferred. Never swallow failure (QA-FIN-04).
    const reversalResult = await this.adjustForMarketplaceRelease(jobId);
    if (reversalResult && 'reversalFailed' in reversalResult && reversalResult.reversalFailed) {
      throw new BadRequestException(
        'Cannot refund sender: carrier transfer reversal failed. Escalate to Super Admin finance.',
      );
    }

    const idempotencyKey = `refund:${jobId}:${pe.id}`;
    const existingRefund = await this.prisma.paymentEvent.findFirst({
      where: { jobId, type: PaymentEventType.REFUND, status: PaymentEventStatus.SUCCEEDED },
    });
    if (existingRefund?.stripeRefundId) {
      return {
        success: true,
        refundId: existingRefund.stripeRefundId,
        message: 'Refund already recorded',
        mock: this.stripe.isMockMode(),
      };
    }

    const refund = await this.stripe.createRefundStub({
      paymentIntentId: pe.stripePaymentIntentId,
      idempotencyKey,
    });

    // Also refund any paid surcharges on this job (QA-FIN-04).
    const paidSurchargeEvents = await this.prisma.paymentEvent.findMany({
      where: {
        jobId,
        type: PaymentEventType.SURCHARGE,
        status: PaymentEventStatus.SUCCEEDED,
        stripePaymentIntentId: { not: null },
      },
    });
    for (const spe of paidSurchargeEvents) {
      if (!spe.stripePaymentIntentId) continue;
      const surchargeRefundKey = `refund-surcharge:${jobId}:${spe.id}`;
      const existingSurchargeRefund = await this.prisma.paymentEvent.findFirst({
        where: { jobId, type: PaymentEventType.REFUND, idempotencyKey: surchargeRefundKey },
      });
      if (!existingSurchargeRefund) {
        const sRefund = await this.stripe.createRefundStub({
          paymentIntentId: spe.stripePaymentIntentId,
          idempotencyKey: surchargeRefundKey,
        });
        await this.prisma.paymentEvent.create({
          data: {
            jobId,
            type: PaymentEventType.REFUND,
            status: PaymentEventStatus.SUCCEEDED,
            amountExGstCents: spe.amountExGstCents,
            amountGstCents: spe.amountGstCents,
            amountIncGstCents: spe.amountIncGstCents,
            currency: spe.currency,
            stripeRefundId: sRefund.id,
            stripePaymentIntentId: spe.stripePaymentIntentId,
            idempotencyKey: surchargeRefundKey,
            metadata: { source: 'refund_api_surcharge', mock: sRefund.mock },
          },
        });
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.paymentEvent.create({
        data: {
          jobId,
          type: PaymentEventType.REFUND,
          status: PaymentEventStatus.SUCCEEDED,
          amountExGstCents: pe.amountExGstCents,
          amountGstCents: pe.amountGstCents,
          amountIncGstCents: pe.amountIncGstCents,
          currency: pe.currency,
          stripeRefundId: refund.id,
          stripePaymentIntentId: pe.stripePaymentIntentId,
          idempotencyKey,
          metadata: { source: 'refund_api', mock: refund.mock },
        },
      });

      // Void ONLY unpaid lines; preserve immutable PAID history and append negative clawbacks for paid admin lines (QA-FIN-04).
      await tx.settlementLine.updateMany({
        where: {
          jobId,
          status: { in: [SettlementLineStatus.ACCRUED, SettlementLineStatus.PAYABLE] },
        },
        data: { status: SettlementLineStatus.VOID },
      });

      const paidAdminLines = await tx.settlementLine.findMany({
        where: {
          jobId,
          status: SettlementLineStatus.PAID,
          recipientType: {
            in: [SettlementRecipientType.STATE_MASTER, SettlementRecipientType.LOCAL_BDE],
          },
          amountCents: { gt: 0 },
        },
      });
      if (paidAdminLines.length > 0) {
        await tx.settlementLine.createMany({
          data: paidAdminLines.map((line) => ({
            jobId,
            recipientType: line.recipientType,
            sharePercent: line.sharePercent,
            amountCents: -line.amountCents,
            currency: line.currency,
            status: SettlementLineStatus.ACCRUED,
            regionId: line.regionId,
            territoryId: line.territoryId,
            policyVersionId: line.policyVersionId,
            adminPackageId: line.adminPackageId,
            adminUserId: line.adminUserId,
          })),
        });
      }

      // Atomically cancel active Job, Assignment, and Trip so refunded loads cannot be picked up (QA-FIN-04).
      if (job.status !== JobStatus.COMPLETED && job.status !== JobStatus.CANCELLED) {
        await tx.job.update({
          where: { id: jobId },
          data: { status: JobStatus.CANCELLED },
        });
      }
      await tx.assignment.updateMany({
        where: {
          jobId,
          status: { notIn: [AssignmentStatus.COMPLETED, AssignmentStatus.CANCELLED] },
        },
        data: { status: AssignmentStatus.CANCELLED },
      });
      if (job.trip && job.trip.status !== TripStatus.COMPLETED && job.trip.status !== TripStatus.CANCELLED) {
        await tx.trip.update({
          where: { id: job.trip.id },
          data: { status: TripStatus.CANCELLED },
        });
      }
    });

    // Auto-issue ATO Adjustment Notes if sequential invoices were already issued (QA-FIN-04).
    if (this.financialDocs) {
      try {
        const carrierLine = await this.prisma.settlementLine.findFirst({
          where: { jobId, recipientType: SettlementRecipientType.CARRIER },
          select: { amountCents: true },
          orderBy: { createdAt: 'asc' },
        });
        await this.financialDocs.issueAdjustmentNotesForJob({
          jobId,
          reason: 'Full job refund',
          deltaSenderExGstCents: -pe.amountExGstCents,
          deltaCarrierExGstCents: -(carrierLine?.amountCents ?? 0),
          actorAdminId: principal.id,
        });
      } catch (err) {
        this.logger.warn(
          `Adjustment notes skipped on refund job=${jobId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    await this.audit.recordPlatform({
      action: AuditAction.PAYMENT_REFUND_CREATED,
      actorUserId: principal.kind === 'user' ? principal.id : undefined,
      actorAdminId: principal.kind === 'admin' ? principal.id : undefined,
      entityType: 'PaymentEvent',
      entityId: pe.id,
      metadata: { refundId: refund.id, mock: refund.mock },
    });
    return {
      success: true,
      refundId: refund.id,
      message: 'Fare refunded to sender; active job cancelled and settlement ledger adjusted',
      mock: refund.mock,
    };
  }

  /**
   * Refund an already-PAID surcharge (used by DisputesService on FAVOR_SENDER / WAIVE_SURCHARGE — QA-FIN-06).
   */
  async refundSurcharge(principal: AuthenticatedPrincipal, surchargeId: string) {
    this.ensureDatabase();
    const surcharge = await this.prisma.surcharge.findUnique({
      where: { id: surchargeId },
    });
    if (!surcharge) {
      throw new NotFoundException('Surcharge not found');
    }
    if (surcharge.status !== SurchargeStatus.PAID) {
      return this.waiveSurcharge(principal, surchargeId);
    }

    const pe = surcharge.paymentEventId
      ? await this.prisma.paymentEvent.findUnique({ where: { id: surcharge.paymentEventId } })
      : null;

    let refundId: string | null = null;
    if (pe?.stripePaymentIntentId) {
      const idempotencyKey = `refund-surcharge:${surcharge.jobId}:${pe.id}`;
      const existing = await this.prisma.paymentEvent.findFirst({
        where: { jobId: surcharge.jobId, type: PaymentEventType.REFUND, idempotencyKey },
      });
      if (existing?.stripeRefundId) {
        refundId = existing.stripeRefundId;
      } else {
        const refund = await this.stripe.createRefundStub({
          paymentIntentId: pe.stripePaymentIntentId,
          idempotencyKey,
        });
        refundId = refund.id;
        await this.prisma.paymentEvent.create({
          data: {
            jobId: surcharge.jobId,
            type: PaymentEventType.REFUND,
            status: PaymentEventStatus.SUCCEEDED,
            amountExGstCents: pe.amountExGstCents,
            amountGstCents: pe.amountGstCents,
            amountIncGstCents: pe.amountIncGstCents,
            currency: pe.currency,
            stripeRefundId: refund.id,
            stripePaymentIntentId: pe.stripePaymentIntentId,
            idempotencyKey,
            metadata: { source: 'dispute_surcharge_refund', surchargeId, mock: refund.mock },
          },
        });
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.surcharge.update({
        where: { id: surchargeId },
        data: {
          status: SurchargeStatus.WAIVED,
          waivedAt: new Date(),
          waivedByAdminId: principal.id,
        },
      });
      // Void unpaid carrier surcharge line or append negative clawback if already paid.
      const unpaidCarrierLine = await tx.settlementLine.findFirst({
        where: {
          jobId: surcharge.jobId,
          recipientType: SettlementRecipientType.CARRIER,
          amountCents: surcharge.amountIncGstCents,
          status: { in: [SettlementLineStatus.ACCRUED, SettlementLineStatus.PAYABLE] },
        },
      });
      if (unpaidCarrierLine) {
        await tx.settlementLine.update({
          where: { id: unpaidCarrierLine.id },
          data: { status: SettlementLineStatus.VOID },
        });
      } else {
        await tx.settlementLine.create({
          data: {
            jobId: surcharge.jobId,
            recipientType: SettlementRecipientType.CARRIER,
            sharePercent: 100,
            amountCents: -surcharge.amountIncGstCents,
            status: SettlementLineStatus.ACCRUED,
          },
        });
      }
    });

    return { waived: true, refunded: true, refundId };
  }

  /**
   * M10 §6.7 — marketplace release / re-list:
   * - Do **not** refund sender (escrow stays on platform for re-award).
   * - Reverse carrier Transfer if already paid out.
   * - VOID settlement lines so the next accept recreates accruals for the new carrier.
   */
  async adjustForMarketplaceRelease(jobId: string): Promise<{
    status: 'HELD' | 'REVERSED' | 'NO_CHARGE' | 'ALREADY_ADJUSTED';
    transferId?: string | null;
    reversalId?: string | null;
    amountCents?: number | null;
    mock?: boolean;
    message: string;
  }> {
    this.ensureDatabase();

    const charge = await this.prisma.paymentEvent.findFirst({
      where: {
        jobId,
        type: PaymentEventType.CHARGE,
        status: PaymentEventStatus.SUCCEEDED,
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!charge) {
      return {
        status: 'NO_CHARGE',
        amountCents: null,
        message: 'No succeeded fare charge — nothing to hold or reverse',
      };
    }

    const priorReversal = await this.prisma.paymentEvent.findFirst({
      where: {
        jobId,
        type: PaymentEventType.TRANSFER_REVERSAL,
        status: PaymentEventStatus.SUCCEEDED,
      },
      orderBy: { createdAt: 'desc' },
    });

    const transfer = await this.prisma.paymentEvent.findFirst({
      where: {
        jobId,
        type: PaymentEventType.TRANSFER,
        status: PaymentEventStatus.SUCCEEDED,
      },
      orderBy: { createdAt: 'desc' },
    });

    let reversalId: string | null = priorReversal?.stripeRefundId ?? null;
    let mock = false;
    let status: 'HELD' | 'REVERSED' | 'ALREADY_ADJUSTED' = 'HELD';

    if (priorReversal && transfer?.stripeTransferId) {
      status = 'ALREADY_ADJUSTED';
    } else if (transfer?.stripeTransferId) {
      const idempotencyKey = `transfer-reversal:${jobId}:${transfer.stripeTransferId}`;
      try {
        const reversal = await this.stripe.createTransferReversal({
          transferId: transfer.stripeTransferId,
          amountCents: transfer.amountIncGstCents,
          idempotencyKey,
          metadata: { jobId, paymentEventId: transfer.id, reason: 'marketplace_release' },
        });
        reversalId = reversal.id;
        mock = reversal.mock;
        status = 'REVERSED';
        await this.prisma.paymentEvent.create({
          data: {
            jobId,
            type: PaymentEventType.TRANSFER_REVERSAL,
            status: PaymentEventStatus.SUCCEEDED,
            amountExGstCents: transfer.amountExGstCents,
            amountGstCents: transfer.amountGstCents,
            amountIncGstCents: transfer.amountIncGstCents,
            currency: transfer.currency,
            // Reuse refund id column for Stripe reversal id (no dedicated column).
            stripeRefundId: reversal.id,
            stripeTransferId: transfer.stripeTransferId,
            idempotencyKey,
            metadata: {
              reason: 'marketplace_release',
              originalTransferEventId: transfer.id,
              mock: reversal.mock,
            },
          },
        });
        await this.audit.recordPlatform({
          action: AuditAction.PAYMENT_TRANSFER_REVERSED,
          entityType: 'Job',
          entityId: jobId,
          metadata: {
            transferId: transfer.stripeTransferId,
            reversalId: reversal.id,
            amountCents: transfer.amountIncGstCents,
            mock: reversal.mock,
          },
        });
      } catch (err) {
        this.logger.warn(
          `TransferReversal failed job=${jobId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw new BadRequestException({
          message: 'Failed to reverse carrier transfer on marketplace release',
          code: 'TRANSFER_REVERSAL_FAILED',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    await this.prisma.settlementLine.updateMany({
      where: {
        jobId,
        status: {
          in: [
            SettlementLineStatus.ACCRUED,
            SettlementLineStatus.PAYABLE,
            SettlementLineStatus.PAID,
          ],
        },
      },
      data: { status: SettlementLineStatus.VOID },
    });

    return {
      status,
      transferId: transfer?.stripeTransferId ?? null,
      reversalId,
      amountCents: charge.amountIncGstCents,
      mock,
      message:
        status === 'REVERSED'
          ? 'Carrier transfer reversed; fare held on platform for re-award'
          : status === 'ALREADY_ADJUSTED'
            ? 'Transfer already reversed; fare held on platform'
            : 'Fare held on platform (no carrier transfer yet); settlement lines voided for re-award',
    };
  }

  /**
   * After client-side SCA (`confirmCardPayment`), re-read the PaymentIntent from Stripe
   * and lock the assignment if succeeded (webhook may lag locally).
   */
  async syncJobPayment(principal: AuthenticatedPrincipal, jobId: string) {
    this.ensureDatabase();
    if (principal.role !== 'SENDER') {
      throw new ForbiddenException('Sender required');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: principal.id },
      include: { company: { select: { stripeCustomerId: true } } },
    });
    if (!user?.companyId) throw new NotFoundException('Sender company not found');

    const job = await this.prisma.job.findFirst({
      where: { id: jobId, senderCompanyId: user.companyId },
      include: { assignment: true },
    });
    if (!job) throw new NotFoundException('Job not found');

    const pe = await this.prisma.paymentEvent.findFirst({
      where: { jobId, type: PaymentEventType.CHARGE },
      orderBy: { createdAt: 'desc' },
    });
    if (!pe?.stripePaymentIntentId) {
      throw new BadRequestException('No payment intent to sync');
    }

    const status = await this.stripe.retrievePaymentIntentStatus(pe.stripePaymentIntentId);
    if (status === 'succeeded') {
      await this.markPaidAndLock({
        paymentEventId: pe.id,
        paymentIntentId: pe.stripePaymentIntentId,
        source: 'client_sync',
      });
    } else if (status === 'canceled') {
      await this.prisma.paymentEvent.update({
        where: { id: pe.id },
        data: { status: PaymentEventStatus.FAILED },
      });
      if (!job.assignment || job.assignment.status === AssignmentStatus.PENDING) {
        await this.unwindFailedAccept({
          ...pe,
          status: PaymentEventStatus.FAILED,
        });
      }
    } else if (status === 'requires_action') {
      await this.prisma.paymentEvent.update({
        where: { id: pe.id },
        data: { status: PaymentEventStatus.REQUIRES_ACTION },
      });
    } else if (status === 'requires_payment_method' || status === 'requires_confirmation') {
      if (pe.status !== PaymentEventStatus.PENDING) {
        await this.prisma.paymentEvent.update({
          where: { id: pe.id },
          data: { status: PaymentEventStatus.PENDING },
        });
      }
    }

    const freshPe = await this.prisma.paymentEvent.findUnique({ where: { id: pe.id } });
    const assignment = await this.prisma.assignment.findUnique({ where: { jobId } });
    const clientSecret =
      freshPe?.status === PaymentEventStatus.REQUIRES_ACTION ||
      freshPe?.status === PaymentEventStatus.PENDING
        ? await this.stripe.retrievePaymentIntentClientSecret(pe.stripePaymentIntentId)
        : null;
    const customerSessionClientSecret = clientSecret
      ? await this.stripe.createCustomerSessionForPaymentElement?.(user.company?.stripeCustomerId)
      : null;

    return {
      ...this.buildAcceptResponse(
        freshPe ?? pe,
        assignment,
        true,
      ),
      clientSecret,
      ...(customerSessionClientSecret ? { customerSessionClientSecret } : {}),
      publishableKey: this.stripe.publishableKey(),
      stripeStatus: status,
      mock: this.stripe.isMockMode(),
      message:
        assignment?.status === AssignmentStatus.LOCKED
          ? 'Payment succeeded — assignment locked'
          : status === 'requires_action'
            ? 'Complete SCA with clientSecret'
            : status === 'requires_payment_method' || status === 'requires_confirmation'
              ? 'Complete card payment to lock assignment'
              : `Payment status: ${status ?? 'unknown'}`,
    };
  }

  /**
   * M12 — Transfer carrier share after clearing window (default 7 days; 0 = immediate).
   * Sums all unpaid CARRIER SettlementLines (base fare + paid surcharges).
   * Late surcharge lines after a prior Transfer get a separate top-up Transfer
   * (idempotency key scoped to the unpaid line ids).
   */
  async tryDisburseCarrierTransfer(jobId: string): Promise<{
    transferred: boolean;
    reason?: string;
    transferId?: string;
    mock?: boolean;
  }> {
    this.ensureDatabase();

    const trip = await this.prisma.trip.findFirst({
      where: { jobId, status: TripStatus.COMPLETED },
      select: { completedAt: true },
    });
    if (!trip?.completedAt) {
      return { transferred: false, reason: 'trip_not_completed' };
    }

    const clearingDays = await this.carrierClearingDays();
    const clearingMs = clearingDays * 24 * 60 * 60 * 1000;
    if (Date.now() < trip.completedAt.getTime() + clearingMs) {
      return { transferred: false, reason: 'clearing_hold' };
    }

    // Escrow hold gate: block payout whenever any Dispute or TripException is open (QA-FIN-03).
    if (typeof this.prisma.dispute?.count === 'function') {
      const openDisputes = await this.prisma.dispute.count({
        where: {
          jobId,
          status: {
            in: [
              DisputeStatus.OPEN_TRIAGE,
              DisputeStatus.TRIAGED,
              DisputeStatus.ESCALATED_STATE,
              DisputeStatus.ESCALATED_SUPER,
            ],
          },
        },
      });
      if (openDisputes > 0) {
        return { transferred: false, reason: 'open_dispute_hold' };
      }
    }
    if (typeof this.prisma.tripException?.count === 'function') {
      const openExceptions = await this.prisma.tripException.count({
        where: {
          jobId,
          status: {
            in: [
              TripExceptionStatus.OPEN,
              TripExceptionStatus.AWAITING_CARRIER,
              TripExceptionStatus.AWAITING_SENDER_APPROVAL,
              TripExceptionStatus.REASSIGN_IN_PROGRESS,
              TripExceptionStatus.ESCALATED,
            ],
          },
        },
      });
      if (openExceptions > 0) {
        return { transferred: false, reason: 'open_exception_hold' };
      }
    }

    const carrierLines = await this.prisma.settlementLine.findMany({
      where: {
        jobId,
        recipientType: SettlementRecipientType.CARRIER,
        status: { in: [SettlementLineStatus.ACCRUED, SettlementLineStatus.PAYABLE] },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (carrierLines.length === 0) {
      const paid = await this.prisma.settlementLine.findFirst({
        where: {
          jobId,
          recipientType: SettlementRecipientType.CARRIER,
          status: SettlementLineStatus.PAID,
        },
      });
      return paid
        ? { transferred: false, reason: 'already_paid' }
        : { transferred: false, reason: 'no_carrier_line' };
    }

    const amountCents = carrierLines.reduce((sum, l) => sum + l.amountCents, 0);
    if (amountCents <= 0) {
      return { transferred: false, reason: 'zero_carrier_amount' };
    }

    const lineIds = carrierLines.map((l) => l.id).sort();
    // Deterministic hashed key (never exceeds Stripe's 255-char Idempotency-Key limit — QA-FIN-03).
    const lineHash = hashValue(lineIds.join(',')).slice(0, 32);
    const idempotencyKey = `carrier-transfer:${jobId}:${lineHash}`;
    const currency = carrierLines[0]?.currency ?? 'AUD';

    const existingTransfer = await this.prisma.paymentEvent.findFirst({
      where: {
        jobId,
        type: PaymentEventType.TRANSFER,
        status: PaymentEventStatus.SUCCEEDED,
        idempotencyKey,
      },
    });
    if (existingTransfer?.stripeTransferId) {
      await this.prisma.settlementLine.updateMany({
        where: {
          id: { in: lineIds },
          status: { not: SettlementLineStatus.PAID },
        },
        data: { status: SettlementLineStatus.PAID, paidAt: new Date() },
      });
      return {
        transferred: false,
        reason: 'already_transferred',
        transferId: existingTransfer.stripeTransferId,
      };
    }

    const assignment = await this.prisma.assignment.findUnique({
      where: { jobId },
      include: {
        carrierCompany: {
          select: {
            id: true,
            abn: true,
            gstRegistered: true,
            abrStatus: true,
            stripeConnectAccountId: true,
            stripeConnectPayoutsEnabled: true,
          },
        },
      },
    });
    const dest = assignment?.carrierCompany?.stripeConnectAccountId;
    if (!dest) {
      return { transferred: false, reason: 'carrier_connect_missing' };
    }
    if (!assignment?.carrierCompany?.stripeConnectPayoutsEnabled) {
      return { transferred: false, reason: 'carrier_payouts_disabled' };
    }

    // Spec §6 & §7.5: Pre-payout ABR check — hold payout if ABN is cancelled
    const carrierCo = assignment.carrierCompany;
    if (carrierCo.abrStatus === 'CANCELLED') {
      return { transferred: false, reason: 'carrier_abn_cancelled' };
    }
    if (this.abr && carrierCo.abn) {
      const abrCheck = await this.abr.verifyAndRecordCompanyAbn({
        companyId: carrierCo.id,
        abn: carrierCo.abn,
        trigger: 'PRE_PAYOUT',
      });
      if (abrCheck.abnCancelled) {
        return { transferred: false, reason: 'carrier_abn_cancelled' };
      }
    }

    // Spec §4.2 / Acceptance Test #4: GST-registered carrier must have accepted current RCTI agreement
    if (carrierCo.gstRegistered && this.financialDocs) {
      const activeAcc = await this.financialDocs.getCurrentActiveAcceptance(
        carrierCo.id,
      );
      if (!activeAcc) {
        return { transferred: false, reason: 'rcti_agreement_missing' };
      }
    }

    let transfer;
    try {
      transfer = await this.stripe.createTransfer({
        amountCents,
        destinationAccountId: dest,
        idempotencyKey,
        transferGroup: jobId,
        metadata: {
          jobId,
          settlementLineIds: lineIds.join(','),
          companyId: assignment.carrierCompany.id,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Carrier transfer failed job=${jobId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        transferred: false,
        reason: err instanceof Error ? err.message : 'transfer_failed',
      };
    }

    const effectiveGstPercent = await this.getEffectiveGstPercent();
    const transferGstSplit =
      carrierCo.gstRegistered && effectiveGstPercent > 0
        ? splitIncGst(amountCents, effectiveGstPercent)
        : { amountExGstCents: amountCents, amountGstCents: 0, amountIncGstCents: amountCents };

    await this.prisma.$transaction(async (tx) => {
      await tx.paymentEvent.create({
        data: {
          jobId,
          type: PaymentEventType.TRANSFER,
          status: PaymentEventStatus.SUCCEEDED,
          amountExGstCents: transferGstSplit.amountExGstCents,
          amountGstCents: transferGstSplit.amountGstCents,
          amountIncGstCents: amountCents,
          currency,
          stripeTransferId: transfer.id,
          idempotencyKey,
          metadata: {
            recipientType: SettlementRecipientType.CARRIER,
            companyId: assignment.carrierCompany.id,
            settlementLineIds: lineIds,
            destination: dest,
            mock: transfer.mock,
          },
        },
      });
      await tx.settlementLine.updateMany({
        where: { id: { in: lineIds }, status: { not: SettlementLineStatus.PAID } },
        data: { status: SettlementLineStatus.PAID, paidAt: new Date() },
      });
    });

    await this.audit.recordPlatform({
      action: AuditAction.PAYMENT_TRANSFER_CREATED,
      entityType: 'Job',
      entityId: jobId,
      metadata: {
        transferId: transfer.id,
        amountCents,
        settlementLineIds: lineIds,
        destination: dest,
        mock: transfer.mock,
      },
    });

    return {
      transferred: true,
      transferId: transfer.id,
      mock: transfer.mock,
    };
  }
}
