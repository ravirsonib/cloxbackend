import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AssignmentStatus,
  NotificationType,
  PlatformRole,
  TripStatus,
} from '@prisma/client';
import type { AppEnv } from '../../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';
import { withPostgresAdvisoryLock } from '../../common/services/advisory-lock.util';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';

const LOOKAHEAD_MS = 60 * 60 * 1000; // 60 minutes before pickup
const GRACE_PAST_MS = 15 * 60 * 1000; // up to 15 minutes past pickup if not started
const INDUCTION_DAY_BEFORE_MS = 26 * 60 * 60 * 1000; // day-before reminder window (~24-26h before pickup)

/**
 * Periodically scans for locked, unstarted trips whose scheduled pickup is approaching
 * and sends a single idempotent TRIP_REMINDER notification (in-app + mobile push) to the driver.
 */
@Injectable()
export class TripReminderWatchdog implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TripReminderWatchdog.name);
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppEnv, true>,
    @Optional() private readonly inbox?: InAppNotificationsService,
  ) {}

  onModuleInit() {
    const nodeEnv = this.config.get('NODE_ENV', { infer: true });
    const ms = this.config.get('TRIP_REMINDER_WATCHDOG_MS', { infer: true });
    if (nodeEnv === 'test' || !ms || ms <= 0) {
      return;
    }
    this.timer = setInterval(() => {
      void withPostgresAdvisoryLock(this.prisma, 'clox:watchdog:trip-reminder', () =>
        this.runReminderSweep(),
      );
    }, ms);
    this.timer.unref?.();
    this.logger.log(`Trip pickup reminder watchdog scheduled every ${ms}ms`);
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runReminderSweep(now: Date = new Date()): Promise<{ reminded: number }> {
    if (this.isRunning || !this.inbox || !this.prisma.isConnected()) {
      return { reminded: 0 };
    }
    this.isRunning = true;
    let reminded = 0;

    try {
      const windowStart = new Date(now.getTime() - GRACE_PAST_MS);
      const windowEnd = new Date(now.getTime() + LOOKAHEAD_MS);

      const dueTrips = await this.prisma.trip.findMany({
        where: {
          status: TripStatus.PENDING_GATES,
          startedAt: null,
          assignment: { status: AssignmentStatus.LOCKED },
          job: {
            pickupAt: {
              gte: windowStart,
              lte: windowEnd,
            },
          },
        },
        select: {
          id: true,
          job: { select: { id: true, title: true, pickupAt: true } },
          assignment: {
            select: {
              driver: { select: { userId: true } },
            },
          },
        },
        take: 100,
      });

      for (const trip of dueTrips) {
        const driverUserId = trip.assignment?.driver?.userId;
        if (!driverUserId) continue;

        const alreadyReminded = await this.prisma.notification.findFirst({
          where: {
            userId: driverUserId,
            type: NotificationType.TRIP_REMINDER,
            entityType: 'Trip',
            entityId: trip.id,
          },
          select: { id: true },
        });
        if (alreadyReminded) continue;

        const jobLabel = trip.job?.title || trip.job?.id.slice(0, 8) || trip.id.slice(0, 8);
        const sent = await this.inbox.notifyUsersLocalized({
          userIds: [driverUserId],
          type: NotificationType.TRIP_REMINDER,
          titleKey: 'trip.reminder.title',
          bodyKey: 'trip.reminder.body',
          vars: { jobTitle: jobLabel },
          href: `/trips/${trip.id}`,
          entityType: 'Trip',
          entityId: trip.id,
        });
        if (sent > 0) reminded += 1;
      }

      const inductionStats = await this.runInductionSweep(now);
      reminded += inductionStats.reminded + inductionStats.overdueAlerted;

      return { reminded };
    } catch (error: unknown) {
      this.logger.warn(
        `Trip reminder sweep failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { reminded };
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Phase 3 — Idempotent site induction reminders (day before pickup) and Overdue alerts (to Sender & Carrier).
   * Strictly scoped to LOCKED assignments so carriers are never alerted or penalized on jobs they didn't win.
   */
  async runInductionSweep(
    now: Date = new Date(),
  ): Promise<{ reminded: number; overdueAlerted: number }> {
    if (!this.inbox || !this.prisma.isConnected()) {
      return { reminded: 0, overdueAlerted: 0 };
    }
    let reminded = 0;
    let overdueAlerted = 0;

    // 1. Day-before pickup reminder (Driver + Carrier) when induction is still Not started
    const reminderCutoff = new Date(now.getTime() + INDUCTION_DAY_BEFORE_MS);
    const reminderDue = await this.prisma.trip.findMany({
      where: {
        status: { notIn: [TripStatus.COMPLETED, TripStatus.CANCELLED] },
        driverInductionConfirmedAt: null,
        inductionReminderSentAt: null,
        assignment: { status: AssignmentStatus.LOCKED },
        job: {
          siteInductionUrl: { not: null },
          pickupAt: { gt: now, lte: reminderCutoff },
        },
      },
      select: {
        id: true,
        inductionDeadlineAt: true,
        job: { select: { id: true, title: true, pickupAt: true } },
        assignment: {
          select: {
            carrierCompanyId: true,
            driver: { select: { userId: true } },
          },
        },
      },
      take: 100,
    });

    for (const trip of reminderDue) {
      const jobLabel = trip.job?.title || trip.job?.id.slice(0, 8) || trip.id.slice(0, 8);
      const deadlineText = trip.inductionDeadlineAt
        ? trip.inductionDeadlineAt.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
        : 'before pickup';

      const driverUserId = trip.assignment?.driver?.userId;
      if (driverUserId) {
        await this.inbox.notifyUsers({
          userIds: [driverUserId],
          type: NotificationType.INDUCTION_REMINDER,
          title: `Site induction reminder: ${jobLabel}`,
          body: `Pickup is tomorrow. Open your trip screen to complete the site induction by ${deadlineText}.`,
          href: `/trips/${trip.id}`,
          entityType: 'Trip',
          entityId: trip.id,
        });
      }

      if (trip.assignment?.carrierCompanyId) {
        const carrierUsers = await this.inbox.userIdsForCompanies({
          companyIds: [trip.assignment.carrierCompanyId],
          roles: [PlatformRole.TRANSPORT_COMPANY],
        });
        if (carrierUsers.length > 0) {
          await this.inbox.notifyUsers({
            userIds: carrierUsers,
            type: NotificationType.INDUCTION_REMINDER,
            title: `Driver induction pending: ${jobLabel}`,
            body: `Pickup is tomorrow and site induction is not yet marked completed (deadline: ${deadlineText}).`,
            href: '/carrier/assignments',
            entityType: 'Trip',
            entityId: trip.id,
          });
        }
      }

      await this.prisma.trip.update({
        where: { id: trip.id },
        data: { inductionReminderSentAt: now },
      });
      reminded += 1;
    }

    // 2. Overdue alert (Sender + Carrier) when deadline has passed and induction is still Not started
    const overdueTrips = await this.prisma.trip.findMany({
      where: {
        status: { notIn: [TripStatus.COMPLETED, TripStatus.CANCELLED] },
        driverInductionConfirmedAt: null,
        inductionOverdueAlertedAt: null,
        inductionDeadlineAt: { lt: now },
        assignment: { status: AssignmentStatus.LOCKED },
        job: { siteInductionUrl: { not: null } },
      },
      select: {
        id: true,
        job: { select: { id: true, title: true, senderCompanyId: true } },
        assignment: { select: { carrierCompanyId: true } },
      },
      take: 100,
    });

    for (const trip of overdueTrips) {
      const jobLabel = trip.job?.title || trip.job?.id.slice(0, 8) || trip.id.slice(0, 8);
      if (trip.job?.senderCompanyId) {
        const senderUsers = await this.inbox.userIdsForCompanies({
          companyIds: [trip.job.senderCompanyId],
          roles: [PlatformRole.SENDER],
        });
        if (senderUsers.length > 0) {
          await this.inbox.notifyUsers({
            userIds: senderUsers,
            type: NotificationType.INDUCTION_OVERDUE,
            title: `Site induction overdue: ${jobLabel}`,
            body: 'The assigned driver has not completed the site induction by the deadline. You can contact the carrier or reassign the job.',
            href: `/jobs/${trip.job.id}`,
            entityType: 'Job',
            entityId: trip.job.id,
          });
        }
      }

      if (trip.assignment?.carrierCompanyId) {
        const carrierUsers = await this.inbox.userIdsForCompanies({
          companyIds: [trip.assignment.carrierCompanyId],
          roles: [PlatformRole.TRANSPORT_COMPANY],
        });
        if (carrierUsers.length > 0) {
          await this.inbox.notifyUsers({
            userIds: carrierUsers,
            type: NotificationType.INDUCTION_OVERDUE,
            title: `Site induction overdue: ${jobLabel}`,
            body: 'The site induction deadline has passed. Please ensure your driver completes it immediately or reassign.',
            href: '/carrier/assignments',
            entityType: 'Trip',
            entityId: trip.id,
          });
        }
      }

      await this.prisma.trip.update({
        where: { id: trip.id },
        data: { inductionOverdueAlertedAt: now },
      });
      overdueAlerted += 1;
    }

    return { reminded, overdueAlerted };
  }
}
