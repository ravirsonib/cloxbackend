import { BadRequestException, NotFoundException } from '@nestjs/common';
import { LeadStatus, LeadType } from '@prisma/client';
import {
  adminBulkLeadInviteSchema,
  adminCreateLeadSchema,
} from '../../shared/types';
import { NotificationsService } from '../notifications/notifications.service';
import { AdminService } from './admin.service';

describe('AdminService lead launch invites & manual test lead (corner cases)', () => {
  const audit = { record: jest.fn(), recordPlatform: jest.fn() };
  const notifications = {
    sendLeadLaunchInviteEmail: jest.fn(),
  };

  function makeService(prisma: Record<string, unknown>) {
    return new AdminService(prisma as never, audit as never, notifications as never);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    notifications.sendLeadLaunchInviteEmail.mockResolvedValue({
      skipped: false,
      ctaUrl: 'http://localhost:5174/register/sender?email=test%40example.com',
      subject: 'CLOX is now live — activate your Sender account',
    });
  });

  describe('Zod schemas', () => {
    it('adminCreateLeadSchema rejects invalid email and invalid type', () => {
      expect(
        adminCreateLeadSchema.safeParse({
          type: 'REGISTRY_SENDER',
          email: 'not-an-email',
        }).success,
      ).toBe(false);
      expect(
        adminCreateLeadSchema.safeParse({
          type: 'UNKNOWN_TYPE',
          email: 'ok@example.com',
        }).success,
      ).toBe(false);
      expect(
        adminCreateLeadSchema.safeParse({
          type: 'REGISTRY_CARRIER',
          email: 'carrier+test@example.com',
        }).success,
      ).toBe(true);
    });

    it('adminBulkLeadInviteSchema defaults includeAlreadyInvited=false and validates UUIDs', () => {
      const parsed = adminBulkLeadInviteSchema.parse({});
      expect(parsed.includeAlreadyInvited).toBe(false);
      expect(
        adminBulkLeadInviteSchema.safeParse({ leadIds: ['not-a-uuid'] }).success,
      ).toBe(false);
    });
  });

  describe('createAdminLead', () => {
    it('normalizes email/state, converts blank optional strings to null, and records audit', async () => {
      const created = {
        id: 'lead-1',
        type: LeadType.REGISTRY_SENDER,
        status: LeadStatus.NEW,
        email: 'test+1@example.com',
        companyName: null,
        source: 'admin-manual-test',
      };
      const prisma = {
        isConnected: () => true,
        lead: { create: jest.fn().mockResolvedValue(created) },
      };

      const res = await makeService(prisma).createAdminLead(
        {
          type: 'REGISTRY_SENDER',
          email: '  TEST+1@Example.com ',
          companyName: '   ',
          phone: '',
          state: 'nsw',
          territory: '  ',
        },
        'admin-1',
      );
      expect(res).toEqual(created);
      expect(prisma.lead.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            email: 'test+1@example.com',
            companyName: null,
            phone: null,
            state: 'NSW',
            territory: null,
            source: 'admin-manual-test',
            status: 'NEW',
          }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'lead.created', leadId: 'lead-1', actorId: 'admin-1' }),
      );
    });
  });

  describe('sendLeadLaunchInvite', () => {
    it('sends email, updates NEW → INVITED, and audits', async () => {
      const lead = {
        id: 'lead-1',
        type: LeadType.REGISTRY_SENDER,
        status: LeadStatus.NEW,
        email: 'test@example.com',
        companyName: 'Test Co',
        state: 'VIC',
        territory: 'Melbourne',
      };
      const prisma = {
        isConnected: () => true,
        lead: {
          findUnique: jest.fn().mockResolvedValue(lead),
          update: jest.fn().mockResolvedValue({ ...lead, status: LeadStatus.INVITED }),
        },
      };

      const res = await makeService(prisma).sendLeadLaunchInvite('lead-1', 'admin-1');
      expect(res.status).toBe('INVITED');
      expect(res.emailSkipped).toBe(false);
      expect(prisma.lead.update).toHaveBeenCalledWith({
        where: { id: 'lead-1' },
        data: { status: 'INVITED' },
      });
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'lead.launch_invite_sent', leadId: 'lead-1' }),
      );
    });

    it('preserves ONBOARDED and PROVISIONED status and avoids redundant update on resend', async () => {
      for (const status of [LeadStatus.ONBOARDED, LeadStatus.PROVISIONED, LeadStatus.INVITED]) {
        const prisma = {
          isConnected: () => true,
          lead: {
            findUnique: jest.fn().mockResolvedValue({
              id: `lead-${status}`,
              type: LeadType.REGISTRY_CARRIER,
              status,
              email: 'carrier@example.com',
              companyName: 'Carrier Co',
              state: 'VIC',
              territory: null,
            }),
            update: jest.fn(),
          },
        };
        const res = await makeService(prisma).sendLeadLaunchInvite(`lead-${status}`, 'admin-1');
        expect(res.status).toBe(status);
        expect(prisma.lead.update).not.toHaveBeenCalled();
      }
    });

    it('rejects REJECTED and DUPLICATE leads and 404s when missing', async () => {
      const prismaMissing = {
        isConnected: () => true,
        lead: { findUnique: jest.fn().mockResolvedValue(null) },
      };
      await expect(
        makeService(prismaMissing).sendLeadLaunchInvite('missing', 'admin-1'),
      ).rejects.toBeInstanceOf(NotFoundException);

      for (const badStatus of [LeadStatus.REJECTED, LeadStatus.DUPLICATE]) {
        const prismaBad = {
          isConnected: () => true,
          lead: {
            findUnique: jest.fn().mockResolvedValue({
              id: 'lead-bad',
              type: LeadType.REGISTRY_CARRIER,
              status: badStatus,
              email: 'no@example.com',
            }),
          },
        };
        await expect(
          makeService(prismaBad).sendLeadLaunchInvite('lead-bad', 'admin-1'),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
    });

    it('surfaces emailSkipped=true when SMTP is unconfigured', async () => {
      notifications.sendLeadLaunchInviteEmail.mockResolvedValueOnce({
        skipped: true,
        ctaUrl: 'http://localhost:5174/register/sender?email=a%40b.com',
        subject: 'CLOX is now live — activate your Sender account',
      });
      const prisma = {
        isConnected: () => true,
        lead: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'lead-smtp',
            type: LeadType.REGISTRY_SENDER,
            status: LeadStatus.NEW,
            email: 'a@b.com',
          }),
          update: jest.fn().mockResolvedValue({}),
        },
      };

      const res = await makeService(prisma).sendLeadLaunchInvite('lead-smtp', 'admin-1');
      expect(res.emailSkipped).toBe(true);
    });
  });

  describe('sendBulkLeadLaunchInvites', () => {
    it('handles empty candidate list cleanly', async () => {
      const prisma = {
        isConnected: () => true,
        lead: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const res = await makeService(prisma).sendBulkLeadLaunchInvites(
        { includeAlreadyInvited: false },
        'admin-1',
      );
      expect(res).toEqual({
        totalMatched: 0,
        eligible: 0,
        sent: 0,
        skipped: 0,
        failed: 0,
        emailSkippedCount: 0,
        errors: [],
      });
    });

    it('respects includeAlreadyInvited=true while still skipping terminal statuses', async () => {
      const candidates = [
        { id: 'l1', type: LeadType.REGISTRY_SENDER, status: LeadStatus.NEW, email: 'a@example.com' },
        { id: 'l2', type: LeadType.REGISTRY_CARRIER, status: LeadStatus.INVITED, email: 'b@example.com' },
        { id: 'l3', type: LeadType.REGISTRY_SENDER, status: LeadStatus.ONBOARDED, email: 'c@example.com' },
        { id: 'l4', type: LeadType.EOI_LOCAL_BDE, status: LeadStatus.PROVISIONED, email: 'd@example.com' },
        { id: 'l5', type: LeadType.INVESTOR, status: LeadStatus.REJECTED, email: 'e@example.com' },
        { id: 'l6', type: LeadType.INVESTOR, status: LeadStatus.DUPLICATE, email: 'f@example.com' },
      ];
      const byId = new Map(candidates.map((c) => [c.id, c]));
      const prisma = {
        isConnected: () => true,
        lead: {
          findMany: jest.fn().mockResolvedValue(candidates),
          findUnique: jest.fn(({ where }: { where: { id: string } }) =>
            Promise.resolve(byId.get(where.id) ?? null),
          ),
          update: jest.fn().mockResolvedValue({}),
        },
      };

      const res = await makeService(prisma).sendBulkLeadLaunchInvites(
        { includeAlreadyInvited: true },
        'admin-1',
      );
      expect(res.totalMatched).toBe(6);
      expect(res.eligible).toBe(2); // NEW + INVITED
      expect(res.sent).toBe(2);
      expect(res.skipped).toBe(4); // ONBOARDED, PROVISIONED, REJECTED, DUPLICATE
      expect(res.failed).toBe(0);
    });

    it('isolates per-lead SMTP errors across multiple batches (>5 leads)', async () => {
      const candidates = Array.from({ length: 7 }, (_, i) => ({
        id: `l-${i + 1}`,
        type: LeadType.REGISTRY_SENDER,
        status: LeadStatus.NEW,
        email: `lead${i + 1}@example.com`,
      }));
      const byId = new Map(candidates.map((c) => [c.id, c]));
      notifications.sendLeadLaunchInviteEmail.mockImplementation(
        async (params: { to: string }) => {
          if (params.to === 'lead3@example.com') {
            throw new Error('SMTP 550 mailbox unavailable');
          }
          return {
            skipped: false,
            ctaUrl: `http://localhost:5174/register/sender?email=${encodeURIComponent(params.to)}`,
            subject: 'CLOX is now live — activate your Sender account',
          };
        },
      );

      const prisma = {
        isConnected: () => true,
        lead: {
          findMany: jest.fn().mockResolvedValue(candidates),
          findUnique: jest.fn(({ where }: { where: { id: string } }) =>
            Promise.resolve(byId.get(where.id) ?? null),
          ),
          update: jest.fn().mockResolvedValue({}),
        },
      };

      const res = await makeService(prisma).sendBulkLeadLaunchInvites(
        { type: 'REGISTRY_SENDER', includeAlreadyInvited: false },
        'admin-1',
      );
      expect(res.totalMatched).toBe(7);
      expect(res.eligible).toBe(7);
      expect(res.sent).toBe(6);
      expect(res.failed).toBe(1);
      expect(res.errors).toEqual([
        {
          leadId: 'l-3',
          email: 'lead3@example.com',
          error: 'SMTP 550 mailbox unavailable',
        },
      ]);
    });
  });

  describe('NotificationsService.sendLeadLaunchInviteEmail templates', () => {
    function makeNotificationsService(env: Record<string, string | undefined> = {}) {
      const config = {
        get: jest.fn((key: string) => env[key]),
      };
      const svc = new NotificationsService(config as never);
      const sendMailSpy = jest
        .spyOn(svc, 'sendMail')
        .mockResolvedValue({ skipped: false });
      return { svc, sendMailSpy };
    }

    it('generates URL-encoded prefill links for REGISTRY_SENDER and REGISTRY_CARRIER', async () => {
      const { svc, sendMailSpy } = makeNotificationsService({
        ADMIN_APP_URL: 'https://app.clox.com.au/',
        PUBLIC_SITE_URL: 'https://clox.com.au/',
      });

      const senderRes = await svc.sendLeadLaunchInviteEmail({
        to: ' Ops+Test@Example.com ',
        leadType: 'REGISTRY_SENDER',
        companyName: 'A & B <Logistics>',
        state: 'VIC',
        territory: 'Melbourne',
      });
      expect(senderRes.ctaUrl).toBe(
        'https://app.clox.com.au/register/sender?email=ops%2Btest%40example.com',
      );
      expect(sendMailSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'ops+test@example.com',
          subject: 'CLOX is now live — activate your Sender account',
        }),
      );
      // Verify HTML escaping of company name
      const senderHtml = sendMailSpy.mock.calls[0][0].html ?? '';
      expect(senderHtml).toContain('A &amp; B &lt;Logistics&gt;');
      expect(senderHtml).not.toContain('<Logistics>');

      const carrierRes = await svc.sendLeadLaunchInviteEmail({
        to: 'fleet@haulage.com.au',
        leadType: 'REGISTRY_CARRIER',
        companyName: null,
        state: null,
        territory: null,
      });
      expect(carrierRes.ctaUrl).toBe(
        'https://app.clox.com.au/register/carrier?email=fleet%40haulage.com.au',
      );
      const carrierText = sendMailSpy.mock.calls[1][0].text;
      expect(carrierText).toContain('Hi there,');
      expect(carrierText).not.toContain('null');
    });

    it('generates partner EOI and investor templates with exploreCta fallback', async () => {
      const { svc, sendMailSpy } = makeNotificationsService({
        ADMIN_APP_URL: 'http://localhost:5174',
        PUBLIC_SITE_URL: undefined,
      });

      const stateRes = await svc.sendLeadLaunchInviteEmail({
        to: 'state@partner.com',
        leadType: 'EOI_STATE_MASTER',
        state: 'NSW',
      });
      expect(stateRes.subject).toContain('State Master Admin');
      expect(stateRes.ctaUrl).toBe('http://localhost:5174/login');

      const localRes = await svc.sendLeadLaunchInviteEmail({
        to: 'bde@partner.com',
        leadType: 'EOI_LOCAL_BDE',
        state: 'VIC',
        territory: 'Geelong',
      });
      expect(localRes.subject).toContain('Local BDE Partner');

      const invRes = await svc.sendLeadLaunchInviteEmail({
        to: 'vc@fund.com',
        leadType: 'INVESTOR',
        companyName: 'Apex Ventures',
      });
      expect(invRes.subject).toContain('Pre-Launch Milestone Update');
      expect(sendMailSpy).toHaveBeenCalledTimes(3);
    });
  });
});
