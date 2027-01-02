import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppEnv } from '../../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';
import { withPostgresAdvisoryLock } from '../../common/services/advisory-lock.util';
import { ComplianceService } from './compliance.service';
import { DriverService } from '../driver/driver.service';

@Injectable()
export class ExpiryWatchdogService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExpiryWatchdogService.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly compliance: ComplianceService,
    private readonly drivers: DriverService,
    private readonly config: ConfigService<AppEnv, true>,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  onModuleInit() {
    const ms = this.config.get('COMPLIANCE_WATCHDOG_MS', { infer: true });
    if (!ms || ms <= 0) {
      this.logger.warn('Compliance expiry watchdog disabled (COMPLIANCE_WATCHDOG_MS=0)');
      return;
    }

    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, ms);
    this.logger.log(`Compliance expiry watchdog every ${ms}ms`);
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  private async tick() {
    try {
      await withPostgresAdvisoryLock(this.prisma, 'clox:watchdog:compliance-expiry', async () => {
        const result = await this.compliance.runExpiryWatchdog();
        const driverResult = await this.drivers.suspendExpiredLicences();
        const expiryReminders = await this.drivers.notifyExpiringDriverLicences();
        if (
          result.expired > 0 ||
          driverResult.suspended > 0 ||
          expiryReminders.notified > 0
        ) {
          this.logger.warn(
            `Expiry watchdog: expired=${result.expired} vehicles=${result.suspendedVehicles} companies=${result.suspendedCompanies} drivers=${driverResult.suspended} reminders=${expiryReminders.notified}`,
          );
        }
      });
    } catch (error) {
      this.logger.error(
        `Expiry watchdog failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
