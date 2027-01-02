import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CompanyStatus, CompanyType } from '@prisma/client';
import type { AppEnv } from '../../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';
import { withPostgresAdvisoryLock } from '../../common/services/advisory-lock.util';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../../shared/types';
import { AbrService } from './abr.service';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_BATCH_SIZE = 25;

/**
 * In-process monthly ABR re-verification & `PENDING_ABN_CHECK` retry watchdog (Spec §6, §7.5).
 * Runs natively inside NestJS with zero Redis / external queue dependencies.
 * Gracefully no-ops when `ABR_GUID` is not configured.
 */
@Injectable()
export class AbrWatchdog implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AbrWatchdog.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly abr: AbrService,
    private readonly config: ConfigService<AppEnv, true>,
    @Optional() private readonly audit?: AuditService,
  ) {}

  onModuleInit() {
    const rawMs = process.env.ABR_WATCHDOG_MS;
    const ms = rawMs !== undefined ? Number(rawMs) : 0;
    if (!ms || Number.isNaN(ms) || ms <= 0) {
      return;
    }
    this.timer = setInterval(() => {
      void withPostgresAdvisoryLock(this.prisma, 'clox:watchdog:abr-verify', () =>
        this.runPass(),
      );
    }, ms);
    this.logger.log(`ABR monthly/retry watchdog scheduled every ${ms}ms`);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runPass(): Promise<{
    checked: number;
    gstLost: number;
    cancelled: number;
    pendingRetry: number;
  }> {
    const summary = { checked: 0, gstLost: 0, cancelled: 0, pendingRetry: 0 };
    if (!this.prisma.isConnected()) return summary;

    const guid = this.config.get('ABR_GUID', { infer: true });
    if (!guid) return summary;

    const cutoff = new Date(Date.now() - THIRTY_DAYS_MS);
    const carriers = await this.prisma.company.findMany({
      where: {
        type: CompanyType.CARRIER,
        abn: { not: null },
        OR: [
          { abrStatus: 'PENDING_ABN_CHECK' },
          { abrLastCheckedAt: null },
          { abrLastCheckedAt: { lt: cutoff } },
        ],
      },
      select: { id: true, abn: true, legalName: true },
      take: DEFAULT_BATCH_SIZE,
      orderBy: { abrLastCheckedAt: 'asc' },
    });

    for (const c of carriers) {
      if (!c.abn) continue;
      const res = await this.abr.verifyAndRecordCompanyAbn({
        companyId: c.id,
        abn: c.abn,
        trigger: 'MONTHLY',
      });
      summary.checked += 1;

      if (res.gstStatusChanged === 'LOST_GST') {
        summary.gstLost += 1;
        // Clause 9.2: automatically end active RCTI agreement when GST registration ends
        await this.prisma.rctiAgreementAcceptance.updateMany({
          where: { companyId: c.id, endedAt: null },
          data: { endedAt: new Date(), endedReason: 'GST_REGISTRATION_ENDED' },
        });
        await this.audit?.recordPlatform({
          action: AuditAction.CARRIER_PROFILE_UPDATED,
          entityType: 'Company',
          entityId: c.id,
          metadata: {
            event: 'ABR_GST_REGISTRATION_LOST',
            abn: c.abn,
            switchedTo: 'PAYMENT_STATEMENT',
          },
        });
      }

      if (res.abnCancelled) {
        summary.cancelled += 1;
        // Auto-suspend company on cancelled ABN (QA-CMP-05: never leave cancelled-ABN carrier bidding).
        await this.prisma.company.update({
          where: { id: c.id },
          data: {
            status: CompanyStatus.SUSPENDED,
            suspendedReason: 'ABR ABN cancelled',
            suspendedAt: new Date(),
          },
        });
        await this.audit?.recordPlatform({
          action: AuditAction.CARRIER_PROFILE_UPDATED,
          entityType: 'Company',
          entityId: c.id,
          metadata: {
            event: 'ABR_ABN_CANCELLED',
            abn: c.abn,
            actionTaken: 'COMPANY_SUSPENDED',
          },
        });
      }

      if (res.pendingAbnCheck) {
        summary.pendingRetry += 1;
      }
    }

    return summary;
  }
}
