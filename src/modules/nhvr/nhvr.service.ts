import { createHash } from 'crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DailySheetStatus, EwdActivityType, FatigueScheme, TripStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { localDateIso, PLATFORM_TIMEZONE, utcDateFromLocalDateIso } from '../../shared/timezone';
import { ActivityInterval, NhvrCalculatorService } from './nhvr-calculator.service';
import { NhvrRoadsideService } from './nhvr-roadside.service';
import {
  EwdBreachItem,
  FatigueStatusResult,
  ManualRecordInput,
  ReportMalfunctionInput,
  ResolveMalfunctionInput,
  SCHEDULE_A_STATUTORY_DECLARATION,
  SignDailySheetInput,
  SwitchActivityInput,
  UpdateSchemeInput,
} from './nhvr.types';

const ACTIVE_TRIP_STATUSES: TripStatus[] = [
  TripStatus.EN_ROUTE_PICKUP,
  TripStatus.IN_TRANSIT,
];

@Injectable()
export class NhvrService {
  private readonly logger = new Logger(NhvrService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly calculator: NhvrCalculatorService,
    private readonly roadside: NhvrRoadsideService,
  ) {}

  async getDriverByUserId(userId: string) {
    const driver = await this.prisma.driver.findUnique({
      where: { userId },
      include: { user: true },
    });
    if (!driver) throw new NotFoundException('Driver profile not found');
    return driver;
  }

  private driverTimezone(driver: { baseTimezone?: string | null }): string {
    return driver.baseTimezone?.trim() || PLATFORM_TIMEZONE;
  }

  async getCurrentRecord(driverId: string) {
    return this.prisma.ewdWorkRestRecord.findFirst({
      where: { driverId, endTime: null },
      orderBy: { startTime: 'desc' },
    });
  }

  async getIntervalsLast24h(driverId: string): Promise<ActivityInterval[]> {
    return this.getIntervalsLastHours(driverId, 24);
  }

