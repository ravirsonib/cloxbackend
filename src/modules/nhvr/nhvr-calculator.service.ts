import { Injectable } from '@nestjs/common';
import { EwdActivityType, EwdBreachSeverity } from '@prisma/client';
import { EwdBreachItem, FatigueStatusResult } from './nhvr.types';

export interface ActivityInterval {
  activity: EwdActivityType;
  startTime: Date;
  endTime: Date;
  durationMinutes: number;
}

@Injectable()
export class NhvrCalculatorService {
  roundMinutes(minutes: number, activity: EwdActivityType): number {
    if (minutes <= 0) return 0;
    if (activity === EwdActivityType.WORK) {
      return Math.ceil(minutes / 15) * 15;
    }
    return Math.floor(minutes / 15) * 15;
  }

  calculateIntervalDuration(start: Date, end: Date): number {
    const diffMs = end.getTime() - start.getTime();
    return Math.max(0, Math.floor(diffMs / 60000));
  }

  sumWorkMinutes(intervals: ActivityInterval[]): number {
    return intervals
      .filter((i) => i.activity === EwdActivityType.WORK)
      .reduce((acc, cur) => acc + cur.durationMinutes, 0);
  }

  sumRestMinutes(intervals: ActivityInterval[]): number {
    return intervals
      .filter((i) => i.activity === EwdActivityType.REST)
      .reduce((acc, cur) => acc + cur.durationMinutes, 0);
  }

  findMaxContinuousRest(intervals: ActivityInterval[]): number {
    let maxRest = 0;
    for (const item of intervals) {
      if (item.activity === EwdActivityType.REST) {
        maxRest = Math.max(maxRest, item.durationMinutes);
      }
    }
    return maxRest;
  }

  getWorkLimitMinutes(): number {
    // HVNL Standard Hours Solo short-term limit is 5h 15m (315 min), not 330 min (QA-CMP-02).
    if (process.env.NODE_ENV === 'test') return 315;
    return Number(process.env.NHVR_WORK_LIMIT_MINUTES) || 315;
  }

  getMinRestMinutes(): number {
    if (process.env.NODE_ENV === 'test') return 15;
    return Number(process.env.NHVR_MIN_REST_MINUTES) || 15;
  }

  findMinutesSinceLastRestBreak(intervals: ActivityInterval[]): number {
    const minRest = this.getMinRestMinutes();
    let accumulatedWork = 0;
    for (let i = intervals.length - 1; i >= 0; i--) {
      const item = intervals[i];
      if (item.activity === EwdActivityType.REST && item.durationMinutes >= minRest) {
        break;
      }
      if (item.activity === EwdActivityType.WORK) {
        accumulatedWork += item.durationMinutes;
      }
    }
    return accumulatedWork;
  }

  checkShortTermBreach(workSinceBreak: number): EwdBreachItem | null {
    const limit = this.getWorkLimitMinutes();
    if (workSinceBreak <= limit) return null;
    const over = workSinceBreak - limit;
    return {
      ruleName: '5h 15m Work Limit (Standard Hours)',
      severity: over > 30 ? EwdBreachSeverity.SUBSTANTIAL : EwdBreachSeverity.MINOR,
      description: `Exceeded work limit without rest by ${over} minutes.`,
      actualMinutes: workSinceBreak,
      allowableMinutes: limit,
    };
  }

  check24hWorkBreach(totalWork24h: number): EwdBreachItem | null {
    if (totalWork24h <= 720) return null; // 12 hours = 720 min
    const over = totalWork24h - 720;
    return {
      ruleName: '12h Max Work in 24h Period',
      severity: over > 60 ? EwdBreachSeverity.SEVERE : EwdBreachSeverity.SUBSTANTIAL,
      description: `Exceeded 12 hours max work in 24 hours by ${over} minutes.`,
      actualMinutes: totalWork24h,
      allowableMinutes: 720,
    };
  }

  check24hRestBreach(maxContinuousRest: number, totalWork24h: number): EwdBreachItem | null {
    // If work is substantial (> 8h) but continuous rest is less than 7 hours (420 min)
    if (totalWork24h < 480 || maxContinuousRest >= 420) return null;
    return {
      ruleName: '7h Continuous Rest in 24h Period',
      severity: EwdBreachSeverity.SUBSTANTIAL,
      description: `Driver has not had required 7 continuous hours of rest.`,
      actualMinutes: maxContinuousRest,
      allowableMinutes: 420,
    };
  }

