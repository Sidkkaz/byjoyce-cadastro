import { z } from 'zod';
import {
  BLING_API_BASE_URL,
  BLING_OAUTH_AUTHORIZE_URL,
  BLING_OAUTH_REVOKE_URL,
  BLING_OAUTH_TOKEN_URL,
  BLING_RATE_LIMITS,
} from '@byjoyce/shared';

const BooleanStringSchema = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === 'boolean') return val;
    const normalized = val.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes';
  });

const OptionalPositiveIntSchema = z
  .union([z.number(), z.string(), z.undefined()])
  .transform((val) => {
    if (val === undefined || val === '') return undefined;
    const num = typeof val === 'number' ? val : Number(val);
    return Number.isInteger(num) && num > 0 ? num : undefined;
  });

const CommaListSchema = z
  .union([z.array(z.string()), z.string(), z.undefined()])
  .transform((val): string[] => {
    if (!val) return [];
    if (Array.isArray(val)) return val.map((s) => s.trim()).filter(Boolean);
    return val
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  });

export const EnvConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3001),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  APP_BASE_URL: z.string().url().default('http://localhost:3001'),
  WEB_ORIGIN: z.string().min(1).default('http://localhost:5173'),
  TIMEZONE: z.string().min(1).default('America/Sao_Paulo'),

  // Storage
  SQLITE_DB_PATH: z.string().min(1).default('./data/byjoyce.sqlite'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  ALLOW_INMEMORY_REDIS_FALLBACK: BooleanStringSchema.default(false),

  // Security & Auth
  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY must be a 64-character hex string (32 bytes)')
    .default('0000000000000000000000000000000000000000000000000000000000000000'),
  INGEST_HMAC_SECRET: z
    .string()
    .min(16, 'INGEST_HMAC_SECRET must be at least 16 characters')
    .default('dev-ingest-hmac-secret-change-in-production-32chars'),
  INGEST_HMAC_TOLERANCE_SECONDS: z.coerce.number().int().min(10).max(3600).default(300),
  WHATSAPP_ALLOWED_SENDERS: CommaListSchema.default([]),
  EVOLUTION_ALLOWED_INSTANCE: z.string().optional().default(''),

  OPERATOR_ADMIN_USERNAME: z.string().min(1).default('admin'),
  OPERATOR_ADMIN_PASSWORD: z.string().min(1).default('change-me-before-production'),
  OPERATOR_SESSION_SECRET: z
    .string()
    .min(16, 'OPERATOR_SESSION_SECRET must be at least 16 characters')
    .default('dev-operator-session-secret-change-in-prod-32chars'),
  OPERATOR_SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(12),

  // Bling API v3 & OAuth2
  BLING_API_BASE_URL: z.string().url().default(BLING_API_BASE_URL),
  BLING_OAUTH_AUTHORIZE_URL: z.string().url().default(BLING_OAUTH_AUTHORIZE_URL),
  BLING_OAUTH_TOKEN_URL: z.string().url().default(BLING_OAUTH_TOKEN_URL),
  BLING_OAUTH_REVOKE_URL: z.string().url().default(BLING_OAUTH_REVOKE_URL),
  BLING_CLIENT_ID: z.string().default(''),
  BLING_CLIENT_SECRET: z.string().default(''),
  BLING_REDIRECT_URI: z
    .string()
    .url()
    .default('http://localhost:3001/api/v1/oauth/bling/callback'),
  BLING_ENABLE_JWT: BooleanStringSchema.default(true),
  BLING_TIMEOUT_MS: z.coerce.number().int().min(500).max(120_000).default(15_000),
  BLING_RATE_LIMIT_PER_SECOND: z.coerce
    .number()
    .positive()
    .max(3)
    .default(BLING_RATE_LIMITS.SAFE_REQ_PER_SECOND),
  BLING_DEFAULT_DEPOSIT_ID: OptionalPositiveIntSchema,
  BLING_CATALOG_CACHE_TTL_SECONDS: z.coerce.number().int().min(5).max(3600).default(120),

  // Parser
  PARSER_MODE: z
    .enum(['deterministic_first', 'deterministic_only', 'llm_first'])
    .default('deterministic_first'),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-2.5-flash'),
  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),

  // Domain Config Overrides
  DOMAIN_CONFIG_PATH: z.string().optional().default(''),
  STORE_BRAND: z.string().optional(),
  STORE_DEFAULT_UNIT: z.string().optional(),
  STORE_DEFAULT_NCM: z.string().optional(),
  STORE_DEFAULT_CEST: z.string().optional(),
  STORE_DEFAULT_ORIGIN: z.coerce.number().int().min(0).max(8).optional(),
  STORE_DEFAULT_WIDTH_CM: z.coerce.number().positive().optional(),
  STORE_DEFAULT_HEIGHT_CM: z.coerce.number().positive().optional(),
  STORE_DEFAULT_DEPTH_CM: z.coerce.number().positive().optional(),
  STORE_DEFAULT_WEIGHT_KG: z.coerce.number().positive().optional(),
  STORE_DEFAULT_ITEMS_PER_BOX: z.coerce.number().int().positive().optional(),
  STORE_DEFAULT_VOLUMES: z.coerce.number().int().positive().optional(),
  STORE_DEFAULT_CROSS_DOCKING_DAYS: z.coerce.number().int().min(0).optional(),
  STORE_DEFAULT_SHORT_DESCRIPTION: z.string().optional(),
  STORE_SKU_MIN_DIGITS: z.coerce.number().int().min(2).max(6).optional(),
  STORE_SKU_VARIATION_SEPARATOR: z.string().max(3).optional(),
  DRAFT_EXPIRATION_HOURS: z.coerce.number().int().positive().optional(),

  // Optional static web bundle directory
  WEB_DIST_DIR: z.string().optional().default(''),
});

export type EnvConfig = z.infer<typeof EnvConfigSchema>;

export function loadEnvConfig(
  rawEnv: Record<string, string | number | boolean | string[] | undefined> = process.env,
): EnvConfig {
  // Strip empty strings for optional numeric/string store overrides so defaults kick in
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (value === '' && key.startsWith('STORE_')) {
      continue;
    }
    if (value === '' && key === 'DRAFT_EXPIRATION_HOURS') {
      continue;
    }
    sanitized[key] = value;
  }

  const parsed = EnvConfigSchema.safeParse(sanitized);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }

  const config = parsed.data;

  // Production guardrails against insecure defaults
  if (config.NODE_ENV === 'production') {
    if (
      config.ENCRYPTION_KEY ===
      '0000000000000000000000000000000000000000000000000000000000000000'
    ) {
      throw new Error('ENCRYPTION_KEY cannot be all zeros in production');
    }
    if (config.INGEST_HMAC_SECRET.includes('replace-with') || config.INGEST_HMAC_SECRET.includes('dev-')) {
      throw new Error('INGEST_HMAC_SECRET must be a strong secret in production');
    }
    if (config.OPERATOR_ADMIN_PASSWORD === 'change-me-before-production') {
      throw new Error('OPERATOR_ADMIN_PASSWORD must be changed in production');
    }
    if (config.OPERATOR_SESSION_SECRET.includes('replace-with') || config.OPERATOR_SESSION_SECRET.includes('dev-')) {
      throw new Error('OPERATOR_SESSION_SECRET must be a strong secret in production');
    }
  }

  return config;
}
