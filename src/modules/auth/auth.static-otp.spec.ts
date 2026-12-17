import { UnauthorizedException } from '@nestjs/common';
import { AdminRole, AdminUserStatus, PlatformRole, UserStatus } from '@prisma/client';
import { AuthService } from './auth.service';

describe('AuthService static OTP allowlist (App Store / Play Store review)', () => {
  const jwt = {
    signAsync: jest.fn().mockResolvedValue('signed-jwt'),
    verifyAsync: jest.fn(),
  };
  const audit = { recordPlatform: jest.fn() };
  const notifications = {
    sendOtpEmail: jest.fn().mockResolvedValue({ skipped: false }),
  };

  function makeService(
    prisma: Record<string, unknown>,
    env: Record<string, unknown> = {},
  ) {
    const defaults: Record<string, unknown> = {
      NODE_ENV: 'production',
      OTP_TTL_MINUTES: 10,
      OTP_LENGTH: 6,
      EXPOSE_OTP_IN_RESPONSE: false,
      JWT_ACCESS_SECRET: 'a'.repeat(32),
      JWT_REFRESH_SECRET: 'b'.repeat(32),
      JWT_ACCESS_TTL: '15m',
      JWT_REFRESH_TTL: '7d',
      OTP_STATIC_EMAILS: 'driver.qa@yopmail.com, Reviewer2@Example.com ',
      OTP_STATIC_CODE: '123456',
      ...env,
    };
    const config = {
      get: jest.fn((key: string) => defaults[key]),
    };
    return new AuthService(
      prisma as never,
      jwt as never,
      config as never,
      audit as never,
      notifications as never,
    );
  }

  function makePrisma(overrides: Record<string, unknown> = {}) {
    return {
      isConnected: () => true,
      adminUser: { findUnique: jest.fn().mockResolvedValue(null) },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-drv-1',
          email: 'driver.qa@yopmail.com',
          role: PlatformRole.DRIVER,
          status: UserStatus.ACTIVE,
          name: 'QA Driver',
          phone: '+61400000003',
          locale: 'en',
          companyId: 'co-c',
        }),
      },
      otpChallenge: {
        create: jest.fn().mockResolvedValue({ id: 'ch-1' }),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      authSession: {
        create: jest.fn().mockResolvedValue({ id: 'sess-1' }),
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('requestOtp skips sending email and audits staticOtp=true for allowlisted driver', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma);

    const res = await svc.requestOtp({ email: 'driver.qa@yopmail.com' });
    expect(res.ok).toBe(true);
    expect(prisma.otpChallenge.create).toHaveBeenCalledTimes(1);
    expect(notifications.sendOtpEmail).not.toHaveBeenCalled();
    expect(audit.recordPlatform).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth.otp_requested',
        actorUserId: 'u-drv-1',
        metadata: expect.objectContaining({ staticOtp: true }),
      }),
    );
  });

  it('verifyOtp accepts configured static code (even without prior challenge) and rejects wrong code', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma);

    // Wrong code rejected
    await expect(
      svc.verifyOtp({ email: 'driver.qa@yopmail.com', code: '999999' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(audit.recordPlatform).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth.otp_failed',
        metadata: { reason: 'mismatch', staticOtp: true },
      }),
    );

    // Correct static code succeeds even though otpChallenge.findFirst returns null
    const tokens = await svc.verifyOtp({ email: 'driver.qa@yopmail.com', code: '123456' });
    expect(tokens.accessToken).toBe('signed-jwt');
    expect(audit.recordPlatform).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth.otp_verified',
        actorUserId: 'u-drv-1',
        metadata: expect.objectContaining({ staticOtp: true }),
      }),
    );
  });

  it('matches case-insensitively across comma-separated allowlist and ignores non-listed users', async () => {
    const prisma = makePrisma({
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-rev-2',
          email: 'reviewer2@example.com',
          role: PlatformRole.DRIVER,
          status: UserStatus.ACTIVE,
          name: 'Apple Reviewer',
          phone: null,
          locale: 'en',
          companyId: 'co-c',
        }),
      },
    });
    const svc = makeService(prisma);
    const tokens = await svc.verifyOtp({ email: 'REVIEWER2@example.com', code: '123456' });
    expect(tokens.accessToken).toBe('signed-jwt');

    // Non-listed user cannot use static code
    const otherPrisma = makePrisma({
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-other',
          email: 'real.driver@company.com.au',
          role: PlatformRole.DRIVER,
          status: UserStatus.ACTIVE,
          name: 'Real Driver',
          phone: null,
          locale: 'en',
          companyId: 'co-c',
        }),
      },
    });
    const otherSvc = makeService(otherPrisma);
    await expect(
      otherSvc.verifyOtp({ email: 'real.driver@company.com.au', code: '123456' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('NEVER applies static OTP to Admin accounts even if admin email is in OTP_STATIC_EMAILS', async () => {
    const prisma = makePrisma({
      adminUser: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'adm-1',
          email: 'cloxadmin@yopmail.com',
          role: AdminRole.SUPER_ADMIN,
          status: AdminUserStatus.ACTIVE,
          name: 'Super Admin',
          phone: null,
          locale: 'en',
          scopes: [],
        }),
      },
      user: { findUnique: jest.fn().mockResolvedValue(null) },
    });
    const svc = makeService(prisma, {
      OTP_STATIC_EMAILS: 'cloxadmin@yopmail.com,driver.qa@yopmail.com',
      OTP_STATIC_CODE: '123456',
    });

    await svc.requestOtp({ email: 'cloxadmin@yopmail.com' });
    expect(notifications.sendOtpEmail).toHaveBeenCalledTimes(1);

    await expect(
      svc.verifyOtp({ email: 'cloxadmin@yopmail.com', code: '123456' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('is completely disabled when OTP_STATIC_EMAILS or OTP_STATIC_CODE is empty', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma, {
      OTP_STATIC_EMAILS: 'driver.qa@yopmail.com',
      OTP_STATIC_CODE: '',
    });

    await svc.requestOtp({ email: 'driver.qa@yopmail.com' });
    expect(notifications.sendOtpEmail).toHaveBeenCalledTimes(1);

    await expect(
      svc.verifyOtp({ email: 'driver.qa@yopmail.com', code: '123456' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
