import {
  buildSenderSiteKey,
  computeInductionDeadlineAt,
  computeInductionStatus,
  isDriverInductionValidForPickup,
  normalizeInductionUrl,
} from './induction-status.util';

describe('induction-status.util', () => {
  const baseNow = new Date('2026-12-05T08:00:00.000Z');

  it('sets standard deadline 24 hours before pickup when booked well in advance', () => {
    const pickupAt = new Date('2026-12-10T08:00:00.000Z');
    const deadline = computeInductionDeadlineAt({ pickupAt, deadlineHours: 24, now: baseNow });
    expect(deadline.toISOString()).toBe('2026-12-09T08:00:00.000Z');
  });

  it('respects custom deadlineHours (e.g. 48h)', () => {
    const pickupAt = new Date('2026-12-10T08:00:00.000Z');
    const deadline = computeInductionDeadlineAt({ pickupAt, deadlineHours: 48, now: baseNow });
    expect(deadline.toISOString()).toBe('2026-12-08T08:00:00.000Z');
  });

  it('avoids instant Overdue for same-day booking (<24h before pickup) by granting grace window', () => {
    // Pickup is 6 hours from now -> standard (pickup - 24h) is in the past;
    // grace = min(pickup, max(now + 2h, pickup - 1h)) = pickup - 1h (5 hours from now)
    const pickupAt = new Date('2026-12-05T14:00:00.000Z');
    const deadline = computeInductionDeadlineAt({ pickupAt, deadlineHours: 24, now: baseNow });
    expect(deadline.toISOString()).toBe('2026-12-05T13:00:00.000Z');
    expect(
      computeInductionStatus({
        hasSiteInduction: true,
        confirmedAt: null,
        deadlineAt: deadline,
        now: baseNow,
      }),
    ).toBe('NOT_STARTED');
  });

  it('caps grace deadline at pickupAt when pickup is 1 hour away', () => {
    const pickupAt = new Date('2026-12-05T09:00:00.000Z');
    const deadline = computeInductionDeadlineAt({ pickupAt, deadlineHours: 24, now: baseNow });
    expect(deadline.toISOString()).toBe('2026-12-05T09:00:00.000Z');
  });

  it('returns null when job has no site induction', () => {
    expect(
      computeInductionStatus({
        hasSiteInduction: false,
        confirmedAt: null,
        deadlineAt: new Date('2026-12-01T00:00:00.000Z'),
        now: baseNow,
      }),
    ).toBeNull();
  });

  it('returns COMPLETED even if deadline has passed', () => {
    expect(
      computeInductionStatus({
        hasSiteInduction: true,
        confirmedAt: new Date('2026-12-04T12:00:00.000Z'),
        deadlineAt: new Date('2026-12-01T00:00:00.000Z'),
        now: baseNow,
      }),
    ).toBe('COMPLETED');
  });

  it('returns OVERDUE when not completed and now > deadlineAt', () => {
    expect(
      computeInductionStatus({
        hasSiteInduction: true,
        confirmedAt: null,
        deadlineAt: new Date('2026-12-05T07:59:59.000Z'),
        now: baseNow,
      }),
    ).toBe('OVERDUE');
  });

  it('normalizes induction URLs consistently across trailing slashes, host casing, and hash', () => {
    expect(normalizeInductionUrl('https://Portal.RapidGlobal.com/site/123/#top')).toBe(
      'https://portal.rapidglobal.com/site/123',
    );
    expect(normalizeInductionUrl('https://portal.rapidglobal.com/site/123')).toBe(
      'https://portal.rapidglobal.com/site/123',
    );
  });

  it('builds deterministic sender site keys', () => {
    expect(
      buildSenderSiteKey({
        addressLine: ' 12  Logistics Way ',
        suburb: 'Erskine Park',
        state: 'NSW',
        postcode: '2759',
      }),
    ).toBe('12 logistics way|erskine park|nsw|2759');
    expect(buildSenderSiteKey({})).toBeNull();
  });

  it('validates driver induction expiry against pickupAt', () => {
    const pickup = new Date('2026-12-10T08:00:00.000Z');
    expect(isDriverInductionValidForPickup(null, pickup, baseNow)).toBe(true);
    expect(
      isDriverInductionValidForPickup(new Date('2027-06-01T00:00:00.000Z'), pickup, baseNow),
    ).toBe(true);
    expect(
      isDriverInductionValidForPickup(new Date('2026-12-09T00:00:00.000Z'), pickup, baseNow),
    ).toBe(false);
  });
});