  async getIntervalsLastHours(driverId: string, hours: number): Promise<ActivityInterval[]> {
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);
    const records = await this.prisma.ewdWorkRestRecord.findMany({
      where: {
        driverId,
        OR: [{ endTime: null }, { endTime: { gte: since } }],
      },
      orderBy: { startTime: 'asc' },
    });
    const now = new Date();
    return records.map((r) => {
      const effectiveStart = r.startTime < since ? since : r.startTime;
      const end = r.endTime ?? now;
      const duration = this.calculator.calculateIntervalDuration(effectiveStart, end);
      return {
        activity: r.activity,
        startTime: effectiveStart,
        endTime: end,
        durationMinutes: duration,
      };
    });
  }

  private async findActiveTrip(driverId: string) {
    if (!this.prisma.trip) return null;
    return this.prisma.trip.findFirst({
      where: {
        assignment: { driverId },
        status: { in: ACTIVE_TRIP_STATUSES },
        completedAt: null,
      },
      include: { assignment: { include: { vehicle: true } } },
      orderBy: { updatedAt: 'desc' },
    });
  }

  private async ensureActiveTripRecord(driverId: string) {
    const trip = await this.findActiveTrip(driverId);
    if (!trip) return null;
    return this.prisma.ewdWorkRestRecord.create({
      data: {
        driverId,
        activity: EwdActivityType.WORK,
        workType: 'DRIVING',
        startTime: new Date(),
        odometerStart: trip.odometerStartKm ? Math.round(Number(trip.odometerStartKm)) : undefined,
        vehicleRego: trip.assignment?.vehicle?.registration || undefined,
      },
    });
  }

  async getStatus(userId: string): Promise<FatigueStatusResult> {
    const driver = await this.getDriverByUserId(userId);
    let current = await this.getCurrentRecord(driver.id);
    if (!current) current = await this.ensureActiveTripRecord(driver.id);
    const intervals24h = await this.getIntervalsLast24h(driver.id);
    const intervals14d = await this.getIntervalsLastHours(driver.id, 14 * 24);
    const now = new Date();
    const currentDuration = current
      ? this.calculator.calculateIntervalDuration(current.startTime, now)
      : 0;
    const currentActivity = current ? current.activity : EwdActivityType.REST;
    const currentStartTime = current ? current.startTime : null;
    const result = this.calculator.calculateStatus(
      currentActivity,
      currentDuration,
      intervals24h,
      currentStartTime,
      {
        intervals14d,
        fatigueScheme: driver.fatigueScheme ?? 'STANDARD_SOLO',
        baseTimezone: this.driverTimezone(driver),
      },
    );
    const activeMalfunction = this.prisma.ewdMalfunction
      ? await this.prisma.ewdMalfunction.findFirst({
          where: { driverId: driver.id, status: 'ACTIVE' },
          orderBy: { startedAt: 'desc' },
        })
      : null;
    return {
      ...result,
      activeMalfunction: activeMalfunction
        ? {
            id: activeMalfunction.id,
            reason: activeMalfunction.reason,
            startedAt: activeMalfunction.startedAt.toISOString(),
            wwdRef: activeMalfunction.wwdRef,
          }
        : null,
    };
  }

  async closeActiveRecord(driverId: string, now: Date, input: SwitchActivityInput) {
    const current = await this.getCurrentRecord(driverId);
    if (!current) return;
    const raw = this.calculator.calculateIntervalDuration(current.startTime, now);
    const duration = this.calculator.roundMinutes(raw, current.activity);
    await this.prisma.ewdWorkRestRecord.update({
      where: { id: current.id },
      data: {
        endTime: now,
        durationMinutes: duration,
        odometerEnd: input.odometer,
        locationEnd: input.location,
        latEnd: input.latitude,
        lngEnd: input.longitude,
      },
    });
  }

  async persistBreaches(driverId: string, breaches: EwdBreachItem[]) {
    for (const b of breaches) {
      const existing = await this.prisma.ewdBreachRecord.findFirst({
        where: {
          driverId,
          ruleName: b.ruleName,
          resolved: false,
        },
        orderBy: { detectedAt: 'desc' },
      });
      if (existing) {
        await this.prisma.ewdBreachRecord.update({
          where: { id: existing.id },
          data: {
            severity: b.severity,
            description: b.description,
            actualMinutes: b.actualMinutes,
            allowableMinutes: b.allowableMinutes,
            detectedAt: new Date(),
          },
        });
        continue;
      }
      await this.prisma.ewdBreachRecord.create({
        data: {
          driverId,
          ruleName: b.ruleName,
          severity: b.severity,
          description: b.description,
          actualMinutes: b.actualMinutes,
          allowableMinutes: b.allowableMinutes,
        },
      });
    }
  }

  private computeRecordHash(
    prevHash: string | null,
    payload: {
      driverId: string;
      activity: EwdActivityType;
      startTime: string;
      tripId?: string | null;
      vehicleRego?: string | null;
    },
  ): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          prevHash: prevHash ?? 'GENESIS',
          driverId: payload.driverId,
          activity: payload.activity,
          startTime: payload.startTime,
          tripId: payload.tripId ?? null,
          vehicleRego: payload.vehicleRego ?? null,
        }),
      )
      .digest('hex');
  }

  private async insertNewRecord(driverId: string, now: Date, input: SwitchActivityInput) {
    const activeTrip = input.tripId ? null : await this.findActiveTrip(driverId);
    const latest = this.prisma.ewdWorkRestRecord.findFirst
      ? await this.prisma.ewdWorkRestRecord.findFirst({
          where: { driverId },
          orderBy: { startTime: 'desc' },
          select: { recordHash: true },
        })
      : null;
    const prevHash = latest?.recordHash ?? null;
    const tripId = input.tripId ?? activeTrip?.id;
    const vehicleRego = input.vehicleRego ?? activeTrip?.assignment?.vehicle?.registration ?? undefined;
    const recordHash = this.computeRecordHash(prevHash, {
      driverId,
      activity: input.activity,
      startTime: now.toISOString(),
      tripId,
      vehicleRego,
    });
    return this.prisma.ewdWorkRestRecord.create({
      data: {
        driverId,
        tripId,
        activity: input.activity,
        workType: input.workType || 'DRIVING',
        restType: input.restType || (input.activity === EwdActivityType.REST ? 'STATIONARY' : undefined),
        startTime: now,
        odometerStart: input.odometer,
        locationStart: input.location,
        latStart: input.latitude,
        lngStart: input.longitude,
        vehicleRego,
        prevHash,
        recordHash,
      },
    });
  }

  private async recomputeSheetTotals(
    driverId: string,
    timeZone: string,
    at: Date = new Date(),
  ) {
    const dateIso = localDateIso(at, timeZone);
    const date = utcDateFromLocalDateIso(dateIso);
    const since = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const records = await this.prisma.ewdWorkRestRecord.findMany({
      where: { driverId, startTime: { gte: since } },
      orderBy: { startTime: 'asc' },
    });
    const now = new Date();
    let totalWorkMinutes = 0;
    let totalRestMinutes = 0;
    for (const r of records) {
      if (localDateIso(r.startTime, timeZone) !== dateIso) continue;
      const end = r.endTime ?? now;
      const raw = r.durationMinutes ?? this.calculator.calculateIntervalDuration(r.startTime, end);
      const mins = this.calculator.roundMinutes(raw, r.activity);
      if (r.activity === EwdActivityType.WORK) totalWorkMinutes += mins;
      else totalRestMinutes += mins;
    }
    await this.prisma.ewdDailySheet.upsert({
      where: { driverId_date: { driverId, date } },
      create: {
        driverId,
        date,
        timezone: timeZone,
        totalWorkMinutes,
        totalRestMinutes,
      },
      update: { totalWorkMinutes, totalRestMinutes, timezone: timeZone },
    });
  }

  async switchActivity(userId: string, input: SwitchActivityInput) {
    const driver = await this.getDriverByUserId(userId);
    const now = new Date();
    await this.closeActiveRecord(driver.id, now, input);
    const record = await this.insertNewRecord(driver.id, now, input);
    const [intervals24h, intervals14d] = await Promise.all([
      this.getIntervalsLast24h(driver.id),
      this.getIntervalsLastHours(driver.id, 14 * 24),
    ]);
    const breaches = this.calculator.evaluateBreaches(
      intervals24h,
      intervals14d,
      driver.fatigueScheme,
    );
    if (breaches.length > 0) await this.persistBreaches(driver.id, breaches);
    await this.recomputeSheetTotals(driver.id, this.driverTimezone(driver), now);
    return { record, breaches };
  }

  /**
   * Trip break choke-point: onBreak → REST, resume → WORK/DRIVING.
   * No-ops when the open interval already matches the desired activity.
   */
  async syncFromTripBreak(
    userId: string,
    onBreak: boolean,
    opts?: { vehicleRego?: string; odometer?: number },
  ) {
    const driver = await this.getDriverByUserId(userId);
    const desired = onBreak ? EwdActivityType.REST : EwdActivityType.WORK;
    const current = await this.getCurrentRecord(driver.id);
    if (current?.activity === desired) {
      return { record: current, breaches: [] as EwdBreachItem[], skipped: true };
    }
    try {
      return {
        ...(await this.switchActivity(userId, {
          activity: desired,
          workType: desired === EwdActivityType.WORK ? 'DRIVING' : undefined,
          vehicleRego: opts?.vehicleRego,
          odometer: opts?.odometer,
        })),
        skipped: false,
      };
    } catch (err) {
      this.logger.warn(
        `EWD syncFromTripBreak failed for user ${userId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }
  }

  async createManualRecord(userId: string, input: ManualRecordInput) {
    const driver = await this.getDriverByUserId(userId);
    const start = new Date(input.startTime);
    const end = new Date(input.endTime);
    if (end <= start) throw new BadRequestException('End time must be after start time');
    if (end.getTime() > Date.now() + 60_000) {
      throw new BadRequestException('Manual work/rest records cannot be future-dated');
    }
    const tz = this.driverTimezone(driver);
    const sheetDate = utcDateFromLocalDateIso(localDateIso(start, tz));
    const existingSheet = await this.prisma.ewdDailySheet.findUnique({
      where: { driverId_date: { driverId: driver.id, date: sheetDate } },
      select: { status: true },
    });
    if (existingSheet?.status === DailySheetStatus.SUBMITTED) {
      throw new ForbiddenException('Cannot add or edit records on an already-signed daily sheet');
    }
    const overlapping = await this.prisma.ewdWorkRestRecord.findFirst({
      where: {
        driverId: driver.id,
        startTime: { lt: end },
        OR: [{ endTime: null }, { endTime: { gt: start } }],
      },
      select: { id: true },
    });
    if (overlapping) {
      throw new BadRequestException(
        'Manual record overlaps an existing work/rest interval',
      );
    }
    const raw = this.calculator.calculateIntervalDuration(start, end);
    const duration = this.calculator.roundMinutes(raw, input.activity);
    const record = await this.insertManualRecord(driver.id, start, end, duration, input);
    await this.recomputeSheetTotals(driver.id, tz, start);
    return record;
  }

  private async insertManualRecord(
    driverId: string,
    start: Date,
    end: Date,
    duration: number,
    inDto: ManualRecordInput,
  ) {
    const latest = await this.prisma.ewdWorkRestRecord.findFirst({
      where: { driverId, recordHash: { not: null } },
      orderBy: { startTime: 'desc' },
      select: { recordHash: true },
    });
    const prevHash = latest?.recordHash ?? null;
    const recordHash = this.computeRecordHash(prevHash, {
      driverId,
      activity: inDto.activity,
      startTime: start.toISOString(),
      tripId: null,
      vehicleRego: inDto.vehicleRego ?? null,
    });
    return this.prisma.ewdWorkRestRecord.create({
      data: {
        driverId,
        activity: inDto.activity,
        workType: inDto.workType || 'DRIVING',
        startTime: start,
        endTime: end,
        durationMinutes: duration,
        locationStart: inDto.locationStart,
        locationEnd: inDto.locationEnd,
        vehicleRego: inDto.vehicleRego,
        isEdited: true,
        editReason: inDto.editReason,
        prevHash,
        recordHash,
      },
    });
  }

  async getRecords(userId: string, days = 7, tripId?: string) {
    const driver = await this.getDriverByUserId(userId);
    const clampedDays = Math.min(Math.max(days, 1), 28);
    const since = new Date(Date.now() - clampedDays * 24 * 60 * 60 * 1000);
    return this.prisma.ewdWorkRestRecord.findMany({
      where: {
        driverId: driver.id,
        startTime: { gte: since },
        ...(tripId ? { tripId } : {}),
      },
      orderBy: { startTime: 'desc' },
    });
  }

  async getDailySheets(userId: string, days = 28) {
    const driver = await this.getDriverByUserId(userId);
    const clampedDays = Math.min(Math.max(days, 1), 28);
    const since = new Date(Date.now() - clampedDays * 24 * 60 * 60 * 1000);
    return this.prisma.ewdDailySheet.findMany({
      where: { driverId: driver.id, date: { gte: since } },
      orderBy: { date: 'desc' },
    });
  }

  async getTodaySheet(userId: string) {
    const driver = await this.getDriverByUserId(userId);
    const tz = this.driverTimezone(driver);
    const dateIso = localDateIso(new Date(), tz);
    const date = utcDateFromLocalDateIso(dateIso);
    await this.recomputeSheetTotals(driver.id, tz);
    const existing = await this.prisma.ewdDailySheet.findUnique({
      where: { driverId_date: { driverId: driver.id, date } },
    });
    if (existing) return existing;
    return this.prisma.ewdDailySheet.create({
      data: { driverId: driver.id, date, timezone: tz },
    });
  }

  async signDailySheet(userId: string, input: SignDailySheetInput) {
    const driver = await this.getDriverByUserId(userId);
    const tz = this.driverTimezone(driver);
    const targetDate = utcDateFromLocalDateIso(input.date);
    const existing = await this.prisma.ewdDailySheet.findUnique({
      where: { driverId_date: { driverId: driver.id, date: targetDate } },
      select: { status: true },
    });
    if (existing?.status === DailySheetStatus.SUBMITTED) {
      throw new BadRequestException('This daily sheet has already been signed and is immutable');
    }
    await this.recomputeSheetTotals(
      driver.id,
      tz,
      // Use noon UTC on that calendar date so local-date recompute targets the signed day.
      new Date(`${input.date}T12:00:00.000Z`),
    );
    return this.upsertDailySheetSignature(
      driver.id,
      targetDate,
      input.signature,
      SCHEDULE_A_STATUTORY_DECLARATION,
      tz,
    );
  }

  private upsertDailySheetSignature(
    driverId: string,
    date: Date,
    sig: string,
    decl: string,
    timezone: string,
  ) {
    return this.prisma.ewdDailySheet.upsert({
      where: { driverId_date: { driverId, date } },
      create: {
        driverId,
        date,
        timezone,
        status: DailySheetStatus.SUBMITTED,
        driverSignature: sig,
        signedAt: new Date(),
        declarationText: decl,
      },
      update: {
        status: DailySheetStatus.SUBMITTED,
        driverSignature: sig,
        signedAt: new Date(),
        declarationText: decl,
      },
    });
  }

  async generateRoadsidePin(userId: string) {
    const driver = await this.getDriverByUserId(userId);
    return this.roadside.createRoadsideSession(driver.id);
  }

  async verifyRecordChain(userId: string) {
    const driver = await this.getDriverByUserId(userId);
    const records = await this.prisma.ewdWorkRestRecord.findMany({
      where: { driverId: driver.id, recordHash: { not: null } },
      orderBy: { startTime: 'asc' },
    });
    let expectedPrev: string | null = null;
    for (const r of records) {
      if (expectedPrev && r.prevHash && r.prevHash !== expectedPrev) {
        return { valid: false, checkedCount: records.length, brokenRecordId: r.id };
      }
      const recomputed = this.computeRecordHash(r.prevHash ?? null, {
        driverId: r.driverId,
        activity: r.activity,
        startTime: r.startTime.toISOString(),
        tripId: r.tripId,
        vehicleRego: r.vehicleRego,
      });
      if (r.recordHash !== recomputed) {
        return { valid: false, checkedCount: records.length, brokenRecordId: r.id };
      }
      expectedPrev = r.recordHash;
    }
    return { valid: true, checkedCount: records.length };
  }

  async reportMalfunction(userId: string, input: ReportMalfunctionInput) {
    const driver = await this.getDriverByUserId(userId);
    return this.prisma.ewdMalfunction.create({
      data: {
        driverId: driver.id,
        reason: input.reason,
        wwdRef: input.wwdRef,
        status: 'ACTIVE',
      },
    });
  }

  async resolveMalfunction(userId: string, malfunctionId: string, input: ResolveMalfunctionInput) {
    const driver = await this.getDriverByUserId(userId);
    const existing = await this.prisma.ewdMalfunction.findFirst({
      where: { id: malfunctionId, driverId: driver.id },
    });
    if (!existing) throw new NotFoundException('Malfunction record not found');
    return this.prisma.ewdMalfunction.update({
      where: { id: malfunctionId },
      data: {
        status: 'RESOLVED',
        endedAt: new Date(),
        ...(input.wwdRef ? { wwdRef: input.wwdRef } : {}),
      },
    });
  }

  async getMalfunctions(userId: string) {
    const driver = await this.getDriverByUserId(userId);
    return this.prisma.ewdMalfunction.findMany({
      where: { driverId: driver.id },
      orderBy: { startedAt: 'desc' },
      take: 50,
    });
  }

  async updateScheme(userId: string, input: UpdateSchemeInput) {
    // Prevent driver self-escalation to BFM / AFM without Ops-verified NHVAS accreditation (QA-CMP-02).
    if (
      input.fatigueScheme === 'BFM_SOLO' ||
      input.fatigueScheme === 'AFM'
    ) {
      throw new ForbiddenException(
        'BFM and AFM fatigue schemes require Ops-verified NHVAS accreditation and cannot be self-selected',
      );
    }
    const driver = await this.getDriverByUserId(userId);
    const dbScheme: FatigueScheme = FatigueScheme.STANDARD;
    await this.prisma.driver.update({
      where: { id: driver.id },
      data: { fatigueScheme: dbScheme },
    });
    const tz = this.driverTimezone(driver);
    const todayDate = utcDateFromLocalDateIso(localDateIso(new Date(), tz));
    await this.prisma.ewdDailySheet.upsert({
      where: { driverId_date: { driverId: driver.id, date: todayDate } },
      create: {
        driverId: driver.id,
        date: todayDate,
        timezone: tz,
        fatigueScheme: input.fatigueScheme,
        coDriverName: input.coDriverName,
        coDriverLicence: input.coDriverLicence,
      },
      update: {
        fatigueScheme: input.fatigueScheme,
        ...(input.coDriverName !== undefined ? { coDriverName: input.coDriverName } : {}),
        ...(input.coDriverLicence !== undefined ? { coDriverLicence: input.coDriverLicence } : {}),
      },
    });
    return { ok: true, fatigueScheme: input.fatigueScheme };
  }
}
