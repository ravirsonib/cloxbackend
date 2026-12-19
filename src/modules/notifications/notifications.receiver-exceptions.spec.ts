import { ConfigService } from '@nestjs/config';
import type { AppEnv } from '../../config/env.validation';
import { NotificationsService } from './notifications.service';

function makeService() {
  const config = {
    get: jest.fn((key: string) => {
      if (key === 'ADMIN_APP_URL') return 'https://app.clox.test';
      if (key === 'PUBLIC_SITE_URL') return 'https://clox.test';
      if (key === 'NOTIFY_EMAIL') return 'ops@clox.test';
      return undefined;
    }),
  } as unknown as ConfigService<AppEnv, true>;

  const svc = new NotificationsService(config);
  const sent: Array<{
    to: string;
    subject: string;
    text: string;
    html?: string;
    attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
  }> = [];

  jest.spyOn(svc, 'sendMail').mockImplementation(async (params) => {
    sent.push({
      to: params.to,
      subject: params.subject,
      text: params.text,
      html: params.html,
      attachments: params.attachments,
    });
    return { skipped: false as const };
  });

  return { svc, sent };
}

describe('NotificationsService — receiver exception & delivery notifications', () => {
  it('notifyTripExceptionOpened emails receiver on MID_TRIP with safe copy (no note, no exceptionId, no login CTA) and dedupes platform emails', async () => {
    const { svc, sent } = makeService();

    const res = await svc.notifyTripExceptionOpened({
      driverEmail: 'driver@carrier.com.au',
      carrierEmails: ['dispatch@carrier.com.au'],
      senderEmail: 'sender@shipper.com.au',
      receiverEmails: [
        'dock@receiver.com.au',
        'alt@receiver.com.au',
        'sender@shipper.com.au', // duplicate of sender -> must not get receiver email
      ],
      jobTitle: 'Melbourne to Sydney Pallets',
      jobId: 'job-1',
      jobRefCode: 'JOB-26-00042',
      kind: 'VEHICLE_BREAKDOWN',
      phase: 'MID_TRIP',
      reasonCode: 'Engine',
      note: 'Internal: alternator belt snapped near Albury',
      exceptionId: 'exc-secret-123',
    });

    expect(res.receiver).toHaveLength(2);
    const dockMail = sent.find((m) => m.to === 'dock@receiver.com.au');
    const altMail = sent.find((m) => m.to === 'alt@receiver.com.au');
    expect(dockMail).toBeDefined();
    expect(altMail).toBeDefined();
    expect(dockMail?.subject).toBe('CLOX — delivery update: possible delay');
    expect(dockMail?.html).toContain('Vehicle issue');
    expect(dockMail?.html).toContain('JOB-26-00042');
    expect(dockMail?.html).not.toContain('alternator belt');
    expect(dockMail?.html).not.toContain('exc-secret-123');
    expect(dockMail?.html).not.toContain('Sign in to CLOX');
    expect(sent.filter((m) => m.to === 'sender@shipper.com.au')).toHaveLength(1);
  });

  it('notifyTripExceptionOpened does NOT email receiver on PRE_TRIP, but DOES email configured pickupContactEmails with pickup-safe copy', async () => {
    const { svc, sent } = makeService();

    const res = await svc.notifyTripExceptionOpened({
      driverEmail: 'driver@carrier.com.au',
      carrierEmails: ['dispatch@carrier.com.au'],
      senderEmail: 'sender@shipper.com.au',
      receiverEmails: ['dock@receiver.com.au'],
      pickupContactEmails: [
        'warehouse@supplier.com.au',
        'sender@shipper.com.au', // deduped against senderEmail
      ],
      jobTitle: 'Local Brisbane Run',
      jobId: 'job-2',
      jobRefCode: 'JOB-26-00043',
      kind: 'DRIVER_UNAVAILABLE',
      phase: 'PRE_TRIP',
      note: 'Internal: driver called in sick',
      exceptionId: 'exc-pre-1',
    });

    expect(res.receiver).toHaveLength(0);
    expect(sent.find((m) => m.to === 'dock@receiver.com.au')).toBeUndefined();
    expect(res.pickupContacts).toHaveLength(1);
    const pickupMail = sent.find((m) => m.to === 'warehouse@supplier.com.au');
    expect(pickupMail).toBeDefined();
    expect(pickupMail?.subject).toBe('CLOX — pickup update: possible delay');
    expect(pickupMail?.html).not.toContain('driver called in sick');
    expect(pickupMail?.html).not.toContain('exc-pre-1');
    expect(sent.filter((m) => m.to === 'sender@shipper.com.au')).toHaveLength(1);
  });

  it('notifyAssignmentLocked emails pickupContacts with pickup-only details (no pricing, no dropoff info) and dedupes senderEmails', async () => {
    const { svc, sent } = makeService();

    const res = await svc.notifyAssignmentLocked({
      carrierEmails: ['dispatch@carrier.com.au'],
      driverEmail: 'driver@carrier.com.au',
      senderEmails: ['sender@shipper.com.au'],
      receivers: [
        {
          email: 'customer@dropoff.com.au',
          name: 'End Customer',
          dropSuburb: 'Geelong',
          dropAddress: '99 Customer Rd, Geelong VIC 3220',
        },
      ],
      pickupContacts: [
        {
          email: 'warehouse@supplier.com.au',
          name: 'Dandenong Dock',
          pickupSuburb: 'Dandenong',
          pickupAddress: '10 Steel Way, Dandenong VIC 3175',
          weightKg: 1200,
        },
        {
          email: 'sender@shipper.com.au', // duplicate of sender -> excluded
          name: 'Sender Own Site',
          pickupSuburb: 'Hallam',
          pickupAddress: '20 Sender Rd, Hallam VIC 3803',
        },
      ],
      jobId: 'job-3',
      jobRefCode: 'JOB-26-00099',
      jobTitle: 'Steel & Timber Multi-Pickup',
      amountIncGstCents: 185000,
      vehicleLabel: 'VIC-TRK1',
      driverName: 'Sam',
      pickupAt: new Date('2026-12-20T02:00:00.000Z'),
    });

    expect(res.notifiedPickupContacts).toBe(1);
    const pickupMail = sent.find((m) => m.to === 'warehouse@supplier.com.au');
    expect(pickupMail).toBeDefined();
    expect(pickupMail?.subject).toContain('pickup booked');
    expect(pickupMail?.html).toContain('Dandenong');
    expect(pickupMail?.html).toContain('1200 kg');
    expect(pickupMail?.html).not.toContain('1850.00');
    expect(pickupMail?.html).not.toContain('Geelong');
    expect(pickupMail?.html).not.toContain('End Customer');
  });

  it('notifyTripExceptionOpened still emails sender even if driver email fails SMTP', async () => {
    const { svc, sent } = makeService();
    jest.spyOn(svc, 'sendMail').mockImplementation(async (params) => {
      if (params.to === 'driver@carrier.com.au') {
        throw new Error('SMTP 421 rate limit');
      }
      sent.push({
        to: params.to,
        subject: params.subject,
        text: params.text,
        html: params.html,
      });
      return { skipped: false as const };
    });

    const res = await svc.notifyTripExceptionOpened({
      driverEmail: 'driver@carrier.com.au',
      carrierEmails: ['dispatch@carrier.com.au'],
      senderEmail: 'sender@shipper.com.au',
      receiverEmails: ['dock@receiver.com.au'],
      jobTitle: 'Pre-Trip Sick Call',
      jobId: 'job-5',
      jobRefCode: 'JOB-26-00105',
      kind: 'DRIVER_UNAVAILABLE',
      phase: 'PRE_TRIP',
      note: 'Driver sick',
      exceptionId: 'exc-pre-2',
    });

    expect(res.driver.skipped).toBe(true);
    expect(res.sender?.skipped).toBe(false);
    expect(sent.find((m) => m.to === 'sender@shipper.com.au')).toBeDefined();
    expect(sent.find((m) => m.to === 'dock@receiver.com.au')).toBeUndefined();
  });

  it('notifyTripApproachingPickup and notifyTripAtPickup send pickup-specific emails', async () => {
    const { svc, sent } = makeService();

    await svc.notifyTripApproachingPickup({
      pickupContactEmails: ['warehouse@supplier.com.au'],
      jobId: 'job-4',
      jobRefCode: 'JOB-26-00100',
      jobTitle: 'Warehouse Collection',
      pickupSuburb: 'Laverton',
      pickupAddress: '5 Dock Rd, Laverton VIC 3028',
      etaLabel: '~8 min',
      source: 'ETA_AUTO',
      driverName: 'Alex',
      vehicleRego: 'VIC-999',
    });

    await svc.notifyTripAtPickup({
      pickupContactEmails: ['warehouse@supplier.com.au'],
      jobId: 'job-4',
      jobRefCode: 'JOB-26-00100',
      jobTitle: 'Warehouse Collection',
      pickupSuburb: 'Laverton',
      pickupAddress: '5 Dock Rd, Laverton VIC 3028',
      driverName: 'Alex',
      vehicleRego: 'VIC-999',
    });

    expect(sent).toHaveLength(2);
    expect(sent[0].subject).toBe('CLOX — driver approaching pickup');
    expect(sent[0].html).toContain('~8 min');
    expect(sent[1].subject).toBe('CLOX — driver arrived at pickup site');
  });

  it('notifyTripExceptionContinued emails receiver with updated ETA and no internal note', async () => {
    const { svc, sent } = makeService();

    await svc.notifyTripExceptionContinued({
      driverEmail: 'driver@carrier.com.au',
      carrierEmails: ['dispatch@carrier.com.au'],
      senderEmail: 'sender@shipper.com.au',
      receiverEmails: ['dock@receiver.com.au', 'alt@receiver.com.au'],
      jobTitle: 'Melbourne to Sydney Pallets',
      jobId: 'job-1',
      jobRefCode: 'JOB-26-00042',
      note: 'Roadside tyre tech finished',
      etaNote: '45 minutes',
      exceptionId: 'exc-cont-1',
    });

    const recvMails = sent.filter(
      (m) => m.to === 'dock@receiver.com.au' || m.to === 'alt@receiver.com.au',
    );
    expect(recvMails).toHaveLength(2);
    expect(recvMails[0].subject).toBe('CLOX — delivery update: back on track');
    expect(recvMails[0].html).toContain('45 minutes');
    expect(recvMails[0].html).not.toContain('Roadside tyre tech finished');
    expect(recvMails[0].html).not.toContain('exc-cont-1');
    expect(recvMails[0].html).not.toContain('Sign in to CLOX');
  });

  it('notifyTripExceptionReleased emails receiver with rescheduling notice and no internal/Stripe details', async () => {
    const { svc, sent } = makeService();

    await svc.notifyTripExceptionReleased({
      driverEmail: 'driver@carrier.com.au',
      carrierEmails: ['dispatch@carrier.com.au'],
      senderEmail: 'sender@shipper.com.au',
      receiverEmails: ['dock@receiver.com.au'],
      jobTitle: 'Adelaide Express',
      jobId: 'job-3',
      jobRefCode: 'JOB-26-00044',
      note: 'Carrier released (15% carrier discount)',
      exceptionId: 'exc-rel-1',
      phase: 'MID_TRIP',
    });

    const recv = sent.find((m) => m.to === 'dock@receiver.com.au');
    expect(recv).toBeDefined();
    expect(recv?.subject).toBe('CLOX — delivery update: being rescheduled');
    expect(recv?.html).not.toContain('15% carrier discount');
    expect(recv?.html).not.toContain('Stripe');
    expect(recv?.html).not.toContain('exc-rel-1');
    expect(recv?.html).not.toContain('Sign in to CLOX');
  });

  it('notifyTripExceptionReplacementRejected emails receiver with cancellation notice and no refund/commercial text', async () => {
    const { svc, sent } = makeService();

    await svc.notifyTripExceptionReplacementRejected({
      carrierEmails: ['dispatch@carrier.com.au'],
      senderEmail: 'sender@shipper.com.au',
      driverEmail: 'driver@carrier.com.au',
      receiverEmails: ['dock@receiver.com.au'],
      jobTitle: 'Perth Depot',
      jobId: 'job-4',
      jobRefCode: 'JOB-26-00045',
      note: 'Sender wants refund instead',
      exceptionId: 'exc-rej-1',
    });

    const recv = sent.find((m) => m.to === 'dock@receiver.com.au');
    expect(recv).toBeDefined();
    expect(recv?.subject).toBe('CLOX — delivery update: delivery cancelled');
    expect(recv?.html).not.toContain('refund');
    expect(recv?.html).not.toContain('exc-rej-1');
    expect(recv?.html).not.toContain('Open CLOX');
  });

  it('notifyPodFinalized sends to receiverEmail + receiverEmails and omits login CTA for receiver-only recipients', async () => {
    const { svc, sent } = makeService();

    const res = await svc.notifyPodFinalized({
      senderEmails: ['sender@shipper.com.au'],
      carrierEmails: ['dispatch@carrier.com.au'],
      receiverEmail: 'dock@receiver.com.au',
      receiverEmails: ['dock@receiver.com.au', 'alt@receiver.com.au'],
      jobId: 'job-5',
      jobRefCode: 'JOB-26-00046',
      jobTitle: 'Sydney Drop',
      dropSuburb: 'Alexandria',
      signerName: 'Jane Receiver',
    });

    expect(res.sentTo).toEqual(
      expect.arrayContaining([
        'sender@shipper.com.au',
        'dispatch@carrier.com.au',
        'dock@receiver.com.au',
        'alt@receiver.com.au',
      ]),
    );
    const senderMail = sent.find((m) => m.to === 'sender@shipper.com.au');
    const receiverMail = sent.find((m) => m.to === 'dock@receiver.com.au');
    const altMail = sent.find((m) => m.to === 'alt@receiver.com.au');
    expect(senderMail?.html).toContain('Sign in to CLOX');
    expect(receiverMail?.html).not.toContain('Sign in to CLOX');
    expect(altMail?.html).not.toContain('Sign in to CLOX');
  });

  it('notifyTripCompletionDocuments sends POD-only without login CTA to all multi-drop + alt receiver emails', async () => {
    const { svc, sent } = makeService();
    const pdf = Buffer.from('%PDF-1.4 mock');

    const res = await svc.notifyTripCompletionDocuments({
      senderEmails: ['sender@shipper.com.au'],
      carrierEmails: ['dispatch@carrier.com.au'],
      receiverEmail: 'dock1@receiver.com.au',
      receiverEmails: ['dock1@receiver.com.au', 'dock2@receiver.com.au', 'alt@receiver.com.au'],
      jobId: 'job-6',
      jobRefCode: 'JOB-26-00047',
      jobTitle: 'Multi-drop Run',
      totalIncGstCents: 110000,
      taxInvoice: { filename: 'invoice.pdf', content: pdf },
      runSheet: { filename: 'runsheet.pdf', content: pdf },
      pod: { filename: 'pod.pdf', content: pdf },
    });

    expect(res.byRole.receiver).toEqual([
      'dock1@receiver.com.au',
      'dock2@receiver.com.au',
      'alt@receiver.com.au',
    ]);
    const recvMail = sent.find((m) => m.to === 'dock2@receiver.com.au');
    expect(recvMail?.attachments?.map((a) => a.filename)).toEqual(['pod.pdf']);
    expect(recvMail?.html).not.toContain('Sign in to CLOX');
    expect(recvMail?.html).not.toContain('$1100.00');
    const senderMail = sent.find((m) => m.to === 'sender@shipper.com.au');
    expect(senderMail?.html).toContain('Sign in to CLOX');
  });
});
