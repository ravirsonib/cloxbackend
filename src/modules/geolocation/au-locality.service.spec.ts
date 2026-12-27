import { haversineKm } from '../jobs/routing.mock';
import { AuLocalityService, isStateCapitalFallbackCoord } from './au-locality.service';
import { resolveValhallaProfile } from './valhalla-truck-profile.util';

describe('AuLocalityService', () => {
  const service = new AuLocalityService();

  it('resolves Melbourne (3000) and Mildura (3500) to accurate ~470+ km separation', () => {
    const mel = service.resolveCoordinates({ suburb: 'Melbourne', state: 'VIC', postcode: '3000' });
    const mildura = service.resolveCoordinates({ suburb: 'Mildura', state: 'VIC', postcode: '3500' });
    expect(mel.matchType).toBe('exact');
    expect(mildura.matchType).toBe('exact');
    const straightKm = haversineKm({ lat: mel.lat, lng: mel.lng }, { lat: mildura.lat, lng: mildura.lng });
    expect(straightKm).toBeGreaterThan(450);
    expect(straightKm).toBeLessThan(550);
  });

  it('resolves by postcode centroid when suburb is omitted or misspelled', () => {
    const res = service.resolveCoordinates({ suburb: '', state: 'VIC', postcode: '3175' });
    expect(res.matchType).toBe('postcode_centroid');
    expect(res.postcode).toBe('3175');
    expect(res.lat).toBeLessThan(-37.9);
  });

  it('resolves by suburb + state when postcode is omitted', () => {
    const res = service.resolveCoordinates({ suburb: 'Mildura', state: 'VIC' });
    expect(res.matchType).toBe('suburb_state');
    expect(res.postcode).toBe('3500');
  });

  it('falls back to state capital when inputs are invalid', () => {
    const res = service.resolveCoordinates({ suburb: 'Nowhere', state: 'NSW', postcode: '0000' });
    expect(res.matchType).toBe('state_fallback');
    expect(res.state).toBe('NSW');
    expect(res.lat).toBeCloseTo(-33.8688, 3);
  });

  it('searches localities by suburb prefix, postcode, and state filter', () => {
    const bySuburb = service.searchLocalities({ q: 'Mildura', state: 'VIC' });
    expect(bySuburb.length).toBeGreaterThan(0);
    expect(bySuburb[0]?.postcode).toBe('3500');

    const byPostcode = service.searchLocalities({ q: '3175', state: 'VIC' });
    expect(byPostcode.some((r) => r.suburb.toLowerCase().includes('dandenong'))).toBe(true);
  });

  it('supports 1-character search and cross-state preferState ranking', () => {
    const singleChar = service.searchLocalities({ q: 'M', preferState: 'VIC', limit: 8 });
    expect(singleChar.length).toBe(8);
    expect(singleChar[0]?.state).toBe('VIC');

    const crossState = service.searchLocalities({ q: 'Melbourne', preferState: 'QLD', limit: 8 });
    expect(crossState.some((r) => r.suburb === 'Melbourne' && r.state === 'VIC')).toBe(true);
  });

  it('detects state-capital fallback coordinates attached to non-capital suburbs', () => {
    expect(
      isStateCapitalFallbackCoord({
        lat: -37.8136,
        lng: 144.9631,
        suburb: 'Fieldstone',
        state: 'VIC',
        postcode: '3024',
      }),
    ).toBe(true);
    expect(
      isStateCapitalFallbackCoord({
        lat: -37.8136,
        lng: 144.9631,
        suburb: 'Aintree',
        state: 'VIC',
        postcode: '3336',
      }),
    ).toBe(true);
    // Genuine Melbourne CBD (3000) is NOT a fallback
    expect(
      isStateCapitalFallbackCoord({
        lat: -37.8136,
        lng: 144.9631,
        suburb: 'Melbourne',
        state: 'VIC',
        postcode: '3000',
      }),
    ).toBe(false);
    // Genuine Fieldstone VIC 3024 coordinates are NOT a fallback
    expect(
      isStateCapitalFallbackCoord({
        lat: -37.75046,
        lng: 144.64994,
        suburb: 'Fieldstone',
        state: 'VIC',
        postcode: '3024',
      }),
    ).toBe(false);
  });
});

describe('resolveValhallaProfile', () => {
  it('routes light commercial (UTE / VAN) as auto when not DG', () => {
    expect(resolveValhallaProfile({ vehicleClass: 'UTE', requiresDg: false })).toEqual({
      costing: 'auto',
    });
    expect(resolveValhallaProfile({ vehicleClass: 'VAN_MWB', requiresDg: false })).toEqual({
      costing: 'auto',
    });
  });

  it('routes light commercial with DG as truck + hazmat to avoid DG-banned tunnels', () => {
    const profile = resolveValhallaProfile({ vehicleClass: 'UTE', requiresDg: true });
    expect(profile.costing).toBe('truck');
    expect(profile.costingOptions?.truck?.hazmat).toBe(true);
  });

  it('routes heavy vehicles with AU HVNL dimensions and hazmat when required', () => {
    const semi = resolveValhallaProfile({ vehicleClass: 'SEMI', requiresDg: false });
    expect(semi.costing).toBe('truck');
    expect(semi.costingOptions?.truck?.height).toBe(4.3);
    expect(semi.costingOptions?.truck?.weight).toBe(42.5);
    expect(semi.costingOptions?.truck?.hazmat).toBeUndefined();

    const bdoubleDg = resolveValhallaProfile({ vehicleClass: 'BDOUBLE', requiresDg: true });
    expect(bdoubleDg.costing).toBe('truck');
    expect(bdoubleDg.costingOptions?.truck?.length).toBe(26);
    expect(bdoubleDg.costingOptions?.truck?.hazmat).toBe(true);
  });
});
