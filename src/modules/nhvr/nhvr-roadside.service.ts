import { randomInt } from 'crypto';
import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

const PIN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PIN_LENGTH = 8;
const FAILED_WINDOW_MS = 5 * 60_000;
const MAX_FAILED_IN_WINDOW = 20;

@Injectable()
export class NhvrRoadsideService {
  private failedAttempts: number[] = [];

  constructor(private readonly prisma: PrismaService) {}

  private randomAlphanumericPin(): string {
    let out = '';
    for (let i = 0; i < PIN_LENGTH; i += 1) {
      out += PIN_ALPHABET[randomInt(0, PIN_ALPHABET.length)];
    }
    return out;
  }

  private async generateUniquePin(): Promise<string> {
    const now = new Date();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = this.randomAlphanumericPin();
      const collision = await this.prisma.ewdRoadsideSession.findFirst({
        where: { accessPin: candidate, isActive: true, expiresAt: { gt: now } },
        select: { id: true },
      });
      if (!collision) return candidate;
    }
    return this.randomAlphanumericPin();
  }

  async createRoadsideSession(driverId: string) {
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
    const pin = await this.generateUniquePin();
    await this.prisma.ewdRoadsideSession.updateMany({
      where: { driverId, isActive: true },
      data: { isActive: false },
    });
    return this.prisma.ewdRoadsideSession.create({
      data: { driverId, accessPin: pin, expiresAt, isActive: true },
    });
  }

  async verifyPin(pin: string) {
    const now = Date.now();
    this.failedAttempts = this.failedAttempts.filter((ts) => now - ts < FAILED_WINDOW_MS);
    if (this.failedAttempts.length >= MAX_FAILED_IN_WINDOW) {
      throw new ForbiddenException(
        'Too many failed roadside PIN attempts. Please wait a few minutes and try again.',
      );
    }

    const normalized = pin.trim().toUpperCase();
    const session = await this.prisma.ewdRoadsideSession.findFirst({
      where: { accessPin: normalized, isActive: true, expiresAt: { gt: new Date() } },
      include: { driver: { include: { user: true } } },
    });
    if (!session) {
      this.failedAttempts.push(now);
      throw new UnauthorizedException('Invalid or expired roadside inspection PIN');
    }
    await this.prisma.ewdRoadsideSession.update({
      where: { id: session.id },
      data: { accessedCount: { increment: 1 }, lastAccessedAt: new Date() },
    });
    return session;
  }

  async get28DayInspectionData(driverId: string) {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - 28);
    const [records, sheets, breaches] = await Promise.all([
      this.prisma.ewdWorkRestRecord.findMany({
        where: { driverId, startTime: { gte: startDate } },
        orderBy: { startTime: 'desc' },
      }),
      this.prisma.ewdDailySheet.findMany({
        where: { driverId, date: { gte: startDate } },
        orderBy: { date: 'desc' },
      }),
      this.prisma.ewdBreachRecord.findMany({
        where: { driverId, detectedAt: { gte: startDate } },
        orderBy: { detectedAt: 'desc' },
      }),
    ]);
    return { records, sheets, breaches };
  }

  async inspectByPin(pin: string) {
    const session = await this.verifyPin(pin);
    const inspectionData = await this.get28DayInspectionData(session.driverId);
    return {
      inspectorSessionId: session.id,
      driver: {
        id: session.driver.id,
        fullName: session.driver.user.name || 'Unknown Driver',
        licenceNo: session.driver.licenceNo,
        licenceClass: session.driver.licenceClass,
        fatigueScheme: session.driver.fatigueScheme,
        baseTimezone: session.driver.baseTimezone,
      },
      ...inspectionData,
    };
  }
}
