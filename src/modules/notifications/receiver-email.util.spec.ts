import {
  collectPickupContactEmails,
  collectReceiverEmails,
  collectStopPickupContactEmails,
  collectStopReceiverEmails,
  filterReceiverOnlyEmails,
  receiverExceptionKindLabel,
} from './receiver-email.util';

describe('receiver-email.util', () => {
  describe('collectReceiverEmails', () => {
    it('collects job receiverEmail, receiverAltEmail, and DROPOFF stop emails with case-insensitive dedupe', () => {
      const result = collectReceiverEmails({
        receiverEmail: ' Dock@Warehouse.com.au ',
        receiverAltEmail: 'manager@warehouse.com.au',
        stops: [
          { id: 'p1', stopType: 'PICKUP', receiverEmail: 'pickup@ignored.com.au' },
          { id: 'd1', stopType: 'DROPOFF', receiverEmail: 'dock@warehouse.com.au' },
          { id: 'd2', stopType: 'DROPOFF', receiverEmail: 'site2@warehouse.com.au' },
        ],
      });

      expect(result).toEqual([
        'Dock@Warehouse.com.au',
        'manager@warehouse.com.au',
        'site2@warehouse.com.au',
      ]);
    });

    it('excludes already-delivered (FINALIZED) dropoff stops and their job-level alt email on multi-drop', () => {
      const result = collectReceiverEmails(
        {
          receiverEmail: 'dockA@clientA.com.au',
          receiverAltEmail: 'managerA@clientA.com.au',
          stops: [
            { id: 'd1', stopType: 'DROPOFF', receiverEmail: 'dockA@clientA.com.au' },
            { id: 'd2', stopType: 'DROPOFF', receiverEmail: 'dockB@clientB.com.au' },
          ],
        },
        undefined,
        { completedStopIds: new Set(['d1']) },
      );

      expect(result).toEqual(['dockB@clientB.com.au']);
    });

    it('retains job-level receiverEmail and receiverAltEmail when a remaining dropoff stop inherits them', () => {
      const result = collectReceiverEmails(
        {
          receiverEmail: 'dockA@clientA.com.au',
          receiverAltEmail: 'managerA@clientA.com.au',
          stops: [
            { id: 'd1', stopType: 'DROPOFF', receiverEmail: 'dockB@clientB.com.au' },
            { id: 'd2', stopType: 'DROPOFF', receiverEmail: null },
          ],
        },
        undefined,
        { completedStopIds: new Set(['d1']) },
      );

      expect(result).toEqual(['dockA@clientA.com.au', 'managerA@clientA.com.au']);
    });

    it('returns empty array when all dropoff stops are already completed', () => {
      const result = collectReceiverEmails(
        {
          receiverEmail: 'dock@warehouse.com.au',
          receiverAltEmail: 'alt@warehouse.com.au',
          stops: [{ id: 'd1', stopType: 'DROPOFF', receiverEmail: 'dock@warehouse.com.au' }],
        },
        undefined,
        { completedStopIds: new Set(['d1']) },
      );

      expect(result).toEqual([]);
    });

    it('ignores blank, null, or invalid email values', () => {
      const result = collectReceiverEmails({
        receiverEmail: '  ',
        receiverAltEmail: 'not-an-email',
        stops: [{ stopType: 'DROPOFF', receiverEmail: null }],
      });

      expect(result).toEqual([]);
    });
  });

  describe('collectStopReceiverEmails', () => {
    it('includes jobReceiverAltEmail when stop inherits job receiver or matches it', () => {
      expect(
        collectStopReceiverEmails({
          stopReceiverEmail: null,
          jobReceiverEmail: 'dockA@clientA.com.au',
          jobReceiverAltEmail: 'managerA@clientA.com.au',
        }),
      ).toEqual(['dockA@clientA.com.au', 'managerA@clientA.com.au']);

      expect(
        collectStopReceiverEmails({
          stopReceiverEmail: 'DOCKA@clientA.com.au',
          jobReceiverEmail: 'dockA@clientA.com.au',
          jobReceiverAltEmail: 'managerA@clientA.com.au',
        }),
      ).toEqual(['DOCKA@clientA.com.au', 'managerA@clientA.com.au']);
    });

    it('excludes jobReceiverAltEmail when stop has a distinct customer receiver email', () => {
      expect(
        collectStopReceiverEmails({
          stopReceiverEmail: 'dockB@clientB.com.au',
          jobReceiverEmail: 'dockA@clientA.com.au',
          jobReceiverAltEmail: 'managerA@clientA.com.au',
        }),
      ).toEqual(['dockB@clientB.com.au']);
    });
  });

  describe('filterReceiverOnlyEmails', () => {
    it('excludes emails already covered by platform recipients', () => {
      const result = filterReceiverOnlyEmails(
        ['sender@co.com.au', 'dock@recv.com.au', 'DOCK@RECV.COM.AU', 'alt@recv.com.au'],
        ['Sender@Co.com.au', 'carrier@truck.com.au'],
      );

      expect(result).toEqual(['dock@recv.com.au', 'alt@recv.com.au']);
    });
  });

  describe('collectPickupContactEmails', () => {
    it('collects only PICKUP stop pickupContactEmail with case-insensitive dedupe and ignores DROPOFF stops', () => {
      const result = collectPickupContactEmails({
        stops: [
          { id: 'p1', stopType: 'PICKUP', pickupContactEmail: ' WarehouseA@supplier.com.au ' },
          { id: 'p2', stopType: 'PICKUP', pickupContactEmail: 'warehousea@supplier.com.au' },
          { id: 'p3', stopType: 'PICKUP', pickupContactEmail: 'dockB@supplierB.com.au' },
          { id: 'd1', stopType: 'DROPOFF', pickupContactEmail: 'leaked@dropoff.com.au' },
        ],
      });

      expect(result).toEqual(['WarehouseA@supplier.com.au', 'dockB@supplierB.com.au']);
    });

    it('excludes already-departed pickup stops when completedStopIds is provided', () => {
      const result = collectPickupContactEmails(
        {
          stops: [
            { id: 'p1', stopType: 'PICKUP', pickupContactEmail: 'dockA@supplierA.com.au' },
            { id: 'p2', stopType: 'PICKUP', pickupContactEmail: 'dockB@supplierB.com.au' },
          ],
        },
        { completedStopIds: new Set(['p1']) },
      );

      expect(result).toEqual(['dockB@supplierB.com.au']);
    });

    it('collectStopPickupContactEmails returns normalized single email or empty array', () => {
      expect(collectStopPickupContactEmails({ pickupContactEmail: ' dock@site.com.au ' })).toEqual([
        'dock@site.com.au',
      ]);
      expect(collectStopPickupContactEmails({ pickupContactEmail: '  ' })).toEqual([]);
      expect(collectStopPickupContactEmails({ pickupContactEmail: null })).toEqual([]);
    });
  });

  describe('receiverExceptionKindLabel', () => {
    it('maps exception kinds to receiver-safe labels', () => {
      expect(receiverExceptionKindLabel('VEHICLE_BREAKDOWN')).toBe('Vehicle issue');
      expect(receiverExceptionKindLabel('ACCIDENT')).toBe('Road incident');
      expect(receiverExceptionKindLabel('TRAFFIC')).toBe('Traffic delay');
      expect(receiverExceptionKindLabel('DRIVER_UNAVAILABLE')).toBe('Crew delay');
      expect(receiverExceptionKindLabel('OTHER')).toBe('Transit delay');
    });
  });
});
