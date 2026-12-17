import {
  extractDriverFirstName,
  MASKED_CARRIER_LABEL,
} from './masking.util';

describe('masking.util', () => {
  it('exposes the canonical masked carrier label', () => {
    expect(MASKED_CARRIER_LABEL).toBe('Clox verified carrier');
  });

  it('extracts only the first name from a full driver name', () => {
    expect(extractDriverFirstName('Liam O’Connor')).toBe('Liam');
    expect(extractDriverFirstName('  Sarah   Jane Smith  ')).toBe('Sarah');
    expect(extractDriverFirstName('Harpreet')).toBe('Harpreet');
  });

  it('never leaks an email address or blank string as driver name', () => {
    expect(extractDriverFirstName('driver@carrier.com.au')).toBe('Assigned driver');
    expect(extractDriverFirstName('')).toBe('Assigned driver');
    expect(extractDriverFirstName('   ')).toBe('Assigned driver');
    expect(extractDriverFirstName(null)).toBe('Assigned driver');
    expect(extractDriverFirstName(undefined)).toBe('Assigned driver');
  });
});