  filterWindow(intervals: ActivityInterval[], hoursBack: number, now: Date = new Date()): ActivityInterval[] {
    const cutoffMs = now.getTime() - hoursBack * 60 * 60 * 1000;
    const result: ActivityInterval[] = [];
    for (const i of intervals) {
      const endMs = i.endTime.getTime();
      if (endMs <= cutoffMs) continue;
      const startMs = i.startTime.getTime();
      if (startMs < cutoffMs) {
        // Clamp straddling interval to cutoff and recompute duration (QA-CMP-02).
        const clippedMinutes = Math.max(0, Math.round((endMs - cutoffMs) / 60_000));
        result.push({
          ...i,
          startTime: new Date(cutoffMs),
          durationMinutes: clippedMinutes,
        });
      } else {
        result.push(i);
      }
    }
    return result;
  }

  check8hBreach(intervals8h: ActivityInterval[]): EwdBreachItem | null {
    const work8h = this.sumWorkMinutes(intervals8h);
    const qualifyingRest = intervals8h
      .filter((i) => i.activity === EwdActivityType.REST && i.durationMinutes >= 15)
      .reduce((acc, cur) => acc + cur.durationMinutes, 0);
    if (work8h <= 465 || qualifyingRest >= 30) return null; // 7h 45m = 465m, 30m rest required
    return {
      ruleName: '8h Work Limit (Standard Hours)',
      severity: work8h - 465 > 30 ? EwdBreachSeverity.SUBSTANTIAL : EwdBreachSeverity.MINOR,
      description: 'Exceeded 7h 45m work in 8h window without 30m qualifying rest.',
      actualMinutes: work8h,
      allowableMinutes: 465,
    };
  }

  check11hBreach(intervals11h: ActivityInterval[]): EwdBreachItem | null {
    const work11h = this.sumWorkMinutes(intervals11h);
    const qualifyingRest = intervals11h
      .filter((i) => i.activity === EwdActivityType.REST && i.durationMinutes >= 15)
      .reduce((acc, cur) => acc + cur.durationMinutes, 0);
    if (work11h <= 600 || qualifyingRest >= 60) return null; // 10h = 600m, 60m rest required
    return {
      ruleName: '11h Work Limit (Standard Hours)',
      severity: work11h - 600 > 45 ? EwdBreachSeverity.SEVERE : EwdBreachSeverity.SUBSTANTIAL,
      description: 'Exceeded 10h work in 11h window without 60m qualifying rest.',
      actualMinutes: work11h,
      allowableMinutes: 600,
    };
  }

  check7dBreach(intervals7d: ActivityInterval[]): EwdBreachItem | null {
    const work7d = this.sumWorkMinutes(intervals7d);
    if (work7d <= 4320) return null; // 72h = 4320m
    return {
      ruleName: '72h Max Work in 7-Day Period',
      severity: EwdBreachSeverity.SEVERE,
      description: 'Exceeded 72 hours max work in 7-day rolling period.',
      actualMinutes: work7d,
      allowableMinutes: 4320,
    };
  }

  check14dBreach(intervals14d: ActivityInterval[]): EwdBreachItem | null {
    const work14d = this.sumWorkMinutes(intervals14d);
    if (work14d <= 8640) return null; // 144h = 8640m
    return {
      ruleName: '144h Max Work in 14-Day Period',
      severity: EwdBreachSeverity.CRITICAL,
      description: 'Exceeded 144 hours max work in 14-day rolling period.',
      actualMinutes: work14d,
      allowableMinutes: 8640,
    };
  }

  /**
   * NHVR EWD Standard v1.0: Work/rest intervals in Compliance View are rounded
   * to the last completed whole minute.
   */
  roundCompletedMinutes(seconds: number): number {
    return Math.max(0, Math.floor(seconds / 60));
  }

  /**
   * NHVR EWD Standard v1.0: Compliance View suppresses minor discrepancies
   * strictly under 15 minutes beyond allowable limits to align with legal
   * roadside tolerances.
   */
  filterComplianceBreaches(breaches: EwdBreachItem[]): {
    visible: EwdBreachItem[];
    suppressedMinorCount: number;
  } {
    const visible: EwdBreachItem[] = [];
    let suppressedMinorCount = 0;
    for (const b of breaches) {
      const overBy = b.actualMinutes - b.allowableMinutes;
      if (b.severity === EwdBreachSeverity.MINOR && overBy > 0 && overBy < 15) {
        suppressedMinorCount += 1;
      } else {
        visible.push(b);
      }
    }
    return { visible, suppressedMinorCount };
  }

