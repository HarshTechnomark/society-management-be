import { z } from 'zod';

/**
 * Environment variables, validated once at start-up. Only what the foundation needs is listed here.
 * Each later module adds its own variables to this schema (Redis, JWT secrets, storage, payments ...).
 */
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().url(),
  APP_ORIGINS: z.string().default('http://localhost:3000'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  APP_VERSION: z.string().default('0.1.0'),
  // module 01 (adapters, queue, rate limit): Redis is optional; without it the in-process memory implementations are used
  REDIS_URL: z.string().url().optional(),
  PROVIDERS_MODE: z.enum(['real', 'fake']).default('fake'),
  // module 02 (authentication)
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_REFRESH_PEPPER: z.string().min(32),
  AUTH_TOKEN_PEPPER: z.string().min(32),
  TOTP_ENCRYPTION_KEY: z
    .string()
    .refine(v => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes in base64'),
  WEBAUTHN_RP_ID: z.string().min(1),
  WEBAUTHN_RP_NAME: z.string().min(1),
  PASSWORD_BREACH_CHECK: z.enum(['local', 'hibp']).default('local'),
  // module 03 (roles and permissions)
  PLATFORM_TEAM_EMAIL_DOMAIN: z.string().min(3).default('societyapp.in'),
  // module 09 (residents): AES-256-GCM key of the emergency-profile medical notes
  RESIDENT_DATA_KEY: z
    .string()
    .refine(v => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes in base64'),
  // module 06 (platform billing): the platform's own gateway account; required when PROVIDERS_MODE=real
  PLATFORM_GATEWAY_ACCOUNT_ID: z.string().min(1).default('platform'),
  PLATFORM_RAZORPAY_KEY_ID: z.string().min(1).default('rzp_test_fake'),
  PLATFORM_RAZORPAY_KEY_SECRET: z.string().min(16).optional(),
  PLATFORM_RAZORPAY_WEBHOOK_SECRET: z.string().min(16).default('fake-platform-webhook-secret'),
  // module 07 (platform operations): provider credential key ring `1:<base64>,2:<base64>` (32 bytes each), required in production
  PROVIDER_CREDENTIALS_KEYS: z.string().optional(),
  PROVIDER_CREDENTIALS_ACTIVE_KEY_VERSION: z.coerce.number().int().min(1).max(255).optional(),
  // module 13 (accounts): AES-256-GCM key of bank account numbers (32 bytes, base64); required in production. Development and tests
  // fall back to a fixed built-in key when it is unset (see accounts.bank.crypto.ts), so no helper has to edit its .env files.
  BANK_ACCOUNT_ENCRYPTION_KEY: z
    .string()
    .refine(v => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes in base64')
    .optional(),
  // module 20 (staff): HMAC of passcode lookups, QR cards and check-in codes, AES-256-GCM of passcodes (32 bytes, base64); required in
  // production. Development and tests fall back to a fixed built-in key when it is unset (see staff.credentials.ts).
  STAFF_CREDENTIAL_KEY: z
    .string()
    .refine(v => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes in base64')
    .optional(),
  // module 22 (governance): HMAC key of the rotating venue QR token (BR-22-14; 32 bytes, base64); required in production. Development and
  // tests fall back to a fixed built-in key when it is unset (see governance.rules.ts `qrKey`).
  GOVERNANCE_QR_KEY: z
    .string()
    .refine(v => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes in base64')
    .optional(),
  // module 24 (reports, section 16): optional read replica for report runs and exports (BR-24-37); export file life; reader deadlines
  DB_REPLICA_URL: z.string().url().optional(),
  REPORTS_EXPORT_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  REPORTS_INTERACTIVE_TIMEOUT_MS: z.coerce.number().int().min(2000).max(30000).default(10000),
  REPORTS_JOB_TIMEOUT_MS: z.coerce.number().int().min(10000).max(600000).default(120000),
  STATUS_PAGE_ORIGIN: z.string().url().optional(),
  AUDIT_ARCHIVE_PREFIX: z.string().min(1).default('platform/audit-archive'),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('true')
    .transform(v => v === 'true'),
});

export type Env = z.infer<typeof schema> & { appOrigins: string[] };

/** Parses `1:<base64>,2:<base64>`; every key must decode to exactly 32 bytes and versions are 1 to 255 and unique. */
export function parseKeyRing(raw: string): Map<number, Buffer> {
  const ring = new Map<number, Buffer>();
  for (const part of raw.split(',').map(p => p.trim())) {
    const m = /^(\d{1,3}):([A-Za-z0-9+/=]+)$/.exec(part);
    const version = m ? Number(m[1]) : 0;
    if (!m || version < 1 || version > 255 || ring.has(version))
      throw new Error(
        'Invalid environment:\n  PROVIDER_CREDENTIALS_KEYS: use unique "<version 1-255>:<base64>" pairs',
      );
    const key = Buffer.from(m[2]!, 'base64');
    if (key.length !== 32)
      throw new Error(`Invalid environment:\n  PROVIDER_CREDENTIALS_KEYS: key ${version} must be 32 bytes`);
    ring.set(version, key);
  }
  return ring;
}

/** Parses a raw environment. Throws one error that lists every bad variable by name. */
export function parseEnv(raw: NodeJS.ProcessEnv): Env {
  const r = schema.safeParse(raw);
  if (!r.success) {
    const lines = r.error.issues.map(i => `  ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`Invalid environment:\n${lines.join('\n')}`);
  }
  const appOrigins = r.data.APP_ORIGINS.split(',')
    .map(s => s.trim())
    .filter(Boolean);
  for (const o of appOrigins) {
    try {
      new URL(o);
    } catch {
      throw new Error(`Invalid environment:\n  APP_ORIGINS: "${o}" is not a URL`);
    }
  }
  if (!r.data.COOKIE_SECURE && r.data.NODE_ENV !== 'development')
    throw new Error('Invalid environment:\n  COOKIE_SECURE: false is allowed only when NODE_ENV=development');
  if (r.data.NODE_ENV === 'production') {
    if (r.data.PROVIDERS_MODE === 'fake')
      throw new Error('Invalid environment:\n  PROVIDERS_MODE: fake is forbidden in production');
    if (!r.data.REDIS_URL) throw new Error('Invalid environment:\n  REDIS_URL: required in production');
  }
  if (r.data.PROVIDER_CREDENTIALS_KEYS) {
    const ring = parseKeyRing(r.data.PROVIDER_CREDENTIALS_KEYS);
    const active = r.data.PROVIDER_CREDENTIALS_ACTIVE_KEY_VERSION;
    if (active === undefined || !ring.has(active))
      throw new Error(
        'Invalid environment:\n  PROVIDER_CREDENTIALS_ACTIVE_KEY_VERSION: must name a version in PROVIDER_CREDENTIALS_KEYS',
      );
  }
  if (
    r.data.NODE_ENV === 'production' &&
    (!r.data.PROVIDER_CREDENTIALS_KEYS || r.data.PROVIDER_CREDENTIALS_ACTIVE_KEY_VERSION === undefined)
  )
    throw new Error(
      'Invalid environment:\n  PROVIDER_CREDENTIALS_KEYS: required in production (with PROVIDER_CREDENTIALS_ACTIVE_KEY_VERSION)',
    );
  if (r.data.NODE_ENV === 'production' && !r.data.BANK_ACCOUNT_ENCRYPTION_KEY)
    throw new Error('Invalid environment:\n  BANK_ACCOUNT_ENCRYPTION_KEY: required in production');
  if (r.data.NODE_ENV === 'production' && !r.data.STAFF_CREDENTIAL_KEY)
    throw new Error('Invalid environment:\n  STAFF_CREDENTIAL_KEY: required in production');
  if (r.data.PROVIDERS_MODE === 'real') {
    const unset = [
      'PLATFORM_GATEWAY_ACCOUNT_ID',
      'PLATFORM_RAZORPAY_KEY_ID',
      'PLATFORM_RAZORPAY_KEY_SECRET',
      'PLATFORM_RAZORPAY_WEBHOOK_SECRET',
    ].filter(k => !raw[k]);
    if (unset.length)
      throw new Error(
        `Invalid environment:\n${unset.map(k => `  ${k}: required when PROVIDERS_MODE=real`).join('\n')}`,
      );
  }
  return { ...r.data, appOrigins };
}

let cached: Env | undefined;
/** Typed, validated environment. */
export function env(): Env {
  if (!cached) cached = parseEnv(process.env);
  return cached;
}
