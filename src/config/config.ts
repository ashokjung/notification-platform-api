import { readFileSync } from 'node:fs';
import { z } from 'zod';

/** Injection token for the validated, immutable configuration object. */
export const APP_CONFIG = Symbol('APP_CONFIG');

const csv = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
const int = (fallback: number, min = 1) => z.coerce.number().int().min(min).default(fallback);
const flag = (fallback: boolean) =>
  z
    .enum(['true', 'false'])
    .default(fallback ? 'true' : 'false')
    .transform((v) => v === 'true');
const optional = z
  .string()
  .optional()
  .transform((v) => (v === '' ? undefined : v));

const schema = z
  .object({
    /** `local` and `test` permit mock providers and a file-based JWKS; `production` refuses both. */
    APP_ENV: z.enum(['local', 'test', 'production']).default('production'),
    PORT: int(3000, 0),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'silent']).default('info'),
    SWAGGER_ENABLED: flag(false),
    BODY_LIMIT: z.string().default('2mb'),
    /** Number of reverse proxies in front of the API, for correct client IPs. */
    TRUST_PROXY_HOPS: int(1, 0),

    DATABASE_URL: z.string().min(1),
    DATABASE_POOL_MAX: int(10),
    REDIS_URL: z.string().min(1),
    RABBITMQ_URL: z.string().min(1),

    JWT_ISSUER: z.string().min(1),
    JWT_AUDIENCE: z.string().min(1),
    JWT_JWKS_URI: optional,
    JWT_JWKS_FILE: optional,
    JWT_TENANT_CLAIM: z.string().default('tenant_id'),
    JWT_ROLES_CLAIM: z.string().default('roles'),

    // Tenant defaults; override per tenant in the `tenants` table.
    TENANT_RATE_PER_MINUTE: int(6000),
    TENANT_DAILY_QUOTA: int(1_000_000),
    TENANT_MAX_IN_FLIGHT: int(500),
    TENANT_MAX_BACKLOG: int(200_000),
    /** HTTP requests per minute: per tenant when authenticated, per client IP for webhooks. */
    API_REQUESTS_PER_MINUTE: int(3000),
    WEBHOOK_REQUESTS_PER_MINUTE: int(30_000),
    BULK_MAX_ITEMS: int(1000),
    IDEMPOTENCY_TTL_HOURS: int(24),

    DISPATCH_INTERVAL_MS: int(500),
    OUTBOX_INTERVAL_MS: int(250),
    OUTBOX_BATCH_SIZE: int(200),
    RECONCILE_INTERVAL_MS: int(15_000),
    LEASE_MS: int(60_000),
    STALE_MESSAGE_MS: int(900_000),
    RETENTION_DAYS: int(7),

    /** Unacknowledged messages allowed per worker process, by priority. */
    PREFETCH_HIGH: int(20),
    PREFETCH_NORMAL: int(10),
    PREFETCH_BULK: int(5),
    PREFETCH_ANALYTICS: int(20),
    MAX_ATTEMPTS: int(5),
    /** Each delay is its own queue. Changing the list creates new queues. */
    RETRY_DELAYS_MS: csv('10000,60000,300000,1800000')
      .transform((values) => values.map(Number))
      .pipe(z.array(z.number().int().min(50)).min(1)),

    PROVIDER_TIMEOUT_MS: int(10_000),
    BREAKER_ERROR_PERCENT: int(50),
    BREAKER_MIN_CALLS: int(10),
    BREAKER_RESET_MS: int(30_000),

    // Providers in order of preference; later entries are fallbacks.
    EMAIL_PROVIDERS: csv('sendgrid'),
    SMS_PROVIDERS: csv('twilio'),
    PUSH_PROVIDERS: csv('fcm'),
    WEBHOOK_TOLERANCE_SECONDS: int(300),
    MOCK_WEBHOOK_SECRET: optional,
    /** When set, mock providers post signed delivery receipts to this URL. */
    MOCK_CALLBACK_URL: optional,

    SENDGRID_API_KEY: optional,
    SENDGRID_FROM: optional,
    SENDGRID_WEBHOOK_PUBLIC_KEY: optional,
    SENDGRID_BASE_URL: z.string().default('https://api.sendgrid.com'),

    TWILIO_ACCOUNT_SID: optional,
    TWILIO_AUTH_TOKEN: optional,
    TWILIO_FROM: optional,
    TWILIO_STATUS_CALLBACK_URL: optional,
    TWILIO_BASE_URL: z.string().default('https://api.twilio.com'),

    FCM_PROJECT_ID: optional,
    FCM_CLIENT_EMAIL: optional,
    FCM_PRIVATE_KEY: optional,
    FCM_BASE_URL: z.string().default('https://fcm.googleapis.com'),
    FCM_TOKEN_URL: z.string().default('https://oauth2.googleapis.com/token'),
  })
  .superRefine((c, ctx) => {
    const fail = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (!c.JWT_JWKS_URI && !c.JWT_JWKS_FILE)
      fail('JWT_JWKS_URI', 'set JWT_JWKS_URI (or JWT_JWKS_FILE outside production)');
    // A worker may try every provider in turn before its lease runs out.
    const most = Math.max(c.EMAIL_PROVIDERS.length, c.SMS_PROVIDERS.length, c.PUSH_PROVIDERS.length);
    if (c.LEASE_MS < c.PROVIDER_TIMEOUT_MS * (most + 1))
      fail('LEASE_MS', 'must exceed PROVIDER_TIMEOUT_MS x (providers per channel + 1)');

    const names = [...c.EMAIL_PROVIDERS, ...c.SMS_PROVIDERS, ...c.PUSH_PROVIDERS];
    const need = (provider: string, keys: (keyof typeof c)[]) => {
      if (names.includes(provider))
        for (const key of keys) if (!c[key]) fail(key, `required by provider "${provider}"`);
    };
    need('sendgrid', ['SENDGRID_API_KEY', 'SENDGRID_FROM', 'SENDGRID_WEBHOOK_PUBLIC_KEY']);
    need('twilio', ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM', 'TWILIO_STATUS_CALLBACK_URL']);
    need('fcm', ['FCM_PROJECT_ID', 'FCM_CLIENT_EMAIL', 'FCM_PRIVATE_KEY']);
    if (names.some((n) => n.startsWith('mock-')) && !c.MOCK_WEBHOOK_SECRET)
      fail('MOCK_WEBHOOK_SECRET', 'required by the mock providers');

    if (c.APP_ENV === 'production') {
      if (names.some((n) => n.startsWith('mock-')))
        fail('APP_ENV', 'mock providers are not allowed in production');
      if (c.JWT_JWKS_FILE) fail('JWT_JWKS_FILE', 'not allowed in production; use JWT_JWKS_URI');
      if (c.JWT_JWKS_URI && !c.JWT_JWKS_URI.startsWith('https://'))
        fail('JWT_JWKS_URI', 'must use https in production');
    }
  });

export type AppConfig = Readonly<z.infer<typeof schema>>;

/**
 * Validates the environment once at start-up, so a bad deployment fails its
 * readiness check instead of failing on the first request. Any variable can be
 * supplied as NAME_FILE=/path, which is how mounted secrets are read.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const resolved: Record<string, string | undefined> = { ...env };
  for (const key of Object.keys(schema.shape)) {
    const file = env[`${key}_FILE`];
    if (file && env[key] === undefined) resolved[key] = readFileSync(file, 'utf8').trim();
  }
  const parsed = schema.safeParse(resolved);
  if (!parsed.success) {
    // Names and reasons only. Never echo values: they may be secrets.
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
  }
  return Object.freeze(parsed.data);
}
