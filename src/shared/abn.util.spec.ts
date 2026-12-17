import {
  isGstRegisteredOnDate,
  isValidAbnChecksum,
  normalizeAbn,
} from './abn.util';

describe('abn.util', () => {
  it('normalizes spaces and hyphens', () => {
    expect(normalizeAbn('51 824 753 556')).toBe('51824753556');
    expect(normalizeAbn('48-626-269-387')).toBe('48626269387');
  });

  it('validates real Australian ABNs via ATO mod-89 checksum', () => {
    expect(isValidAbnChecksum('51 824 753 556')).toBe(true); // ATO test ABN
    expect(isValidAbnChecksum('48 626 269 387')).toBe(true); // Achieve Global Enterprises Pty Ltd
  });

  it('rejects invalid checksums and malformed ABNs', () => {
    expect(isValidAbnChecksum('51 824 753 557')).toBe(false);
    expect(isValidAbnChecksum('12345678901')).toBe(false);
    expect(isValidAbnChecksum('12345')).toBe(false);
    expect(isValidAbnChecksum('5182475355A')).toBe(false);
    expect(isValidAbnChecksum('')).toBe(false);
  });

  it('evaluates GST registration on a specific job date (Spec §7.4)', () => {
    // Active ongoing GST registration (no effective-to date)
    expect(
      isGstRegisteredOnDate({
        gstEffectiveFrom: '2020-07-01',
        gstEffectiveTo: null,
        onDate: '2026-12-17',
      }),
    ).toBe(true);

    // ABR sentinel 0001-01-01 treated as no effective-to date
    expect(
      isGstRegisteredOnDate({
        gstEffectiveFrom: '2020-07-01',
        gstEffectiveTo: '0001-01-01',
        onDate: '2026-12-17',
      }),
    ).toBe(true);

    // Job date BEFORE GST effective-from → not registered on job date
    expect(
      isGstRegisteredOnDate({
        gstEffectiveFrom: '2026-07-01',
        gstEffectiveTo: null,
        onDate: '2026-06-30',
      }),
    ).toBe(false);

    // Job date AFTER GST effective-to → cancelled before job date
    expect(
      isGstRegisteredOnDate({
        gstEffectiveFrom: '2020-07-01',
        gstEffectiveTo: '2026-09-30',
        onDate: '2026-10-01',
      }),
    ).toBe(false);

    // Job date WITHIN historical GST effective range → registered on job date
    expect(
      isGstRegisteredOnDate({
        gstEffectiveFrom: '2020-07-01',
        gstEffectiveTo: '2026-09-30',
        onDate: '2026-09-30',
      }),
    ).toBe(true);

    // No GST effective-from date → never registered
    expect(
      isGstRegisteredOnDate({
        gstEffectiveFrom: null,
        gstEffectiveTo: null,
        onDate: '2026-12-17',
      }),
    ).toBe(false);
  });
});