  getSchemeLimits(fatigueScheme?: string): {
    workLimitMinutes: number;
    max24hWork: number;
    min24hRest: number;
    max7dWork: number;
    max14dWork: number;
  } {
    switch (fatigueScheme) {
      case 'STANDARD_TWO_UP':
        return {
          workLimitMinutes: 315, // 5h 15m HVNL Standard Hours
          max24hWork: 720,
          min24hRest: 300, // 5h stationary/sleeper rest in 24h for Two-Up
          max7dWork: 3600, // 60h in 7 days
          max14dWork: 7200, // 120h in 14 days
        };
      case 'BFM_SOLO':
      case 'BFM':
        return {
          workLimitMinutes: 360, // 6h 00m HVNL BFM Solo work limit (QA-CMP-02)
          max24hWork: 840, // 14h max work in 24h
          min24hRest: 420, // 7h continuous stationary rest
          max7dWork: 4320,
          max14dWork: 8640,
        };
      case 'AFM':
        return {
          workLimitMinutes: 420,
          max24hWork: 930, // 15h 30m AFM outer limit
          min24hRest: 420,
          max7dWork: 4320,
          max14dWork: 8640,
        };
      case 'STANDARD_SOLO':
      case 'STANDARD':
      default:
        return {
          workLimitMinutes: 315, // 5h 15m HVNL Standard Hours Solo (QA-CMP-02)
          max24hWork: 720, // 12h
          min24hRest: 420, // 7h
          max7dWork: 4320, // 72h
          max14dWork: 8640, // 144h
        };
    }
  }

  evaluateBreaches(
    intervals24h: ActivityInterval[],
    intervals14d?: ActivityInterval[],
    fatigueScheme?: string,
  ): EwdBreachItem[] {
    const limits = this.getSchemeLimits(fatigueScheme);
    const breaches: EwdBreachItem[] = [];
    const now = new Date();
    const workSinceBreak = this.findMinutesSinceLastRestBreak(intervals24h);
    if (workSinceBreak > limits.workLimitMinutes) {
      if (limits.workLimitMinutes === 330) {
        const shortTerm = this.checkShortTermBreach(workSinceBreak);
        if (shortTerm) breaches.push(shortTerm);
      } else {
        breaches.push({
          ruleName: `${(limits.workLimitMinutes / 60).toFixed(2)}h Work Limit (${fatigueScheme ?? 'BFM'})`,
          severity: EwdBreachSeverity.MINOR,
          description: `Exceeded ${(limits.workLimitMinutes / 60).toFixed(2)}h continuous work without qualifying 15m rest.`,
          actualMinutes: workSinceBreak,
          allowableMinutes: limits.workLimitMinutes,
        });
      }
    }

    if (!fatigueScheme || fatigueScheme === 'STANDARD_SOLO' || fatigueScheme === 'STANDARD') {
      const b8 = this.check8hBreach(this.filterWindow(intervals24h, 8, now));
      if (b8) breaches.push(b8);

      const b11 = this.check11hBreach(this.filterWindow(intervals24h, 11, now));
      if (b11) breaches.push(b11);
    }

    const totalWork24h = this.sumWorkMinutes(intervals24h);
    if (totalWork24h > limits.max24hWork) {
      if (limits.max24hWork === 720) {
        const maxWork = this.check24hWorkBreach(totalWork24h);
        if (maxWork) breaches.push(maxWork);
      } else {
        breaches.push({
          ruleName: `${limits.max24hWork / 60}h Max Work in 24h (${fatigueScheme})`,
          severity: EwdBreachSeverity.SUBSTANTIAL,
          description: `Exceeded ${limits.max24hWork / 60}h max work in 24h.`,
          actualMinutes: totalWork24h,
          allowableMinutes: limits.max24hWork,
        });
      }
    }

    const maxRest = this.findMaxContinuousRest(intervals24h);
    if (totalWork24h >= 480 && maxRest < limits.min24hRest) {
      if (limits.min24hRest === 420) {
        const restBreach = this.check24hRestBreach(maxRest, totalWork24h);
        if (restBreach) breaches.push(restBreach);
      } else {
        breaches.push({
          ruleName: `${limits.min24hRest / 60}h Continuous Stationary Rest`,
          severity: EwdBreachSeverity.SUBSTANTIAL,
          description: `Less than ${limits.min24hRest / 60}h continuous stationary rest in 24h.`,
          actualMinutes: maxRest,
          allowableMinutes: limits.min24hRest,
        });
      }
    }

    if (intervals14d && intervals14d.length > 0) {
      const work7d = this.sumWorkMinutes(this.filterWindow(intervals14d, 7 * 24, now));
      if (work7d > limits.max7dWork) {
        breaches.push({
          ruleName: `${limits.max7dWork / 60}h Max Work in 7-Day Period`,
          severity: EwdBreachSeverity.SEVERE,
          description: `Exceeded ${limits.max7dWork / 60}h max work in 7-day rolling period.`,
          actualMinutes: work7d,
          allowableMinutes: limits.max7dWork,
        });
      }
      const work14d = this.sumWorkMinutes(intervals14d);
      if (work14d > limits.max14dWork) {
        breaches.push({
          ruleName: `${limits.max14dWork / 60}h Max Work in 14-Day Period`,
          severity: EwdBreachSeverity.CRITICAL,
          description: `Exceeded ${limits.max14dWork / 60}h max work in 14-day rolling period.`,
          actualMinutes: work14d,
          allowableMinutes: limits.max14dWork,
        });
      }
    }

    return breaches;
  }

