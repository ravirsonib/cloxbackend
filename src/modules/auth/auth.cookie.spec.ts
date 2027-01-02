import { UnauthorizedException } from '@nestjs/common';
import {
  buildClearRefreshCookieHeader,
  buildRefreshCookieHeader,
  parseCookieHeader,
  parseTtlToSeconds,
  REFRESH_COOKIE_NAME,
} from '../../common/utils/cookies';
import { AuthController } from './auth.controller';

describe('QA-SEC-04 HttpOnly refresh cookie hardening', () => {
  it('parses Cookie headers and TTL strings safely', () => {
    expect(parseCookieHeader('foo=bar; clox_refresh=tok%2B123; theme=dark')).toEqual({
      foo: 'bar',
      clox_refresh: 'tok+123',
      theme: 'dark',
    });
    expect(parseTtlToSeconds('7d')).toBe(7 * 86_400);
    expect(parseTtlToSeconds('15m')).toBe(900);
    expect(parseTtlToSeconds('invalid', 120)).toBe(120);
  });

  it('builds HttpOnly Secure SameSite=Lax cookie headers and clear headers', () => {
    const header = buildRefreshCookieHeader('jwt.refresh.token', {
      maxAgeSec: 604800,
      secure: true,
      path: '/v1/auth',
      domain: '.clox.com.au',
    });
    expect(header).toContain(`${REFRESH_COOKIE_NAME}=jwt.refresh.token`);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('Secure');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Domain=.clox.com.au');

    const cleared = buildClearRefreshCookieHeader({ secure: true, path: '/v1/auth' });
    expect(cleared).toContain('Max-Age=0');
    expect(cleared).toContain('HttpOnly');
  });

  it('AuthController sets HttpOnly cookie and strips refreshToken for clox-admin while preserving mobile JSON', async () => {
    const issued = {
      accessToken: 'access-jwt-1',
      refreshToken: 'refresh-jwt-12345678901234567890',
      expiresIn: '15m',
      sessionId: '11111111-1111-4111-8111-111111111111',
    };
    const authService = {
      verifyOtp: jest.fn().mockResolvedValue(issued),
      refresh: jest.fn().mockResolvedValue(issued),
      logout: jest.fn().mockResolvedValue({ ok: true }),
    };
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'NODE_ENV') return 'production';
        if (key === 'API_PREFIX') return 'v1';
        if (key === 'JWT_REFRESH_TTL') return '7d';
        if (key === 'COOKIE_DOMAIN') return '.clox.com.au';
        return undefined;
      }),
    };
    const ctrl = new AuthController(authService as never, config as never);

    const webRes = { setHeader: jest.fn() };
    const webOut = await ctrl.verifyOtp({} as never, 'ua', '1.2.3.4', webRes as never, 'clox-admin');
    expect(webOut.refreshToken).toBe('');
    expect(webRes.setHeader).toHaveBeenCalledWith(
      'Set-Cookie',
      expect.stringContaining('clox_refresh=refresh-jwt-12345678901234567890'),
    );

    const mobileRes = { setHeader: jest.fn() };
    const mobileOut = await ctrl.verifyOtp({} as never, 'ua', '1.2.3.4', mobileRes as never, 'clox-mobile');
    expect(mobileOut.refreshToken).toBe(issued.refreshToken);

    const refreshRes = { setHeader: jest.fn() };
    const reqWithCookie = {
      headers: { cookie: `clox_refresh=${issued.refreshToken}` },
    };
    await ctrl.refresh({}, reqWithCookie as never, refreshRes as never, 'clox-admin');
    expect(authService.refresh).toHaveBeenCalledWith({ refreshToken: issued.refreshToken });

    await expect(
      ctrl.refresh({}, { headers: {} } as never, refreshRes as never, 'clox-admin'),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    const logoutRes = { setHeader: jest.fn() };
    await ctrl.logout({ id: 'u1' } as never, { allDevices: false }, logoutRes as never);
    expect(logoutRes.setHeader).toHaveBeenCalledWith(
      'Set-Cookie',
      expect.stringContaining('Max-Age=0'),
    );
  });
});
