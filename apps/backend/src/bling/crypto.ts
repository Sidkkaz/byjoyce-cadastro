import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const VERSION_PREFIX = 'v1';

/**
 * Validates and decodes a 32-byte hex key (64 hex characters) for AES-256-GCM.
 */
export function parseEncryptionKey(keyHex: string): Buffer {
  const trimmed = keyHex.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error(
      'Invalid Bling token encryption key: expected 64 hexadecimal characters (32 bytes for AES-256-GCM).',
    );
  }
  return Buffer.from(trimmed, 'hex');
}

/**
 * Encrypts a UTF-8 plaintext secret (e.g. Bling JWT access_token or refresh_token)
 * using AES-256-GCM with a fresh 96-bit random IV and 128-bit auth tag.
 *
 * Output format: `v1:<iv_base64>:<authTag_base64>:<ciphertext_base64>`
 */
export function encryptSecret(plaintext: string, keyHex: string): string {
  const key = parseEncryptionKey(keyHex);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${VERSION_PREFIX}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts a ciphertext string produced by `encryptSecret`.
 * Throws on tampering, invalid format, or wrong key.
 */
export function decryptSecret(payload: string, keyHex: string): string {
  const key = parseEncryptionKey(keyHex);
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION_PREFIX) {
    throw new Error('Invalid encrypted secret payload format.');
  }
  const iv = Buffer.from(parts[1]!, 'base64');
  const authTag = Buffer.from(parts[2]!, 'base64');
  const ciphertext = Buffer.from(parts[3]!, 'base64');

  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new Error('Invalid encrypted secret IV or authentication tag length.');
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Generates a cryptographically strong random hex token (e.g. for OAuth CSRF `state`).
 */
export function generateRandomState(bytes = 24): string {
  return randomBytes(bytes).toString('hex');
}

/**
 * Redacts sensitive fields recursively from objects before logging or auditing.
 */
const SENSITIVE_KEY_PATTERN =
  /(authorization|access_token|refresh_token|client_secret|token|secret|password|cookie|apikey|api_key|hmac|basic|bearer)/i;

export function sanitizeForAudit(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    // Never leak JWTs or Bearer/Basic auth headers even inside free-form strings
    if (/^(Bearer|Basic)\s+/i.test(value)) return '[REDACTED_AUTH]';
    if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) return '[REDACTED_JWT]';
    return value.length > 2000 ? `${value.slice(0, 2000)}…[TRUNCATED]` : value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeForAudit(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizeForAudit(v, depth + 1);
    }
  }
  return out;
}