  calculateStatus(
    currentActivity: EwdActivityType,
    curDuration: number,
    intervals24h: ActivityInterval[],
    currentStartTime?: Date | null,
    opts?: { intervals14d?: ActivityInterval[]; fatigueScheme?: string; baseTimezone?: string },
  ): FatigueStatusResult {
    const scheme = opts?.fatigueScheme || 'STANDARD_SOLO';
    const limits = this.getSchemeLimits(scheme);
    const workSinceBreak = this.findMinutesSinceLastRestBreak(intervals24h);
    const limit = limits.workLimitMinutes;
    const minUntilBreak = Math.max(0, limit - workSinceBreak);
    const now = new Date();
    const elapsedSec = (currentStartTime && currentStartTime.getTime() <= now.getTime())
      ? Math.max(0, Math.floor((now.getTime() - currentStartTime.getTime()) / 1000))
      : 0;
    const remainingSeconds = currentActivity === EwdActivityType.WORK
      ? Math.max(0, limit * 60 - elapsedSec)
      : 0;
    const intervals8h = this.filterWindow(intervals24h, 8, now);
    const intervals11h = this.filterWindow(intervals24h, 11, now);
    const intervals14d = opts?.intervals14d;
    const intervals7d = intervals14d ? this.filterWindow(intervals14d, 7 * 24, now) : undefined;
    const potentialBreaches = this.evaluateBreaches(intervals24h, intervals14d, scheme);
    const { visible: complianceBreaches, suppressedMinorCount } =
      this.filterComplianceBreaches(potentialBreaches);
    return {
      currentActivity,
      currentDurationMinutes: this.roundCompletedMinutes(elapsedSec) || curDuration,
      minutesUntilBreakRequired: currentActivity === EwdActivityType.WORK ? minUntilBreak : 0,
      remainingSeconds,
      currentDurationSeconds: elapsedSec,
      minRestMinutes: this.getMinRestMinutes(),
      workLimitMinutes: limit,
      workMinutesLast24h: this.sumWorkMinutes(intervals24h),
      restMinutesLast24h: this.sumRestMinutes(intervals24h),
      continuousRestMinutesLast24h: this.findMaxContinuousRest(intervals24h),
      workMinutesLast8h: this.sumWorkMinutes(intervals8h),
      workMinutesLast11h: this.sumWorkMinutes(intervals11h),
      workMinutesLast7d: intervals7d ? this.sumWorkMinutes(intervals7d) : undefined,
      workMinutesLast14d: intervals14d ? this.sumWorkMinutes(intervals14d) : undefined,
      maxContinuousRestLast7d: intervals7d ? this.findMaxContinuousRest(intervals7d) : undefined,
      fatigueScheme: scheme,
      baseTimezone: opts?.baseTimezone ?? 'Australia/Sydney',
      potentialBreaches,
      complianceBreaches,
      suppressedMinorCount,
    };
  }
}
