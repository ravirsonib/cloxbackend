import { z } from 'zod';

const booleanFromString = z
  .union([z.boolean(), z.string()])
  .transform((value) => {
    if (typeof value === 'boolean') {
      return value;
    }
    return ['true', '1', 'yes'].includes(value.toLowerCase());
  });

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  API_PREFIX: z.string().default('v1'),
  CORS_ORIGINS: z.string().default('http://localhost:5173,http://localhost:5174'),
  /** Admin/verification UI base URL for driver invite links + email CTAs (login/onboarding). */
  ADMIN_APP_URL: z.string().url().default('http://localhost:5174'),
  /**
   * Public marketing site for “Explore CLOX” email CTAs / footer.
   * Optional — when unset, emails fall back to ADMIN_APP_URL login.
   */
  PUBLIC_SITE_URL: z.string().url().optional(),
  /** Driver invite token TTL hours. */
  DRIVER_INVITE_TTL_HOURS: z.coerce.number().int().positive().default(168),
  DATABASE_URL: z.string().min(1),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('7d'),
  /** Optional cookie domain for sibling subdomains (e.g. ".clox.com.au"). Leave empty for host-only. */
  COOKIE_DOMAIN: z.string().trim().optional().or(z.literal('')),
  /** Enforce X-Step-Up-Token OTP guard on sensitive admin financial/governance actions (default true). */
  STEP_UP_ENFORCED: booleanFromString.default(true),
  /** Optional Redis URL for multi-pod Socket.IO adapter / distributed coordination. */
  REDIS_URL: z.string().trim().optional().or(z.literal('')),
  OTP_TTL_MINUTES: z.coerce.number().int().positive().default(10),
  OTP_LENGTH: z.coerce.number().int().min(4).max(8).default(6),
  /**
   * Optional comma-separated list of non-admin user emails (e.g. App Store / Play Store review accounts)
   * permitted to log in with OTP_STATIC_CODE. Leave empty to disable.
   */
  OTP_STATIC_EMAILS: z.string().optional(),
  /** Fixed OTP code used only for emails listed in OTP_STATIC_EMAILS. Leave empty to disable. */
  OTP_STATIC_CODE: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, 'OTP_STATIC_CODE must be 4–8 digits')
    .optional()
    .or(z.literal('')),
  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: booleanFromString.default(false),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().optional(),
  NOTIFY_EMAIL: z.string().email().optional(),
  INVEST_NOTIFY_EMAIL: z.string().email().optional(),
  ENABLE_OPENAPI: booleanFromString.default(false),
  /** TEMP testing: include OTP in API response and show on admin login. Forbidden in production. */
  EXPOSE_OTP_IN_RESPONSE: booleanFromString.default(false),
  /** Explicit Super Admin seed email (never default to a public disposable inbox). */
  SEED_SUPER_ADMIN_EMAIL: z.string().email().optional(),
  /** Staging/QA only: allow @yopmail.com on SEED_SUPER_ADMIN_EMAIL when NODE_ENV=production. */
  ALLOW_DISPOSABLE_ADMIN_EMAIL: booleanFromString.default(false),
  SEED_SUPER_ADMIN_NAME: z.string().default('CLOX Super Admin'),
  THROTTLE_TTL_MS: z.coerce.number().int().positive().default(60_000),
  THROTTLE_LIMIT: z.coerce.number().int().positive().default(10),
  /** Global authenticated/API rate-limit ceiling per THROTTLE_TTL_MS window (APP_GUARD). */
  THROTTLE_GLOBAL_LIMIT: z.coerce.number().int().positive().default(120),
  /** Local filesystem root for Phase 1 doc uploads (no S3 required yet). */
  STORAGE_LOCAL_DIR: z.string().default('.data/uploads'),
  /** Optional free ABR GUID — assist Ops only, never auto-approve. */
  ABR_GUID: z.string().optional(),
  /** Expiry watchdog interval ms (default 1h). Set 0 to disable. */
  COMPLIANCE_WATCHDOG_MS: z.coerce.number().int().nonnegative().default(3_600_000),
  /**
   * Fleet+ SaaS billing kill-switch.
   * false (default) = all carriers get Fleet+ free (no trial/paywall).
   * true = trial + subscription entitlements enforced.
   */
  FLEET_PLUS_BILLING_ENABLED: booleanFromString.default(false),
  /** Settlement cycle automated watchdog interval ms (default 1h). Set 0 to disable. */
  SETTLEMENT_WATCHDOG_MS: z.coerce.number().int().nonnegative().default(3_600_000),
  /**
   * Pre-trip exception auto-escalate after this many ms without carrier action (default 5 min).
   * Set 0 to disable auto-escalate.
   */
  EXCEPTION_ESCALATION_MS: z.coerce.number().int().nonnegative().default(300_000),
  /** How often to scan for pre-trip escalation (default 60s). Set 0 to disable the timer. */
  EXCEPTION_WATCHDOG_MS: z.coerce.number().int().nonnegative().default(60_000),
  /** Stripe secret — optional in local; when missing, payment uses mock mode. */
  STRIPE_SECRET_KEY: z.string().optional(),
  /** Force mock Stripe even if key present (local QA). */
  STRIPE_MOCK: booleanFromString.default(false),
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  /** Webhook signing secret (whsec_…) — required for live/test webhook verify when not mock. */
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /**
   * Days to hold carrier share after trip complete before Stripe Transfer (spec default 7).
   * Set 0 in local/test to disburse immediately on trip complete.
   */
  STRIPE_CARRIER_CLEARING_DAYS: z.coerce.number().int().nonnegative().default(7),
  /** M9 geofence radius meters (default 200). */
  GEOFENCE_RADIUS_METERS: z.coerce.number().positive().default(200),
  /** M9 DEV: override free-wait to N seconds for demo (0 = use policy minutes; default 0 for prod safety). */
  GEOFENCE_FREE_WAIT_SECONDS: z.coerce.number().int().nonnegative().default(0),
  /**
   * M10 Phase E — auto “approaching” when haversine ETA (min) is in [MIN, MAX].
   * Set MAX to 0 to disable auto ETA notify.
   */
  APPROACHING_ETA_MIN_MINUTES: z.coerce.number().nonnegative().default(15),
  APPROACHING_ETA_MAX_MINUTES: z.coerce.number().nonnegative().default(30),
  /** Assumed average road speed for haversine ETA (km/h). */
  APPROACHING_ETA_SPEED_KMH: z.coerce.number().positive().default(40),
  /** Valhalla routing engine base URL (e.g. http://localhost:8002). */
  VALHALLA_BASE_URL: z.string().default('http://localhost:8002'),
  /** Valhalla client timeout in milliseconds. */
  VALHALLA_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  /** Valhalla costing profile (truck for heavy commercial vehicles). */
  VALHALLA_COSTING: z.enum(['auto', 'truck', 'bicycle', 'pedestrian', 'motorcycle']).default('truck'),
  /** Route deviation threshold in meters before alerting. */
  ROUTE_DEVIATION_THRESHOLD_METERS: z.coerce.number().positive().default(500),
  /** Enable mobile push notification delivery. */
  PUSH_ENABLED: booleanFromString.default(true),
  /** Force mock push provider even when Firebase credentials are set (local QA). */
  PUSH_MOCK: booleanFromString.default(false),
  /** Firebase Cloud Messaging (HTTP v1) service account credentials. */
  FIREBASE_PROJECT_ID: z.string().optional(),
  FIREBASE_CLIENT_EMAIL: z.string().optional(),
  FIREBASE_PRIVATE_KEY: z.string().optional(),
  /** Optional raw or base64-encoded Firebase service account JSON. */
  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  /** Push outbox worker poll interval ms (default 5s). Set 0 to disable polling timer. */
  PUSH_WORKER_INTERVAL_MS: z.coerce.number().int().nonnegative().default(5_000),
  /** Max retry attempts per push delivery before marking FAILED. */
  PUSH_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(4),
  /** Pre-trip pickup reminder watchdog interval ms (default 5 min). Set 0 to disable. */
  TRIP_REMINDER_WATCHDOG_MS: z.coerce.number().int().nonnegative().default(300_000),
}).superRefine((env, ctx) => {
  if (env.NODE_ENV !== 'production') {
    return;
  }
  if (env.STRIPE_MOCK) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['STRIPE_MOCK'],
      message: 'STRIPE_MOCK must be false in production',
    });
  }
  if (!env.STRIPE_SECRET_KEY || env.STRIPE_SECRET_KEY.trim().length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['STRIPE_SECRET_KEY'],
      message: 'STRIPE_SECRET_KEY is required in production',
    });
  }
  if (!env.STRIPE_WEBHOOK_SECRET || env.STRIPE_WEBHOOK_SECRET.trim().length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['STRIPE_WEBHOOK_SECRET'],
      message: 'STRIPE_WEBHOOK_SECRET is required in production',
    });
  }
  if (env.EXPOSE_OTP_IN_RESPONSE) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['EXPOSE_OTP_IN_RESPONSE'],
      message: 'EXPOSE_OTP_IN_RESPONSE must be false in production',
    });
  }
  if (env.PUSH_MOCK) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['PUSH_MOCK'],
      message: 'PUSH_MOCK must be false in production',
    });
  }
  if (
    !env.ALLOW_DISPOSABLE_ADMIN_EMAIL &&
    env.SEED_SUPER_ADMIN_EMAIL?.toLowerCase().endsWith('@yopmail.com')
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['SEED_SUPER_ADMIN_EMAIL'],
      message: 'SEED_SUPER_ADMIN_EMAIL must not use a public disposable yopmail inbox in production',
    });
  }
});

export type AppEnv = z.infer<typeof envSchema>;

export function validateEnv(config: Record<string, unknown>): AppEnv {
  const parsed = envSchema.safeParse(config);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}
