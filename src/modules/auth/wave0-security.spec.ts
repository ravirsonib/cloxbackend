import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { AuthPrincipalType, PlatformRole, UserStatus } from '@prisma/client';
import { AppRole } from '../../shared/types';
import { hashValue } from '../../common/utils/crypto';
import { AuthService } from './auth.service';
import { ComplianceService } from '../compliance/compliance.service';
import { StripeService } from '../payments/stripe.service';

describe('Wave 0 Security & Hardening Regression Suite', () => {
  describe('QA-SEC-01: Cross-tenant ABR verify IDOR', () => {
    it('blocks TRANSPORT_COMPANY from verifying a competitor companyId', async () => {
      const abr = {
        lookupAbn: jest.fn(),
        verifyAndRecordCompanyAbn: jest.fn(),
      };
      const prisma = {
        isConnected: () => true,
        company: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'victim-co',
            abn: '51824753556',
            homeRegion: { code: 'VIC' },
          }),
        },
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'attacker-user',
            companyId: 'attacker-co',
          }),
        },
      };
      const svc = new ComplianceService(
        prisma as never,
        {} as never,
        { assertRegionAccess: jest.fn() } as never,
        { assertLocalOwnsCompany: jest.fn() } as never,
        abr as never,
        {} as never,
        {} as never,
      );

      await expect(
        svc.verifyCompanyAbn(
          {
            id: 'attacker-user',
            email: 'attacker@carrier.com.au',
            role: AppRole.TRANSPORT_COMPANY,
            kind: 'user',
            regionCodes: [],
            territoryCodes: [],
          },
          { abn: '51824753556', companyId: 'victim-co' },
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(abr.verifyAndRecordCompanyAbn).not.toHaveBeenCalled();
    });

    it('blocks TRANSPORT_COMPANY from overwriting own company with a different ABN', async () => {
      const abr = {
        lookupAbn: jest.fn(),
        verifyAndRecordCompanyAbn: jest.fn(),
      };
      const prisma = {
        isConnected: () => true,
        company: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'own-co',
            abn: '51824753556',
            homeRegion: { code: 'VIC' },
          }),
        },
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'own-user',
            companyId: 'own-co',
          }),
        },
      };
      const svc = new ComplianceService(
        prisma as never,
        {} as never,
        { assertRegionAccess: jest.fn() } as never,
        { assertLocalOwnsCompany: jest.fn() } as never,
        abr as never,
        {} as never,
        {} as never,
      );

      await expect(
        svc.verifyCompanyAbn(
          {
            id: 'own-user',
            email: 'owner@carrier.com.au',
            role: AppRole.TRANSPORT_COMPANY,
            kind: 'user',
            regionCodes: [],
            territoryCodes: [],
          },
          { abn: '11111111111', companyId: 'own-co' },
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(abr.verifyAndRecordCompanyAbn).not.toHaveBeenCalled();
    });
  });

  describe('QA-SEC-02: Auth refresh privilege escalation & atomic rotation', () => {
    it('does NOT escalate a USER session to ADMIN when email collides with AdminUser', async () => {
      const token = 'refresh.user.token';
      const prisma = {
        isConnected: () => true,
        adminUser: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'adm-1',
            email: 'shared@clox.com.au',
            role: 'SUPER_ADMIN',
            status: 'ACTIVE',
            active: true,
            scopes: [],
          }),
        },
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'usr-1',
            email: 'shared@clox.com.au',
            name: 'Sender User',
            role: PlatformRole.SENDER,
            status: UserStatus.ACTIVE,
            locale: 'en',
          }),
        },
        authSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'sess-1',
            familyId: 'fam-1',
            revokedAt: null,
            expiresAt: new Date('2099-01-01T00:00:00.000Z'),
            refreshTokenHash: hashValue(token),
            principalType: AuthPrincipalType.USER,
            userId: 'usr-1',
            adminUserId: null,
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          create: jest.fn().mockResolvedValue({ id: 'sess-2' }),
        },
      };
      const jwt = {
        verifyAsync: jest.fn().mockResolvedValue({
          sub: 'usr-1',
          email: 'shared@clox.com.au',
          role: 'SENDER',
          typ: 'refresh',
          kind: 'user',
          sid: 'sess-1',
        }),
        signAsync: jest.fn().mockResolvedValue('new-jwt'),
      };
      const config = {
        get: (key: string) =>
          ({
            JWT_REFRESH_SECRET: 'b'.repeat(32),
            JWT_ACCESS_SECRET: 'a'.repeat(32),
            JWT_ACCESS_TTL: '15m',
            JWT_REFRESH_TTL: '7d',
          })[key],
      };

      const svc = new AuthService(
        prisma as never,
        jwt as never,
        config as never,
        { recordPlatform: jest.fn() } as never,
        {} as never,
      );

      const res = await svc.refresh({ refreshToken: token });
      expect(res.principal.kind).toBe('user');
      expect(res.principal.role).toBe(PlatformRole.SENDER);
      expect(res.admin).toBeUndefined();
      expect(prisma.adminUser.findUnique).not.toHaveBeenCalled();
    });

    it('revokes entire session family on concurrent refresh race (count !== 1)', async () => {
      const token = 'refresh.race.token';
      const prisma = {
        isConnected: () => true,
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'usr-1',
            email: 'sender@clox.com.au',
            name: 'Sender',
            role: PlatformRole.SENDER,
            status: UserStatus.ACTIVE,
            locale: 'en',
          }),
        },
        authSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'sess-1',
            familyId: 'fam-race',
            revokedAt: null,
            expiresAt: new Date('2099-01-01T00:00:00.000Z'),
            refreshTokenHash: hashValue(token),
            principalType: AuthPrincipalType.USER,
            userId: 'usr-1',
            adminUserId: null,
          }),
          updateMany: jest
            .fn()
            .mockResolvedValueOnce({ count: 0 })
            .mockResolvedValueOnce({ count: 2 }),
        },
      };
      const jwt = {
        verifyAsync: jest.fn().mockResolvedValue({
          sub: 'usr-1',
          email: 'sender@clox.com.au',
          role: 'SENDER',
          typ: 'refresh',
          kind: 'user',
          sid: 'sess-1',
        }),
      };
      const config = {
        get: (key: string) => (key === 'JWT_REFRESH_SECRET' ? 'b'.repeat(32) : undefined),
      };

      const svc = new AuthService(
        prisma as never,
        jwt as never,
        config as never,
        { recordPlatform: jest.fn() } as never,
        {} as never,
      );

      await expect(svc.refresh({ refreshToken: token })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(prisma.authSession.updateMany).toHaveBeenNthCalledWith(2, {
        where: { familyId: 'fam-race', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });
  });

  describe('QA-FIN-07: StripeService never uses mock mode in production', () => {
    it('returns isMockMode() === false in production even if STRIPE_MOCK=true', () => {
      const config = {
        get: (key: string) =>
          ({
            NODE_ENV: 'production',
            STRIPE_MOCK: true,
            STRIPE_SECRET_KEY: undefined,
          })[key],
      };
      const stripe = new StripeService(config as never);
      expect(stripe.isMockMode()).toBe(false);
    });
  });
});
