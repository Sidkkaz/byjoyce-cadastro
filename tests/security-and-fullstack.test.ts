import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import {
  HealthResponseSchema,
  INGEST_HEADERS,
  ReadyResponseSchema,
  type WhatsAppIngestResponse,
} from '@byjoyce/shared';
import {
  BlingMockServer,
  PINO_REDACT_PATHS,
  buildApp,
  sanitizeMetadata,
} from '../apps/backend/src/index.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const TEST_ENCRYPTION_KEY =
  '2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a';
const TEST_HMAC_SECRET = 'qa-fullstack-hmac-secret-at-least-32-chars-0001';
const TEST_SESSION_SECRET = 'qa-fullstack-session-secret-at-least-32-chars-0002';

interface N8nCodeNodeResult {
  authRejected: boolean;
  shouldForward: boolean;
  ignoreReason: string | null;
  webhookTimestamp: string;
  webhookNonce: string;
  signature: string;
  correlationId: string;
  rawBody: string;
  payload: Record<string, unknown>;
}

function runN8nCodeNode(
  inputJson: Record<string, unknown>,
  env: Record<string, string>,
): N8nCodeNodeResult {
  const workflowPath = path.join(PROJECT_ROOT, 'n8n', 'workflow-evolution-to-backend.json');
  const workflow = JSON.parse(fs.readFileSync(workflowPath, 'utf8')) as {
    nodes: Array<{ type: string; parameters?: { jsCode?: string } }>;
  };
  const codeNode = workflow.nodes.find((n) => n.type === 'n8n-nodes-base.code');
  if (!codeNode?.parameters?.jsCode) {
    throw new Error('Code node not found in n8n workflow');
  }

  const fn = new Function(
    'require',
    '$input',
    '$env',
    '$execution',
    codeNode.parameters.jsCode,
  );
  const output = fn(
    (mod: string) => {
      if (mod === 'crypto') return crypto;
      throw new Error(`Unexpected require in n8n code node: ${mod}`);
    },
    { first: () => ({ json: inputJson }) },
    env,
    { id: 'exec-qa-123' },
  ) as Array<{ json: N8nCodeNodeResult }>;

  return output[0]!.json;
}

