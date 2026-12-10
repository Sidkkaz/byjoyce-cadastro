import crypto from 'node:crypto';
import type { IngestDedupRepository } from '../storage/repositories.js';
import type { OperationalStore } from '../storage/redis.js';

export interface HmacVerificationInput {
  timestampHeader: string | undefined;
  nonceHeader: string | undefined;
  signatureHeader: string | undefined;
  rawBody: string;
  secret: string;
  toleranceSeconds: number;
  operationalStore: OperationalStore;
  dedupRepo: IngestDedupRepository;
}

export type HmacVerificationResult =
  | {
      ok: true;
      payloadHash: string;
      nonce: string;
      isSafeRetry: boolean;
    }
  | {
      ok: false;
      code:
        | 'MISSING_HMAC_HEADERS'
        | 'INVALID_HMAC_TIMESTAMP'
        | 'EXPIRED_HMAC_TIMESTAMP'
        | 'INVALID_HMAC_SIGNATURE'
        | 'REPLAY_DETECTED';
      message: string;
    };

export function computePayloadSha256(rawBody: string): string {
  return crypto.createHash('sha256').update(rawBody, 'utf8').digest('hex');
}

export function signWebhookPayload(params: {
  timestamp: string;
  nonce: string;
  rawBody: string;
  secret: string;
}): string {
  const signingInput = `${params.timestamp}.${params.nonce}.${params.rawBody}`;
  const digest = crypto
    .createHmac('sha256', params.secret)
    .update(signingInput, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

export async function verifyWebhookHmac(
  input: HmacVerificationInput,
): Promise<HmacVerificationResult> {
  const timestamp = input.timestampHeader?.trim();
  const nonce = input.nonceHeader?.trim();
  const signature = input.signatureHeader?.trim();

  if (!timestamp || !nonce || !signature) {
    return {
      ok: false,
      code: 'MISSING_HMAC_HEADERS',
      message:
        'Cabeçalhos HMAC obrigatórios ausentes (X-Webhook-Timestamp, X-Webhook-Nonce, X-Webhook-Signature).',
    };
  }

  const parsedTs = Number(timestamp);
  if (!Number.isInteger(parsedTs) || parsedTs <= 0) {
    return {
      ok: false,
      code: 'INVALID_HMAC_TIMESTAMP',
      message: 'X-Webhook-Timestamp inválido.',
    };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - parsedTs) > input.toleranceSeconds) {
    return {
      ok: false,
      code: 'EXPIRED_HMAC_TIMESTAMP',
      message: `Timestamp fora da janela permitida de ${input.toleranceSeconds}s.`,
    };
  }

  const expectedSignature = signWebhookPayload({
    timestamp,
    nonce,
    rawBody: input.rawBody,
    secret: input.secret,
  });

  if (!timingSafeEqualStrings(signature, expectedSignature)) {
    return {
      ok: false,
      code: 'INVALID_HMAC_SIGNATURE',
      message: 'Assinatura HMAC-SHA256 inválida.',
    };
  }

  const payloadHash = computePayloadSha256(input.rawBody);
  const redisKey = `webhook:nonce:${nonce}`;

  // Check both Redis/OperationalStore and SQLite durable nonce table
  const cachedHash = await input.operationalStore.get(redisKey);
  if (cachedHash !== null) {
    if (cachedHash !== payloadHash) {
      return {
        ok: false,
        code: 'REPLAY_DETECTED',
        message: 'Nonce HMAC reutilizado com payload divergente (possível replay attack).',
      };
    }
    return { ok: true, payloadHash, nonce, isSafeRetry: true };
  }

  const dbCheck = input.dedupRepo.checkAndRecordNonce(
    nonce,
    payloadHash,
    input.toleranceSeconds,
  );
  if (dbCheck === 'REPLAY_MISMATCH') {
    return {
      ok: false,
      code: 'REPLAY_DETECTED',
      message: 'Nonce HMAC reutilizado com payload divergente (possível replay attack).',
    };
  }

  await input.operationalStore.set(redisKey, payloadHash, input.toleranceSeconds);

  return {
    ok: true,
    payloadHash,
    nonce,
    isSafeRetry: dbCheck === 'SAME_PAYLOAD_RETRY',
  };
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}
