import { validateEnv } from './env.validation';

describe('validateEnv (M0-3)', () => {
  const base = {
    DATABASE_URL: 'postgresql://clox:clox@localhost:5432/clox_prelaunch',
    JWT_ACCESS_SECRET: 'x'.repeat(32),
    JWT_REFRESH_SECRET: 'y'.repeat(32),
  };

  it('accepts valid minimal config', () => {
    const env = validateEnv(base);
    expect(env.DATABASE_URL).toContain('postgresql');
    expect(env.EXPOSE_OTP_IN_RESPONSE).toBe(false);
  });

  it('rejects missing DATABASE_URL', () => {
    expect(() => validateEnv({ ...base, DATABASE_URL: '' })).toThrow(/Invalid environment/);
  });

  it('rejects short JWT secrets', () => {
    expect(() =>
      validateEnv({ ...base, JWT_ACCESS_SECRET: 'too-short' }),
    ).toThrow(/Invalid environment/);
  });

  it('parses STRIPE_MOCK string true', () => {
    const env = validateEnv({ ...base, STRIPE_MOCK: 'true' });
    expect(env.STRIPE_MOCK).toBe(true);
  });

  it('defaults GEOFENCE_FREE_WAIT_SECONDS to 0 and has no yopmail seed default (QA-FIN-07 / QA-SEC-03)', () => {
    const env = validateEnv(base);
    expect(env.GEOFENCE_FREE_WAIT_SECONDS).toBe(0);
    expect(env.SEED_SUPER_ADMIN_EMAIL).toBeUndefined();
  });

  it('rejects unsafe flags in production (QA-FIN-07 / QA-SEC-03)', () => {
    const prodBase = {
      ...base,
      NODE_ENV: 'production',
      STRIPE_SECRET_KEY: 'sk_live_test123',
      STRIPE_WEBHOOK_SECRET: 'whsec_test123',
    };

    expect(validateEnv(prodBase).NODE_ENV).toBe('production');
    expect(() => validateEnv({ ...prodBase, STRIPE_MOCK: 'true' })).toThrow(/STRIPE_MOCK/);
    expect(() => validateEnv({ ...prodBase, STRIPE_SECRET_KEY: '' })).toThrow(/STRIPE_SECRET_KEY/);
    expect(() => validateEnv({ ...prodBase, STRIPE_WEBHOOK_SECRET: '' })).toThrow(/STRIPE_WEBHOOK_SECRET/);
    expect(() => validateEnv({ ...prodBase, EXPOSE_OTP_IN_RESPONSE: 'true' })).toThrow(
      /EXPOSE_OTP_IN_RESPONSE/,
    );
    expect(() => validateEnv({ ...prodBase, PUSH_MOCK: 'true' })).toThrow(/PUSH_MOCK/);
    expect(() =>
      validateEnv({ ...prodBase, SEED_SUPER_ADMIN_EMAIL: 'cloxadmin@yopmail.com' }),
    ).toThrow(/yopmail/);
    expect(
      validateEnv({
        ...prodBase,
        SEED_SUPER_ADMIN_EMAIL: 'cloxadmin@yopmail.com',
        ALLOW_DISPOSABLE_ADMIN_EMAIL: 'true',
      }).ALLOW_DISPOSABLE_ADMIN_EMAIL,
    ).toBe(true);
  });
});
