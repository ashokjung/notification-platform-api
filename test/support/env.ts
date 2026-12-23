import { loadConfig, type AppConfig } from '../../src/config/config';

/** Defaults match compose.test.yml. CI overrides them with TEST_* variables. */
export const TEST_DATABASE_URL =
  process.env['TEST_DATABASE_URL'] ?? 'postgresql://app:app@localhost:55432/notifications_test';
export const TEST_RABBITMQ_URL = process.env['TEST_RABBITMQ_URL'] ?? 'amqp://app:app@localhost:55672/test';
export const TEST_REDIS_URL = process.env['TEST_REDIS_URL'] ?? 'redis://localhost:56379/1';

export const MOCK_SECRET = 'mock-webhook-secret';
export const ISSUER = 'https://issuer.test';
export const AUDIENCE = 'notification-platform';

export const testEnv = (overrides: Record<string, string> = {}): Record<string, string> => ({
  APP_ENV: 'test',
  PORT: '0',
  LOG_LEVEL: 'silent',
  DATABASE_URL: TEST_DATABASE_URL,
  RABBITMQ_URL: TEST_RABBITMQ_URL,
  REDIS_URL: TEST_REDIS_URL,
  JWT_ISSUER: ISSUER,
  JWT_AUDIENCE: AUDIENCE,
  JWT_JWKS_URI: 'http://127.0.0.1:1/jwks',
  EMAIL_PROVIDERS: 'mock-email,mock-email-backup',
  SMS_PROVIDERS: 'mock-sms',
  PUSH_PROVIDERS: 'mock-push',
  MOCK_WEBHOOK_SECRET: MOCK_SECRET,
  DISPATCH_INTERVAL_MS: '40',
  OUTBOX_INTERVAL_MS: '40',
  RECONCILE_INTERVAL_MS: '3600000', // tests call the reconciler directly
  RETRY_DELAYS_MS: '100,200',
  MAX_ATTEMPTS: '3',
  PROVIDER_TIMEOUT_MS: '300',
  LEASE_MS: '5000',
  BREAKER_MIN_CALLS: '1000',
  ...overrides,
});

export const testConfig = (overrides: Record<string, string> = {}): AppConfig =>
  loadConfig(testEnv(overrides));
