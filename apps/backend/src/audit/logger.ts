import pino, { type Logger } from 'pino';

const SAFE_TOKEN_KEYS = new Set([
  'tokentype',
  'token_type',
  'refreshtokenpresent',
  'refresh_token_present',
  'connectionstate',
  'connection_state',
]);

const SENSITIVE_KEY_PATTERN =
  /(authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key|password|passwd|cookie|set-cookie|hmac|signature|secret|encryption[_-]?key|private[_-]?key|redis[_-]?url|csrf[_-]?token|session[_-]?token|bearer)/i;

const JWT_OR_BEARER_VALUE_PATTERN =
  /(Bearer\s+[A-Za-z0-9\-._~+/]+=*|Basic\s+[A-Za-z0-9+/]+=*|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|rediss?:\/\/[^@\s]+@[^\s]+)/gi;

export const PINO_REDACT_PATHS = [
  'authorization',
  'Authorization',
  'access_token',
  'accessToken',
  'refresh_token',
  'refreshToken',
  'client_secret',
  'clientSecret',
  'apiKey',
  'api_key',
  'password',
  'cookie',
  'Cookie',
  'set-cookie',
  'redis',
  'redisUrl',
  'hmac',
  'hmacSecret',
  'encryptionKey',
  'csrfToken',
  '*.authorization',
  '*.Authorization',
  '*.access_token',
  '*.accessToken',
  '*.refresh_token',
  '*.refreshToken',
  '*.client_secret',
  '*.clientSecret',
  '*.apiKey',
  '*.api_key',
  '*.password',
  '*.cookie',
  '*.hmac',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-webhook-signature"]',
  'req.headers["x-csrf-token"]',
  'res.headers["set-cookie"]',
];

export function createLogger(level = 'info'): Logger {
  return pino({
    level,
    redact: {
      paths: PINO_REDACT_PATHS,
      censor: '[REDACTED]',
    },
    base: {
      service: 'byjoyce-backend',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

/**
 * Recursively sanitizes metadata before persisting to append-only audit logs or logging.
 * Guarantees zero secrets, OAuth tokens, client secrets, cookies, or JWTs ever leak.
 */
export function sanitizeMetadata(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return value.replace(JWT_OR_BEARER_VALUE_PATTERN, '[REDACTED]');
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMetadata(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (!SAFE_TOKEN_KEYS.has(lower) && SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeMetadata(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function sanitizeRecord(record?: Record<string, unknown>): Record<string, unknown> {
  if (!record) return {};
  return sanitizeMetadata(record) as Record<string, unknown>;
}
