import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AdminRole } from '@prisma/client';
import { StepUpGuard } from './step-up.guard';

describe('QA-SEC-05 StepUpGuard', () => {
  const secret = 'test-access-secret-must-be-at-least-32-chars!!';
  const jwt = new JwtService({});
  const makeConfig = (overrides: Record<string, unknown> = {}) => ({
    get: jest.fn((key: string) => {
      if (key in overrides) return overrides[key];
      if (key === 'JWT_ACCESS_SECRET') return secret;
      if (key === 'NODE_ENV') return 'production';
      if (key === 'STEP_UP_ENFORCED') return true;
      return undefined;
    }),
  });

  const makeCtx = (req: Record<string, unknown>) =>
    ({
      switchToHttp: () => ({
        getRequest: () => req,
      }),
    }) as never;

  const superPrincipal = {
    id: 'admin-1',
    email: 'super@clox.com.au',
    role: AdminRole.SUPER_ADMIN,
    kind: 'admin' as const,
    sessionId: 'sess-1',
    regionCodes: [],
    territoryCodes: [],
  };

  it('rejects missing principal with 401 and missing step-up header with 403 STEP_UP_REQUIRED', async () => {
    const guard = new StepUpGuard(jwt, makeConfig() as never);
    await expect(guard.canActivate(makeCtx({ headers: {} }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      guard.canActivate(makeCtx({ user: superPrincipal, headers: {} })),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('permits dryRun settlement cycle previews without step-up', async () => {
    const guard = new StepUpGuard(jwt, makeConfig() as never);
    await expect(
      guard.canActivate(
        makeCtx({
          user: superPrincipal,
          headers: {},
          originalUrl: '/v1/settlements/cycles/run',
          body: { dryRun: true },
        }),
      ),
    ).resolves.toBe(true);
  });

  it('validates session-bound single-use jti and blocks replay', async () => {
    const guard = new StepUpGuard(jwt, makeConfig() as never);
    const validToken = await jwt.signAsync(
      { sub: 'admin-1', kind: 'admin', typ: 'stepup', sid: 'sess-1', jti: 'jti-once-1' },
      { secret, expiresIn: '5m' },
    );

    // Wrong session rejected
    await expect(
      guard.canActivate(
        makeCtx({
          user: { ...superPrincipal, sessionId: 'sess-other' },
          headers: { 'x-step-up-token': validToken },
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // First valid call passes
    await expect(
      guard.canActivate(
        makeCtx({
          user: superPrincipal,
          headers: { 'x-step-up-token': validToken },
        }),
      ),
    ).resolves.toBe(true);

    // Replay of same single-use jti is blocked
    await expect(
      guard.canActivate(
        makeCtx({
          user: superPrincipal,
          headers: { 'x-step-up-token': validToken },
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
