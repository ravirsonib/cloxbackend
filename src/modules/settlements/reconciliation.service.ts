import {
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AdminRole,
  PaymentEventStatus,
  PaymentEventType,
  SettlementLineStatus,
  SettlementRecipientType,
  TripStatus,
} from '@prisma/client';
import { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../../shared/types';
import { StripeService } from '../payments/stripe.service';

export interface DiscrepancyItem {
  id: string;
  kind:
    | 'LEDGER_MISMATCH'
    | 'UNTRANSFERRED_CLEARING'
    | 'ORPHAN_CHARGE'
    | 'SURCHARGE_SPIKE'
    | 'UNMAPPED_DESTINATION'
    | 'STRIPE_UNRECORDED_CHARGE'
    | 'STRIPE_UNRECORDED_TRANSFER'
    | 'STRIPE_UNRECORDED_REFUND'
    | 'STRIPE_UNRECORDED_DISPUTE'
    | 'STRIPE_AMOUNT_MISMATCH';
  severity: 'CRITICAL' | 'WARN' | 'INFO';
  message: string;
  expectedCents?: number;
  actualCents?: number;
  entityId: string;
  entityRefCode?: string | null;
  entityType: 'Job' | 'PaymentEvent' | 'SettlementLine' | 'Company' | 'Stripe';
  createdAt: string;
}

export interface ReconciliationReport {
  status: 'HEALTHY' | 'MISMATCH_DETECTED' | 'WARNING';
  generatedAt: string;
  period: { from: string; to: string };
  metrics: {
    totalGmvCents: number;
    totalCollectedCents: number;
    totalDisbursedCents: number;
    totalPendingClearingCents: number;
    totalHqHoldingCents: number;
    matchedTransactionsCount: number;
    discrepancyCount: number;
  };
  stripeSync?: {
    mode: 'live' | 'mock' | 'unavailable';
    clearingDays: number;
    stripePaymentIntentsChecked: number;
    stripeTransfersChecked: number;
    stripeRefundsChecked: number;
    stripeOpenDisputes: number;
  };
  discrepancies: DiscrepancyItem[];
}

@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly stripe: StripeService,
  ) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  /**
   * Generates a daily / periodic reconciliation report comparing
   * Stripe payment events, settlement lines, and job ledgers (Super Admin only).
   */
  async getReconciliationReport(
    actor: AuthenticatedPrincipal,
    query?: { from?: string; to?: string },
  ): Promise<ReconciliationReport> {
    this.ensureDatabase();
    if (actor.role !== AdminRole.SUPER_ADMIN) {
      throw new ForbiddenException('Super Admin required for financial reconciliation');
    }

    const to = query?.to ? new Date(query.to) : new Date();
    const from = query?.from
      ? new Date(query.from)
      : new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);

    const [paymentEvents, settlementLines, completedTrips] = await Promise.all([
      this.prisma.paymentEvent.findMany({
        where: { createdAt: { gte: from, lte: to } },
        include: {
          job: {
            select: { id: true, refCode: true, title: true, estimateIncGstCents: true },
          },
        },
      }),
      this.prisma.settlementLine.findMany({
        where: { createdAt: { gte: from, lte: to } },
        include: {
          job: {
            select: {
              id: true,
              refCode: true,
              title: true,
              estimateIncGstCents: true,
              assignment: {
                select: {
                  proposal: {
                    select: { amountIncGstCents: true },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.trip.findMany({
        where: {
          status: TripStatus.COMPLETED,
          completedAt: { gte: from, lte: to },
        },
        include: {
          job: {
            select: {
              id: true,
              refCode: true,
              title: true,
              estimateIncGstCents: true,
              assignment: {
                select: {
                  carrierCompanyId: true,
                  carrierCompany: {
                    select: { id: true, legalName: true, stripeConnectAccountId: true },
                  },
                },
              },
            },
          },
        },
      }),
    ]);

    const discrepancies: DiscrepancyItem[] = [];

    let totalCollectedCents = 0;
    let totalDisbursedCents = 0;
    let totalGmvCents = 0;
    let totalPendingClearingCents = 0;
    let totalHqHoldingCents = 0;

    // 1. Audit Payment Events & track net collected amount per job
    // Settlement lines are accrued from SUCCEEDED CHARGE (base fare + exclusive sender fee)
    // plus SUCCEEDED SURCHARGE (100% carrier), less SUCCEEDED REFUND (which voids lines).
    const collectedByJob = new Map<string, number>();
    for (const ev of paymentEvents) {
      if (ev.status === PaymentEventStatus.SUCCEEDED) {
        if (ev.type === PaymentEventType.CHARGE || ev.type === PaymentEventType.SURCHARGE) {
          totalCollectedCents += ev.amountIncGstCents;
          totalGmvCents += ev.amountIncGstCents;

          if (ev.jobId) {
            collectedByJob.set(
              ev.jobId,
              (collectedByJob.get(ev.jobId) ?? 0) + ev.amountIncGstCents,
            );
          }

          const stripeRef = ev.stripePaymentIntentId ?? ev.stripeTransferId ?? ev.stripeRefundId;
          if (!stripeRef) {
            discrepancies.push({
              id: `disc-orphan-charge-${ev.id}`,
              kind: 'ORPHAN_CHARGE',
              severity: 'CRITICAL',
              message: `Payment event ${ev.id} is marked SUCCEEDED but has no Stripe reference ID`,
              actualCents: ev.amountIncGstCents,
              entityId: ev.id,
              entityType: 'PaymentEvent',
              createdAt: ev.createdAt.toISOString(),
            });
          }
        } else if (ev.type === PaymentEventType.REFUND) {
          if (ev.jobId) {
            collectedByJob.set(
              ev.jobId,
              (collectedByJob.get(ev.jobId) ?? 0) - ev.amountIncGstCents,
            );
          }
        } else if (ev.type === PaymentEventType.TRANSFER) {
          totalDisbursedCents += ev.amountIncGstCents;
        }
      }
    }

    // 2. Audit Settlement Lines vs Job Fare
    const linesByJob = new Map<string, typeof settlementLines>();
    for (const line of settlementLines) {
      if (line.status !== SettlementLineStatus.VOID) {
        if (line.recipientType === SettlementRecipientType.HQ_HOLDING) {
          totalHqHoldingCents += line.amountCents;
        }
        if (line.status === SettlementLineStatus.ACCRUED) {
          totalPendingClearingCents += line.amountCents;
        }
      }

      if (line.jobId) {
        const existing = linesByJob.get(line.jobId) ?? [];
        existing.push(line);
        linesByJob.set(line.jobId, existing);
      }
    }

    // Check each job's ledger balance: sum(lines) should match net collected payments
    // (CHARGE incl. sender platform fee + SURCHARGE - REFUND), falling back to job fare
    // when no payment events exist in the reporting window.
    for (const [jobId, lines] of linesByJob.entries()) {
      const activeLines = lines.filter((l) => l.status !== SettlementLineStatus.VOID);
      if (activeLines.length === 0) continue;

      const job = activeLines[0]?.job;
      const hasCollectedEvents = collectedByJob.has(jobId);
      const expectedGross = hasCollectedEvents
        ? Math.max(0, collectedByJob.get(jobId)!)
        : (job?.assignment?.proposal?.amountIncGstCents ?? job?.estimateIncGstCents ?? null);

      if (expectedGross != null && (expectedGross > 0 || hasCollectedEvents)) {
        const sumLines = activeLines.reduce((acc, l) => acc + l.amountCents, 0);
        // Variance tolerance: integer rounding can produce ±1 cent
        if (Math.abs(sumLines - expectedGross) > 2) {
          const jobRef = job?.refCode ?? jobId;
          const expectedLabel = hasCollectedEvents ? 'collected total' : 'gross fare';
          discrepancies.push({
            id: `disc-ledger-${jobId}`,
            kind: 'LEDGER_MISMATCH',
            severity: 'CRITICAL',
            message: `Job ${jobRef} ledger variance: lines total A$${(sumLines / 100).toFixed(2)} does not match ${expectedLabel} A$${(expectedGross / 100).toFixed(2)}`,
            expectedCents: expectedGross,
            actualCents: sumLines,
            entityId: jobId,
            entityRefCode: job?.refCode ?? null,
            entityType: 'Job',
            createdAt: activeLines[0]?.createdAt.toISOString() ?? new Date().toISOString(),
          });
        }
      }
    }

    // 3. Audit Carrier Clearing & Payout Execution (dynamic PlatformSettings.carrierClearingDays — QA-FIN-12)
    const settings = await this.prisma.platformSettings?.findFirst?.({
      select: { carrierClearingDays: true },
    });
    const clearingDays =
      typeof settings?.carrierClearingDays === 'number' && settings.carrierClearingDays >= 0
        ? settings.carrierClearingDays
        : 7;
    const clearingMs = clearingDays * 24 * 60 * 60 * 1000;
    const now = Date.now();
    for (const trip of completedTrips) {
      if (!trip.completedAt) continue;
      const isPastClearing = now >= trip.completedAt.getTime() + clearingMs;

      if (isPastClearing) {
        const carrierLine = settlementLines.find(
          (l) =>
            l.jobId === trip.jobId &&
            l.recipientType === SettlementRecipientType.CARRIER &&
            l.status !== SettlementLineStatus.VOID,
        );

        if (carrierLine && carrierLine.status !== SettlementLineStatus.PAID) {
          const tripRef = trip.refCode ?? trip.id;
          const jobRef = trip.job.refCode ?? trip.jobId;
          const jobLabel = trip.job.title ? `${jobRef} — "${trip.job.title}"` : jobRef;
          discrepancies.push({
            id: `disc-clearing-${trip.id}`,
            kind: 'UNTRANSFERRED_CLEARING',
            severity: 'WARN',
            message: `Carrier payout for trip ${tripRef} (Job: ${jobLabel}) is past ${clearingDays}-day clearing but remains ${carrierLine.status}`,
            expectedCents: carrierLine.amountCents,
            actualCents: 0,
            entityId: trip.jobId,
            entityRefCode: trip.job.refCode ?? null,
            entityType: 'Job',
            createdAt: trip.completedAt.toISOString(),
          });
        }
      }
    }

    // 4. Cross-check live Stripe API against Postgres PaymentEvents (QA-FIN-12)
    let stripeSync: ReconciliationReport['stripeSync'] = {
      mode: 'mock',
      clearingDays,
      stripePaymentIntentsChecked: 0,
      stripeTransfersChecked: 0,
      stripeRefundsChecked: 0,
      stripeOpenDisputes: 0,
    };
    if (typeof this.stripe?.listReconciliationWindow === 'function') {
      try {
        const live = await this.stripe.listReconciliationWindow({ from, to });
        stripeSync = {
          mode: live.mode,
          clearingDays,
          stripePaymentIntentsChecked: live.paymentIntents.length,
          stripeTransfersChecked: live.transfers.length,
          stripeRefundsChecked: live.refunds.length,
          stripeOpenDisputes: live.disputes.filter(
            (d) => d.status !== 'won' && d.status !== 'lost' && d.status !== 'warning_closed',
          ).length,
        };
        if (live.mode === 'live') {
          const dbChargeByPi = new Map(
            paymentEvents
              .filter(
                (e) =>
                  (e.type === PaymentEventType.CHARGE || e.type === PaymentEventType.SURCHARGE) &&
                  e.status === PaymentEventStatus.SUCCEEDED &&
                  e.stripePaymentIntentId,
              )
              .map((e) => [e.stripePaymentIntentId!, e]),
          );
          const dbTransferById = new Map(
            paymentEvents
              .filter(
                (e) =>
                  e.type === PaymentEventType.TRANSFER &&
                  e.status === PaymentEventStatus.SUCCEEDED &&
                  e.stripeTransferId,
              )
              .map((e) => [e.stripeTransferId!, e]),
          );
          const dbRefundById = new Map(
            paymentEvents
              .filter(
                (e) =>
                  e.type === PaymentEventType.REFUND &&
                  e.status === PaymentEventStatus.SUCCEEDED &&
                  e.stripeRefundId,
              )
              .map((e) => [e.stripeRefundId!, e]),
          );

          for (const pi of live.paymentIntents) {
            if (pi.status !== 'succeeded') continue;
            const dbEv = dbChargeByPi.get(pi.id);
            if (!dbEv) {
              discrepancies.push({
                id: `disc-stripe-pi-${pi.id}`,
                kind: 'STRIPE_UNRECORDED_CHARGE',
                severity: 'CRITICAL',
                message: `Stripe succeeded PaymentIntent ${pi.id} (A$${(pi.amount / 100).toFixed(2)}) has no matching Postgres PaymentEvent`,
                expectedCents: pi.amount,
                actualCents: 0,
                entityId: pi.id,
                entityType: 'Stripe',
                createdAt: new Date(pi.created * 1000).toISOString(),
              });
            } else if (Math.abs(dbEv.amountIncGstCents - pi.amount) > 1) {
              discrepancies.push({
                id: `disc-stripe-pi-amt-${pi.id}`,
                kind: 'STRIPE_AMOUNT_MISMATCH',
                severity: 'CRITICAL',
                message: `Stripe PaymentIntent ${pi.id} amount A$${(pi.amount / 100).toFixed(2)} differs from Postgres A$${(dbEv.amountIncGstCents / 100).toFixed(2)}`,
                expectedCents: pi.amount,
                actualCents: dbEv.amountIncGstCents,
                entityId: pi.id,
                entityType: 'Stripe',
                createdAt: new Date(pi.created * 1000).toISOString(),
              });
            }
          }

          for (const tr of live.transfers) {
            const dbTr = dbTransferById.get(tr.id);
            if (!dbTr) {
              discrepancies.push({
                id: `disc-stripe-tr-${tr.id}`,
                kind: 'STRIPE_UNRECORDED_TRANSFER',
                severity: 'CRITICAL',
                message: `Stripe Transfer ${tr.id} (A$${(tr.amount / 100).toFixed(2)}) has no matching Postgres TRANSFER PaymentEvent`,
                expectedCents: tr.amount,
                actualCents: 0,
                entityId: tr.id,
                entityType: 'Stripe',
                createdAt: new Date(tr.created * 1000).toISOString(),
              });
            } else if (Math.abs(dbTr.amountIncGstCents - tr.amount) > 1) {
              discrepancies.push({
                id: `disc-stripe-tr-amt-${tr.id}`,
                kind: 'STRIPE_AMOUNT_MISMATCH',
                severity: 'CRITICAL',
                message: `Stripe Transfer ${tr.id} amount A$${(tr.amount / 100).toFixed(2)} differs from Postgres A$${(dbTr.amountIncGstCents / 100).toFixed(2)}`,
                expectedCents: tr.amount,
                actualCents: dbTr.amountIncGstCents,
                entityId: tr.id,
                entityType: 'Stripe',
                createdAt: new Date(tr.created * 1000).toISOString(),
              });
            }
          }

          for (const rf of live.refunds) {
            if (rf.status && rf.status !== 'succeeded') continue;
            if (!dbRefundById.has(rf.id)) {
              discrepancies.push({
                id: `disc-stripe-rf-${rf.id}`,
                kind: 'STRIPE_UNRECORDED_REFUND',
                severity: 'CRITICAL',
                message: `Stripe Refund ${rf.id} (A$${(rf.amount / 100).toFixed(2)}) has no matching Postgres REFUND PaymentEvent`,
                expectedCents: rf.amount,
                actualCents: 0,
                entityId: rf.id,
                entityType: 'Stripe',
                createdAt: new Date(rf.created * 1000).toISOString(),
              });
            }
          }

          for (const dp of live.disputes) {
            if (dp.status === 'won' || dp.status === 'warning_closed') continue;
            discrepancies.push({
              id: `disc-stripe-dp-${dp.id}`,
              kind: 'STRIPE_UNRECORDED_DISPUTE',
              severity: 'CRITICAL',
              message: `Active Stripe bank chargeback/dispute ${dp.id} (status=${dp.status}, A$${(dp.amount / 100).toFixed(2)}) requires finance review`,
              expectedCents: dp.amount,
              actualCents: 0,
              entityId: dp.id,
              entityType: 'Stripe',
              createdAt: new Date(dp.created * 1000).toISOString(),
            });
          }
        }
      } catch (err) {
        this.logger.warn(
          `Stripe live reconciliation check failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        stripeSync = { ...stripeSync, mode: 'unavailable' };
      }
    }

    // 5. Surcharge Spike Detection (>20% of GMV)
    const surchargeCents = paymentEvents
      .filter((e) => e.type === PaymentEventType.SURCHARGE && e.status === PaymentEventStatus.SUCCEEDED)
      .reduce((acc, e) => acc + e.amountIncGstCents, 0);

    if (totalGmvCents > 0 && surchargeCents / totalGmvCents > 0.2) {
      discrepancies.push({
        id: `disc-surcharge-spike-${from.toISOString().slice(0, 10)}`,
        kind: 'SURCHARGE_SPIKE',
        severity: 'INFO',
        message: `High surcharge volume detected: surcharges represent ${((surchargeCents / totalGmvCents) * 100).toFixed(1)}% of GMV in this period`,
        expectedCents: Math.round(totalGmvCents * 0.1),
        actualCents: surchargeCents,
        entityId: 'global',
        entityType: 'PaymentEvent',
        createdAt: new Date().toISOString(),
      });
    }

    const hasCritical = discrepancies.some((d) => d.severity === 'CRITICAL');
    const hasWarn = discrepancies.some((d) => d.severity === 'WARN');
    const status: ReconciliationReport['status'] = hasCritical
      ? 'MISMATCH_DETECTED'
      : hasWarn
        ? 'WARNING'
        : 'HEALTHY';

    await this.audit.recordPlatform({
      action: AuditAction.RECONCILIATION_RUN,
      actorUserId: actor.id,
      entityType: 'Reconciliation',
      entityId: `${from.toISOString().slice(0, 10)}_${to.toISOString().slice(0, 10)}`,
      metadata: {
        status,
        discrepancyCount: discrepancies.length,
        totalGmvCents,
        totalCollectedCents,
        totalDisbursedCents,
      },
    });

    return {
      status,
      generatedAt: new Date().toISOString(),
      period: { from: from.toISOString(), to: to.toISOString() },
      metrics: {
        totalGmvCents,
        totalCollectedCents,
        totalDisbursedCents,
        totalPendingClearingCents,
        totalHqHoldingCents,
        matchedTransactionsCount: paymentEvents.length + settlementLines.length,
        discrepancyCount: discrepancies.length,
      },
      stripeSync,
      discrepancies,
    };
  }
}