describe('Byjoyce Cadastro — n8n Integration, Log Redaction & Full-Stack Server Verification', () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop()!;
      await fn();
    }
  });

  it('executes n8n workflow Code node: filters invalid events/senders/auth and signs valid Evolution payload accepted by backend', async () => {
    const n8nEnv = {
      BYJOYCE_INGEST_HMAC_SECRET: TEST_HMAC_SECRET,
      BYJOYCE_EVOLUTION_WEBHOOK_SECRET: 'evo-webhook-secret-xyz',
      BYJOYCE_EVOLUTION_INSTANCE: 'byjoyce-whatsapp',
      BYJOYCE_ALLOWED_SENDERS: '5511988887777@s.whatsapp.net',
    };

    // 1. Wrong Evolution webhook secret -> authRejected
    const badAuth = runN8nCodeNode(
      {
        headers: { apikey: 'wrong-key' },
        body: { event: 'messages.upsert', instance: 'byjoyce-whatsapp', data: {} },
      },
      n8nEnv,
    );
    expect(badAuth.authRejected).toBe(true);
    expect(badAuth.shouldForward).toBe(false);

    // 2. fromMe=true -> ignored
    const fromMe = runN8nCodeNode(
      {
        headers: { apikey: 'evo-webhook-secret-xyz' },
        body: {
          event: 'messages.upsert',
          instance: 'byjoyce-whatsapp',
          data: {
            key: { id: 'M1', remoteJid: '5511988887777@s.whatsapp.net', fromMe: true },
            message: { conversation: 'Colar Teste\nPreço: 50' },
          },
        },
      },
      n8nEnv,
    );
    expect(fromMe.shouldForward).toBe(false);
    expect(fromMe.ignoreReason).toMatch(/fromMe/i);

    // 3. Group @g.us -> ignored
    const group = runN8nCodeNode(
      {
        headers: { apikey: 'evo-webhook-secret-xyz' },
        body: {
          event: 'messages.upsert',
          instance: 'byjoyce-whatsapp',
          data: {
            key: { id: 'M2', remoteJid: '120363000@g.us', fromMe: false },
            message: { conversation: 'Colar Grupo\nPreço: 50' },
          },
        },
      },
      n8nEnv,
    );
    expect(group.shouldForward).toBe(false);

    // 4. Valid Evolution payload -> signed & accepted 200 by backend /api/v1/ingest/whatsapp!
    const valid = runN8nCodeNode(
      {
        headers: { apikey: 'evo-webhook-secret-xyz' },
        body: {
          event: 'messages.upsert',
          instance: 'byjoyce-whatsapp',
          data: {
            key: { id: 'EVO-N8N-REAL-01', remoteJid: '5511988887777@s.whatsapp.net', fromMe: false },
            pushName: 'Joyce',
            messageType: 'imageMessage',
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: {
              imageMessage: {
                url: 'https://cdn.byjoyce.example/photo.jpg',
                mimetype: 'image/jpeg',
                caption: 'Colar Corrente Grumet\nPreço: R$ 135,00\nCusto: 52\nEstoque: 6',
              },
            },
          },
        },
      },
      n8nEnv,
    );
    expect(valid.authRejected).toBe(false);
    expect(valid.shouldForward).toBe(true);
    expect(valid.signature.startsWith('sha256=')).toBe(true);

    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'byjoyce-n8n-e2e-'));
    cleanupFns.push(() => fs.rmSync(dbDir, { recursive: true, force: true }));

    const mockBling = new BlingMockServer();
    await mockBling.start();
    cleanupFns.push(() => mockBling.stop());

    const built = await buildApp({
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SQLITE_DB_PATH: path.join(dbDir, 'n8n.sqlite'),
        REDIS_URL: 'memory://',
        ALLOW_INMEMORY_REDIS_FALLBACK: 'true',
        ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
        INGEST_HMAC_SECRET: TEST_HMAC_SECRET,
        WHATSAPP_ALLOWED_SENDERS: '5511988887777@s.whatsapp.net',
        EVOLUTION_ALLOWED_INSTANCE: 'byjoyce-whatsapp',
        OPERATOR_ADMIN_USERNAME: 'admin',
        OPERATOR_ADMIN_PASSWORD: 'TestPassword#123',
        OPERATOR_SESSION_SECRET: TEST_SESSION_SECRET,
        BLING_API_BASE_URL: mockBling.baseUrl,
        BLING_OAUTH_AUTHORIZE_URL: mockBling.oauthAuthorizeUrl,
        BLING_OAUTH_TOKEN_URL: mockBling.oauthTokenUrl,
        BLING_OAUTH_REVOKE_URL: mockBling.oauthRevokeUrl,
        BLING_CLIENT_ID: 'mock-client-id',
        BLING_CLIENT_SECRET: 'mock-client-secret',
      },
      blingRateLimiterOptions: { sleepFn: async () => undefined },
      disableRateLimit: true,
    });
    cleanupFns.push(() => built.close());

    const res = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ingest/whatsapp',
      headers: {
        'content-type': 'application/json',
        [INGEST_HEADERS.TIMESTAMP]: valid.webhookTimestamp,
        [INGEST_HEADERS.NONCE]: valid.webhookNonce,
        [INGEST_HEADERS.SIGNATURE]: valid.signature,
        [INGEST_HEADERS.CORRELATION_ID]: valid.correlationId,
      },
      payload: valid.rawBody,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as WhatsAppIngestResponse;
    expect(body.ok).toBe(true);
    expect(body.deduplicated).toBe(false);
    expect(body.draftId).toBeTruthy();
  });

  it('redacts all tokens, secrets, cookies, passwords, and JWTs from Pino logs and audit metadata', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    const testLogger = pino(
      {
        level: 'info',
        redact: { paths: PINO_REDACT_PATHS, censor: '[REDACTED]' },
      },
      sink,
    );

    const fakeJwt =
      'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    testLogger.info(
      {
        authorization: `Bearer ${fakeJwt}`,
        access_token: fakeJwt,
        refresh_token: 'secret-refresh-token-xyz',
        client_secret: 'super-bling-client-secret',
        password: 'OperatorPassword!99',
        cookie: 'byjoyce_session=raw-cookie-val',
        nested: sanitizeMetadata({
          note: `Authorization Bearer ${fakeJwt}`,
          redisUrl: 'redis://user:redispass@127.0.0.1:6379',
          tokenType: 'Bearer', // safe metadata key
          refreshTokenPresent: true, // safe metadata key
        }),
      },
      'Security redaction audit test',
    );

    const output = lines.join('\n');
    expect(output).not.toContain(fakeJwt);
    expect(output).not.toContain('secret-refresh-token-xyz');
    expect(output).not.toContain('super-bling-client-secret');
    expect(output).not.toContain('OperatorPassword!99');
    expect(output).not.toContain('raw-cookie-val');
    expect(output).not.toContain('redispass');
    expect(output).toContain('[REDACTED]');
  });

  it('starts live full-stack server responding cleanly to /api/v1/health, /api/v1/ready, built SPA frontend, and blocks path traversal', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'byjoyce-fullstack-'));
    cleanupFns.push(() => fs.rmSync(dbDir, { recursive: true, force: true }));

    const mockBling = new BlingMockServer();
    await mockBling.start();
    cleanupFns.push(() => mockBling.stop());

    const webDistDir = path.join(PROJECT_ROOT, 'apps', 'web', 'dist');
    expect(fs.existsSync(path.join(webDistDir, 'index.html'))).toBe(true);

    const built = await buildApp({
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        HOST: '127.0.0.1',
        PORT: 0,
        SQLITE_DB_PATH: path.join(dbDir, 'fullstack.sqlite'),
        REDIS_URL: 'memory://',
        ALLOW_INMEMORY_REDIS_FALLBACK: 'true',
        ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
        INGEST_HMAC_SECRET: TEST_HMAC_SECRET,
        OPERATOR_ADMIN_USERNAME: 'admin',
        OPERATOR_ADMIN_PASSWORD: 'FullStackPassword#2026',
        OPERATOR_SESSION_SECRET: TEST_SESSION_SECRET,
        BLING_API_BASE_URL: mockBling.baseUrl,
        BLING_OAUTH_AUTHORIZE_URL: mockBling.oauthAuthorizeUrl,
        BLING_OAUTH_TOKEN_URL: mockBling.oauthTokenUrl,
        BLING_OAUTH_REVOKE_URL: mockBling.oauthRevokeUrl,
        BLING_CLIENT_ID: 'mock-client-id',
        BLING_CLIENT_SECRET: 'mock-client-secret',
        WEB_DIST_DIR: webDistDir,
      },
      blingRateLimiterOptions: { sleepFn: async () => undefined },
      disableRateLimit: true,
    });
    cleanupFns.push(() => built.close());

    await built.services.blingOAuth.exchangeCode('fullstack-valid-code');
    const address = await built.app.listen({ host: '127.0.0.1', port: 0 });

    // 1. GET /api/v1/health
    const healthRes = await fetch(`${address}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    const health = HealthResponseSchema.parse(await healthRes.json());
    expect(health.status).toBe('ok');

    // 2. GET /api/v1/ready
    const readyRes = await fetch(`${address}/api/v1/ready`);
    expect(readyRes.status).toBe(200);
    const ready = ReadyResponseSchema.parse(await readyRes.json());
    expect(ready.status).toBe('ready');
    expect(ready.checks.sqlite.ok).toBe(true);
    expect(ready.checks.redis.ok).toBe(true);
    expect(ready.checks.blingOAuth.ok).toBe(true);

    // 3. GET / serves built React SPA frontend
    const spaRes = await fetch(`${address}/`);
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get('content-type')).toContain('text/html');
    const html = await spaRes.text();
    expect(html).toContain('<div id="root">');

    // 4. Path traversal attempt NEVER serves host files (falls back to SPA index.html)
    const traversalRes = await fetch(`${address}/..%2F..%2Fpackage.json`);
    expect(traversalRes.status).toBe(200);
    const traversalBody = await traversalRes.text();
    expect(traversalBody).not.toContain('"workspaces"');
    expect(traversalBody).toContain('<div id="root">');
  });
});
