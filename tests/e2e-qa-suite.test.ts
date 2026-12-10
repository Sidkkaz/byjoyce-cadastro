import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApproveDraftResponseSchema,
  CSRF_HEADER,
  DEFAULT_BYJOYCE_DOMAIN_CONFIG,
  INGEST_HEADERS,
  OperationDetailResponseSchema,
  ProductDraftSchema,
  type ApproveDraftResponse,
  type OperationDetailResponse,
  type ProductDraft,
  type ValidateDraftResponse,
  type WhatsAppIngestResponse,
} from '@byjoyce/shared';
import {
  BlingMockServer,
  InMemoryOperationalStore,
  buildApp,
  computeNextSequentialSku,
  signWebhookPayload,
  validateProductDraft,
  type BuildAppOptions,
  type BuiltApp,
} from '../apps/backend/src/index.js';

const TEST_ENCRYPTION_KEY =
  '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809';
const TEST_HMAC_SECRET = 'qa-hmac-super-secret-value-at-least-32-chars-9999';
const TEST_SESSION_SECRET = 'qa-session-super-secret-value-at-least-32-chars-8888';
const TEST_ADMIN_PASSWORD = 'QaAdmin#SuperPassword!2026';
const TEST_CLIENT_ID = 'qa-bling-client-id';
const TEST_CLIENT_SECRET = 'qa-bling-client-secret-never-leak-me';
const AUTHORIZED_SENDER = '5511988887777@s.whatsapp.net';
const ALLOWED_INSTANCE = 'byjoyce-whatsapp';
const DEFAULT_DEPOSIT_ID = 14886872001;

function createTempDbPath(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `byjoyce-qa-${label}-`));
  return path.join(dir, 'byjoyce-qa.sqlite');
}

function makeSignedHeaders(
  rawBody: string,
  overrides?: {
    timestamp?: string;
    nonce?: string;
    secret?: string;
    signature?: string;
    correlationId?: string;
  },
): Record<string, string> {
  const timestamp = overrides?.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce =
    overrides?.nonce ?? `qa-nonce-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const signature =
    overrides?.signature ??
    signWebhookPayload({
      timestamp,
      nonce,
      rawBody,
      secret: overrides?.secret ?? TEST_HMAC_SECRET,
    });

  return {
    'content-type': 'application/json',
    [INGEST_HEADERS.TIMESTAMP]: timestamp,
    [INGEST_HEADERS.NONCE]: nonce,
    [INGEST_HEADERS.SIGNATURE]: signature,
    ...(overrides?.correlationId
      ? { [INGEST_HEADERS.CORRELATION_ID]: overrides.correlationId }
      : {}),
  };
}

function makeWhatsAppPayload(overrides: {
  messageId: string;
  rawText: string;
  remoteJid?: string;
  instance?: string;
  event?: string;
  fromMe?: boolean;
  senderName?: string;
  idempotencyKey?: string;
}): string {
  return JSON.stringify({
    event: overrides.event ?? 'messages.upsert',
    instance: overrides.instance ?? ALLOWED_INSTANCE,
    messageId: overrides.messageId,
    remoteJid: overrides.remoteJid ?? AUTHORIZED_SENDER,
    senderName: overrides.senderName ?? 'Joyce',
    messageType: 'conversation',
    messageTimestamp: Math.floor(Date.now() / 1000),
    rawText: overrides.rawText,
    media: [],
    ...(overrides.idempotencyKey ? { idempotencyKey: overrides.idempotencyKey } : {}),
    ...(overrides.fromMe !== undefined ? { fromMe: overrides.fromMe } : {}),
  });
}

interface OperatorAuth {
  cookieHeader: string;
  csrfToken: string;
  rawSessionCookie: string;
}

async function loginAsOperator(built: BuiltApp): Promise<OperatorAuth> {
  const res = await built.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: {
      username: 'admin',
      password: TEST_ADMIN_PASSWORD,
    },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json() as { ok: true; csrfToken: string };
  const sessionCookie = res.cookies.find((c) => c.name === 'byjoyce_session');
  expect(sessionCookie).toBeDefined();
  const cookieHeader = res.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  return {
    cookieHeader,
    csrfToken: body.csrfToken,
    rawSessionCookie: sessionCookie!.value,
  };
}

async function ingestSignedMessage(
  built: BuiltApp,
  rawBody: string,
  headerOverrides?: Parameters<typeof makeSignedHeaders>[1],
) {
  return built.app.inject({
    method: 'POST',
    url: '/api/v1/ingest/whatsapp',
    headers: makeSignedHeaders(rawBody, headerOverrides),
    payload: rawBody,
  });
}

describe('Byjoyce Cadastro — 20 Mandatory QA, Security, Concurrency & Recovery Test Cases', () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop()!;
      await fn();
    }
  });

  async function createHarness(
    label: string,
    opts?: {
      envOverrides?: Record<string, string | number | boolean | string[] | undefined>;
      domainConfigOverrides?: BuildAppOptions['domainConfigOverrides'];
      fetchFn?: BuildAppOptions['fetchFn'];
      operationalStore?: InMemoryOperationalStore;
      connectOAuth?: boolean;
      dbPath?: string;
    },
  ) {
    const mockBling = new BlingMockServer({
      clientId: TEST_CLIENT_ID,
      clientSecret: TEST_CLIENT_SECRET,
    });
    await mockBling.start();
    cleanupFns.push(() => mockBling.stop());

    const dbPath = opts?.dbPath ?? createTempDbPath(label);
    if (!opts?.dbPath) {
      cleanupFns.push(() => fs.rmSync(path.dirname(dbPath), { recursive: true, force: true }));
    }

    const operationalStore = opts?.operationalStore ?? new InMemoryOperationalStore();

    const baseEnv: Record<string, string | number | boolean | string[] | undefined> = {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SQLITE_DB_PATH: dbPath,
      REDIS_URL: 'memory://',
      ALLOW_INMEMORY_REDIS_FALLBACK: 'true',
      ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      INGEST_HMAC_SECRET: TEST_HMAC_SECRET,
      INGEST_HMAC_TOLERANCE_SECONDS: 300,
      WHATSAPP_ALLOWED_SENDERS: AUTHORIZED_SENDER,
      EVOLUTION_ALLOWED_INSTANCE: ALLOWED_INSTANCE,
      OPERATOR_ADMIN_USERNAME: 'admin',
      OPERATOR_ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
      OPERATOR_SESSION_SECRET: TEST_SESSION_SECRET,
      BLING_API_BASE_URL: mockBling.baseUrl,
      BLING_OAUTH_AUTHORIZE_URL: mockBling.oauthAuthorizeUrl,
      BLING_OAUTH_TOKEN_URL: mockBling.oauthTokenUrl,
      BLING_OAUTH_REVOKE_URL: mockBling.oauthRevokeUrl,
      BLING_CLIENT_ID: TEST_CLIENT_ID,
      BLING_CLIENT_SECRET: TEST_CLIENT_SECRET,
      BLING_ENABLE_JWT: 'true',
      BLING_TIMEOUT_MS: 5000,
      BLING_RATE_LIMIT_PER_SECOND: 2.5,
      ...opts?.envOverrides,
    };

    const built = await buildApp({
      env: baseEnv,
      domainConfigOverrides: opts?.domainConfigOverrides,
      operationalStore,
      fetchFn: opts?.fetchFn,
      blingRateLimiterOptions: { sleepFn: async () => undefined },
      disableRateLimit: true,
    });
    cleanupFns.push(() => built.close());

    if (opts?.connectOAuth !== false) {
      await built.services.blingOAuth.exchangeCode(`auth-code-${label}-${Date.now()}`);
    }

    return { mockBling, built, dbPath, baseEnv, operationalStore };
  }

  // ===========================================================================
  // CASE 1: Simple product message without variations -> draft -> review -> approve -> Bling + stock verified
  // ===========================================================================
  it('1. Simple product message without variations -> draft -> review -> approve -> Bling product + stock created & verified', async () => {
    const { mockBling, built } = await createHarness('case01');
    mockBling.seedProduct({
      id: 2001,
      nome: 'Colar Base Existente',
      codigo: 'CLR-145',
      preco: 89.9,
      formato: 'S',
    });

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-CASE-01',
      rawText:
        'Colar Veneziana Fino Dourado\nPreço: R$ 119,90\nCusto: 45 reais\nEstoque: 8\nPeso: 35g',
    });

    const ingRes = await ingestSignedMessage(built, rawBody);
    expect(ingRes.statusCode).toBe(200);
    const ingJson = ingRes.json() as WhatsAppIngestResponse;
    expect(ingJson.ok).toBe(true);
    expect(ingJson.deduplicated).toBe(false);
    expect(ingJson.draftId).toBeTruthy();

    // ZERO automatic Bling writes on ingest!
    expect(mockBling.getAllProducts()).toHaveLength(1);

    const auth = await loginAsOperator(built);
    const draftRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/drafts/${ingJson.draftId}`,
      headers: { cookie: auth.cookieHeader },
    });
    expect(draftRes.statusCode).toBe(200);
    const draft = ProductDraftSchema.parse(draftRes.json());
    expect(draft.sku).toBe('CLR-146');
    expect(draft.productFormat).toBe('S');
    expect(draft.price).toBe(119.9);
    expect(draft.costPrice).toBe(45);
    expect(draft.quantity).toBe(8);
    expect(draft.variations).toHaveLength(0);

    // Operator reviews & explicitly approves
    const approveRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve-and-send`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: {
        expectedVersion: draft.version,
        expectedDraftHash: draft.draftHash ?? undefined,
        depositId: DEFAULT_DEPOSIT_ID,
      },
    });
    expect(approveRes.statusCode).toBe(200);
    const approved = ApproveDraftResponseSchema.parse(approveRes.json());
    expect(approved.state).toBe('COMPLETED');
    expect(approved.blingParentProductId).toBeGreaterThan(0);
    expect(approved.stockReport?.allVerified).toBe(true);
    expect(approved.stockReport?.items).toHaveLength(1);
    expect(approved.stockReport?.items[0]?.expected).toBe(8);
    expect(approved.stockReport?.items[0]?.actual).toBe(8);

    // Confirm BlingMockServer actually created product + posted operacao 'B' stock
    const createdInBling = mockBling
      .getAllProducts()
      .filter((p) => p.codigo === 'CLR-146');
    expect(createdInBling).toHaveLength(1);
    expect(createdInBling[0]?.formato).toBe('S');

    const stockPosts = mockBling
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path === '/Api/v3/estoques');
    expect(stockPosts).toHaveLength(1);
    expect((stockPosts[0]?.body as { operacao?: string }).operacao).toBe('B');
  });

  // ===========================================================================
  // CASE 2: Product with multiple variations (sizes P/M/G/GG)
  // ===========================================================================
  it('2. Product with multiple variations (sizes P/M/G/GG)', async () => {
    const { mockBling, built } = await createHarness('case02');

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-CASE-02',
      rawText:
        'Anel Solitário Ajustável\nPreço: R$ 79,90\nCusto: 28 reais\nTamanhos: P, M, G, GG\n3 de cada',
    });

    const ingRes = await ingestSignedMessage(built, rawBody);
    expect(ingRes.statusCode).toBe(200);
    const { draftId } = ingRes.json() as WhatsAppIngestResponse;
    const auth = await loginAsOperator(built);

    const draft = ProductDraftSchema.parse(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/drafts/${draftId}`,
          headers: { cookie: auth.cookieHeader },
        })
      ).json(),
    );

    expect(draft.productFormat).toBe('V');
    expect(draft.quantity).toBe(0);
    expect(draft.variations).toHaveLength(4);
    expect(draft.variations.map((v) => v.attributeValue.toUpperCase())).toEqual([
      'P',
      'M',
      'G',
      'GG',
    ]);
    expect(new Set(draft.variations.map((v) => v.sku)).size).toBe(4);
    expect(draft.variations.every((v) => v.quantity === 3)).toBe(true);

    const approveRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draft.version },
    });
    expect(approveRes.statusCode).toBe(200);
    const approved = ApproveDraftResponseSchema.parse(approveRes.json());
    expect(approved.state).toBe('COMPLETED');
    expect(approved.draft.variations.every((v) => v.blingProductId !== null)).toBe(true);
    expect(approved.draft.variations.every((v) => v.stockStatus === 'VERIFIED')).toBe(true);
    expect(approved.stockReport?.allVerified).toBe(true);
    expect(approved.stockReport?.items).toHaveLength(4);

    // Parent + 4 variation records in Bling
    const parentRecord = mockBling
      .getAllProducts()
      .find((p) => p.id === approved.blingParentProductId);
    const childRecords = mockBling
      .getAllProducts()
      .filter((p) => p.parentId === approved.blingParentProductId);
    expect(parentRecord?.formato).toBe('V');
    expect(childRecords).toHaveLength(4);
    expect(childRecords.every((c) => c.formato === 'S')).toBe(true);
  });

  // ===========================================================================
  // CASE 3: Product with multi-attribute variations (Cor + Tamanho)
  // ===========================================================================
  it('3. Product with multi-attribute variations (Cor + Tamanho)', async () => {
    const { mockBling, built } = await createHarness('case03');

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-CASE-03',
      rawText:
        'Conjunto Alfaiataria Elegante\nPreço: R$ 249,90\nCusto: 110\nCores: Preta, Branca\nTamanhos: P, M, G\n2 de cada',
    });

    const ingRes = await ingestSignedMessage(built, rawBody);
    expect(ingRes.statusCode).toBe(200);
    const { draftId } = ingRes.json() as WhatsAppIngestResponse;
    const auth = await loginAsOperator(built);

    const draft = ProductDraftSchema.parse(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/drafts/${draftId}`,
          headers: { cookie: auth.cookieHeader },
        })
      ).json(),
    );

    expect(draft.skuPrefix).toBe('CJT');
    expect(draft.productFormat).toBe('V');
    expect(draft.variations).toHaveLength(6);
    expect(draft.variations[0]?.attributes).toEqual({ Cor: 'PRETA', Tamanho: 'P' });
    expect(draft.variations[5]?.attributes).toEqual({ Cor: 'BRANCA', Tamanho: 'G' });
    // Bling multi-attribute format includes both attributes separated by ';'
    expect(draft.variations[0]?.blingVariationName).toMatch(/COR:.*PRETA.*TAMANHO:.*P/i);
    expect(new Set(draft.variations.map((v) => v.sku)).size).toBe(6);

    const approveRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve-and-send`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draft.version },
    });
    expect(approveRes.statusCode).toBe(200);
    const approved = ApproveDraftResponseSchema.parse(approveRes.json());
    expect(approved.state).toBe('COMPLETED');
    expect(approved.stockReport?.items).toHaveLength(6);
    expect(approved.stockReport?.allVerified).toBe(true);

    // Ensure deprecated variacao.atributos was NEVER sent to Bling
    const postProductReq = mockBling
      .getRecordedRequests()
      .find((r) => r.method === 'POST' && r.path === '/Api/v3/produtos');
    expect(postProductReq).toBeDefined();
    const sentVars = (postProductReq!.body as { variacoes: Array<{ variacao: Record<string, unknown> }> })
      .variacoes;
    expect(sentVars).toHaveLength(6);
    for (const v of sentVars) {
      expect(v.variacao).not.toHaveProperty('atributos');
    }
  });

  // ===========================================================================
  // CASE 4: Missing mandatory / fiscal field -> publish blocked until resolved
  // ===========================================================================
  it('4. Missing mandatory / fiscal field -> publish blocked until resolved', async () => {
    const { mockBling, built } = await createHarness('case04');

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-CASE-04',
      rawText: 'Pulseira Elo Coração\nPreço: 89,90\nCusto: 32\nEstoque: 5',
    });
    const ingRes = await ingestSignedMessage(built, rawBody);
    const { draftId } = ingRes.json() as WhatsAppIngestResponse;
    const auth = await loginAsOperator(built);

    const draft = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftId}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;

    // Clear mandatory fiscal fields NCM & Origin via PATCH
    const clearFiscalRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draft.id}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: {
        expectedVersion: draft.version,
        ncm: null,
        origin: null,
      },
    });
    expect(clearFiscalRes.statusCode).toBe(200);
    const incompleteDraft = clearFiscalRes.json() as ProductDraft;
    expect(incompleteDraft.state).toBe('NEEDS_REVIEW');
    expect(incompleteDraft.ncm).toBeNull();
    expect(incompleteDraft.origin).toBeNull();

    // Validate endpoint reports blocking fiscal issues
    const valRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/validate`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
    });
    expect(valRes.statusCode).toBe(200);
    const valJson = valRes.json() as ValidateDraftResponse;
    expect(valJson.valid).toBe(false);
    expect(valJson.blockingIssues.some((i) => i.code === 'MISSING_NCM')).toBe(true);
    expect(valJson.blockingIssues.some((i) => i.code === 'MISSING_ORIGIN')).toBe(true);

    // Attempt to approve MUST be blocked (422) with ZERO Bling product writes
    const blockedApprove = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: incompleteDraft.version },
    });
    expect(blockedApprove.statusCode).toBe(422);
    expect((blockedApprove.json() as { error: { code: string } }).error.code).toBe(
      'DRAFT_VALIDATION_FAILED',
    );
    expect(mockBling.getAllProducts()).toHaveLength(0);

    // Resolve mandatory fiscal fields -> approve succeeds!
    const fixedRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draft.id}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: {
        expectedVersion: incompleteDraft.version,
        ncm: '7117.90.00',
        origin: 0,
      },
    });
    expect(fixedRes.statusCode).toBe(200);
    const fixedDraft = fixedRes.json() as ProductDraft;

    const okApprove = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: fixedDraft.version },
    });
    expect(okApprove.statusCode).toBe(200);
    expect((okApprove.json() as ApproveDraftResponse).state).toBe('COMPLETED');
  });

  // ===========================================================================
  // CASE 5: Invalid price (<= 0 or NaN) -> rejected/blocked
  // ===========================================================================
  it('5. Invalid price (<= 0 or NaN) -> rejected/blocked', async () => {
    const { mockBling, built } = await createHarness('case05');

    // Ingest message with missing/0 price
    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-CASE-05',
      rawText: 'Brinco Gota Lisa\nEstoque: 4',
    });
    const ingRes = await ingestSignedMessage(built, rawBody);
    const { draftId } = ingRes.json() as WhatsAppIngestResponse;
    const auth = await loginAsOperator(built);

    const draft = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftId}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;
    expect(draft.price).toBe(0);

    // Negative price on PATCH -> rejected with 400 VALIDATION_ERROR
    const negPatch = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draft.id}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draft.version, price: -15 },
    });
    expect(negPatch.statusCode).toBe(400);

    // Non-numeric / NaN string price on PATCH -> rejected with 400 VALIDATION_ERROR
    const nanPatch = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draft.id}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draft.version, price: 'NaN' },
    });
    expect(nanPatch.statusCode).toBe(400);

    // Direct domain validator check for NaN price
    const nanValidation = validateProductDraft(
      { ...draft, price: Number.NaN },
      DEFAULT_BYJOYCE_DOMAIN_CONFIG,
    );
    expect(nanValidation.hasBlockingIssues).toBe(true);
    expect(nanValidation.issues.some((i) => i.code === 'INVALID_PRICE' && i.blocking)).toBe(true);

    // Approve with price === 0 -> blocked with 422 DRAFT_VALIDATION_FAILED
    const approveRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draft.version },
    });
    expect(approveRes.statusCode).toBe(422);
    expect(mockBling.getAllProducts()).toHaveLength(0);
  });

  // ===========================================================================
  // CASE 6: Negative stock -> rejected/blocked
  // ===========================================================================
  it('6. Negative stock -> rejected/blocked', async () => {
    const { mockBling, built } = await createHarness('case06');

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-CASE-06',
      rawText: 'Bracelete Liso Dourado\nPreço: 95,00\nCusto: 35\nEstoque: 3',
    });
    const ingRes = await ingestSignedMessage(built, rawBody);
    const { draftId } = ingRes.json() as WhatsAppIngestResponse;
    const auth = await loginAsOperator(built);

    const draft = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftId}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;

    // Negative parent stock rejected by API schema (400)
    const negParentRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draft.id}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draft.version, quantity: -5 },
    });
    expect(negParentRes.statusCode).toBe(400);

    // Negative variation stock rejected by API schema (400)
    const negVarRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draft.id}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: {
        expectedVersion: draft.version,
        productFormat: 'V',
        quantity: 0,
        variations: [
          {
            sku: `${draft.sku} D`,
            attributeName: 'COR',
            attributeValue: 'Dourado',
            quantity: -2,
            price: 95,
            costPrice: 35,
          },
        ],
      },
    });
    expect(negVarRes.statusCode).toBe(400);

    // Direct domain validator check blocks negative stock on parent & variation
    const valParent = validateProductDraft(
      { ...draft, quantity: -1 },
      DEFAULT_BYJOYCE_DOMAIN_CONFIG,
    );
    expect(valParent.hasBlockingIssues).toBe(true);
    expect(valParent.issues.some((i) => i.code === 'NEGATIVE_STOCK' && i.blocking)).toBe(true);
    expect(mockBling.getAllProducts()).toHaveLength(0);
  });

  // ===========================================================================
  // CASE 7: Duplicate SKU inside draft or colliding with Bling -> blocked & safe reallocation requested
  // ===========================================================================
  it('7. Duplicate SKU inside draft or colliding with Bling -> blocked & safe reallocation requested', async () => {
    const { mockBling, built } = await createHarness('case07');
    mockBling.seedProduct({ id: 3001, nome: 'Colar Existente', codigo: 'CLR-145', formato: 'S' });

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-CASE-07',
      rawText: 'Colar Pérola\nPreço: 110,00\nCusto: 40\nCores: Dourado (2), Prata (3)',
    });
    const ingRes = await ingestSignedMessage(built, rawBody);
    const { draftId } = ingRes.json() as WhatsAppIngestResponse;
    const auth = await loginAsOperator(built);

    const draft = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftId}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;
    expect(draft.sku).toBe('CLR-146');

    // 7a. Duplicate SKU inside draft (set both variations to same SKU) -> blocked with 422 DUPLICATE_SKU_IN_DRAFT
    const dupPatchRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draft.id}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: {
        expectedVersion: draft.version,
        variations: [
          {
            id: draft.variations[0]!.id,
            sku: 'CLR-146 DUP',
            attributeName: 'COR',
            attributeValue: 'Dourado',
            quantity: 2,
            price: 110,
            costPrice: 40,
          },
          {
            id: draft.variations[1]!.id,
            sku: 'CLR-146 DUP',
            attributeName: 'COR',
            attributeValue: 'Prata',
            quantity: 3,
            price: 110,
            costPrice: 40,
          },
        ],
      },
    });
    expect(dupPatchRes.statusCode).toBe(200);
    const dupDraft = dupPatchRes.json() as ProductDraft;
    expect(dupDraft.validationIssues.some((i) => i.code === 'DUPLICATE_SKU_IN_DRAFT' && i.blocking)).toBe(true);

    const dupApprove = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: dupDraft.version },
    });
    expect(dupApprove.statusCode).toBe(422);

    // Fix intra-draft duplicate SKUs
    const fixedVarsRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draft.id}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: {
        expectedVersion: dupDraft.version,
        variations: [
          {
            id: dupDraft.variations[0]!.id,
            sku: 'CLR-146 DOURADO',
            attributeName: 'COR',
            attributeValue: 'Dourado',
            quantity: 2,
            price: 110,
            costPrice: 40,
          },
          {
            id: dupDraft.variations[1]!.id,
            sku: 'CLR-146 PRATA',
            attributeName: 'COR',
            attributeValue: 'Prata',
            quantity: 3,
            price: 110,
            costPrice: 40,
          },
        ],
      },
    });
    const cleanDraft = fixedVarsRes.json() as ProductDraft;

    // 7b. Manual SKU collision appears in Bling before publish -> 409 SKU_COLLISION_IN_BLING + requiresReallocation
    mockBling.seedManualSkuCollision('CLR-146', 'Produto Cadastrado Manualmente no Bling');

    const collisionRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: cleanDraft.version },
    });
    expect(collisionRes.statusCode).toBe(409);
    const colErr = collisionRes.json() as {
      error: { code: string; details: { requiresReallocation: boolean; collidingSkus: string[] } };
    };
    expect(colErr.error.code).toBe('SKU_COLLISION_IN_BLING');
    expect(colErr.error.details.requiresReallocation).toBe(true);
    expect(colErr.error.details.collidingSkus).toContain('CLR-146');

    // Existing manual Bling product MUST NOT be overwritten
    const manualInBling = mockBling.getAllProducts().find((p) => p.codigo === 'CLR-146');
    expect(manualInBling?.nome).toBe('Produto Cadastrado Manualmente no Bling');

    // Safe reallocation via recalculate-sku -> gets CLR-147 and publishes cleanly!
    const draftAfterCollision = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draft.id}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;
    expect(draftAfterCollision.state).toBe('NEEDS_REVIEW');

    const recalcRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/recalculate-sku`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draftAfterCollision.version, forceCatalogRescan: true },
    });
    expect(recalcRes.statusCode).toBe(200);
    const reallocated = recalcRes.json() as ProductDraft;
    expect(reallocated.sku).toBe('CLR-147');

    const finalApprove = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: reallocated.version },
    });
    expect(finalApprove.statusCode).toBe(200);
    expect((finalApprove.json() as ApproveDraftResponse).state).toBe('COMPLETED');
  });

  // ===========================================================================
  // CASE 8: Numeric sequence with prefixes (1001->1002, CAM0001->CAM0002, PROD-001->PROD-002, CLR-145->CLR-146 + variation suffixes)
  // ===========================================================================
  it('8. Numeric sequence with prefixes (1001->1002, CAM0001->CAM0002, PROD-001->PROD-002, CLR-145->CLR-146 + variation suffixes)', async () => {
    // 1001 -> 1002 (pure numeric, unordered)
    expect(computeNextSequentialSku(['1001', '999', '1000'], { mode: 'numeric' }).sku).toBe('1002');
    // CAM0001 -> CAM0002 (attached prefix preserving 4-digit zero padding)
    expect(computeNextSequentialSku(['CAM0001'], { prefix: 'CAM', minDigits: 3 }).sku).toBe(
      'CAM0002',
    );
    // PROD-001 -> PROD-002 (dashed prefix)
    expect(computeNextSequentialSku(['PROD-001'], { prefix: 'PROD', minDigits: 3 }).sku).toBe(
      'PROD-002',
    );
    // Byjoyce CLR-145 -> CLR-146 (out-of-order catalog + variation SKUs ignored for parent max)
    const clrNext = computeNextSequentialSku(
      ['CLR-133', 'CLR-145', 'CLR-145 D', 'CLR-145 VERDE MUSGO', 'CLR-140', 'PLS-999'],
      { prefix: 'CLR', minDigits: 3 },
    );
    expect(clrNext.sku).toBe('CLR-146');

    // End-to-end verification via SkuSequenceService with unordered Bling catalog + variation suffixes
    const { mockBling, built } = await createHarness('case08');
    mockBling.seedProduct({ nome: 'Colar A', codigo: 'CLR-140', formato: 'S' });
    const parent145 = mockBling.seedProduct({ nome: 'Colar B', codigo: 'CLR-145', formato: 'V' });
    mockBling.seedProduct({
      parentId: parent145.id,
      nome: 'Colar B Verde Musgo',
      codigo: 'CLR-145 VERDE MUSGO',
      formato: 'S',
    });
    mockBling.seedProduct({ nome: 'Colar C', codigo: 'CLR-133', formato: 'S' });

    const alloc = await built.services.skuService.allocateForDraft({
      draftId: 'draft-seq-08',
      operationId: 'op-seq-08',
      correlationId: 'corr-seq-08',
      prefix: 'CLR',
      variations: [
        { attributeValue: 'Dourado' },
        { attributeValue: 'Prata' },
      ],
    });
    expect(alloc.parentSku).toBe('CLR-146');
    expect(alloc.variationSkus.map((v) => v.sku)).toEqual(['CLR-146 DOURADO', 'CLR-146 PRATA']);
  });

  // ===========================================================================
  // CASE 9: Two concurrent operations requesting SKUs simultaneously -> lock prevents duplicate SKU reservation
  // ===========================================================================
  it('9. Two concurrent operations requesting SKUs simultaneously -> Redis/lock prevents duplicate SKU reservation', async () => {
    const { mockBling, built } = await createHarness('case09');
    mockBling.seedProduct({ nome: 'Colar Anterior', codigo: 'CLR-145', formato: 'S' });

    const body1 = makeWhatsAppPayload({
      messageId: 'EVO-CONC-1',
      rawText: 'Colar Estrela A\nPreço: 99,90\nCusto: 40\nEstoque: 3',
    });
    const body2 = makeWhatsAppPayload({
      messageId: 'EVO-CONC-2',
      rawText: 'Colar Estrela B\nPreço: 109,90\nCusto: 42\nEstoque: 4',
    });

    const [res1, res2] = await Promise.all([
      ingestSignedMessage(built, body1),
      ingestSignedMessage(built, body2),
    ]);
    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);

    const ing1 = res1.json() as WhatsAppIngestResponse;
    const ing2 = res2.json() as WhatsAppIngestResponse;
    expect(ing1.draftId).not.toBe(ing2.draftId);

    const auth = await loginAsOperator(built);
    const [d1, d2] = await Promise.all([
      built.app
        .inject({
          method: 'GET',
          url: `/api/v1/drafts/${ing1.draftId}`,
          headers: { cookie: auth.cookieHeader },
        })
        .then((r) => r.json() as ProductDraft),
      built.app
        .inject({
          method: 'GET',
          url: `/api/v1/drafts/${ing2.draftId}`,
          headers: { cookie: auth.cookieHeader },
        })
        .then((r) => r.json() as ProductDraft),
    ]);

    expect(d1.sku).not.toBe(d2.sku);
    expect(new Set([d1.sku, d2.sku])).toEqual(new Set(['CLR-146', 'CLR-147']));
  });

  // ===========================================================================
  // CASE 10: Duplicate message from Evolution API (same messageId) -> idempotent dedup, no duplicate draft
  // ===========================================================================
  it('10. Duplicate message from Evolution API (same messageId) -> idempotent dedup, no duplicate draft', async () => {
    const { built } = await createHarness('case10');

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-DUP-MSG-10',
      rawText: 'Tornozeleira Bolinhas\nPreço: 59,90\nCusto: 20\nEstoque: 6',
    });

    const first = await ingestSignedMessage(built, rawBody);
    expect(first.statusCode).toBe(200);
    const firstJson = first.json() as WhatsAppIngestResponse;
    expect(firstJson.deduplicated).toBe(false);

    // Same messageId arrives again with a new webhook nonce & timestamp
    const second = await ingestSignedMessage(built, rawBody);
    expect(second.statusCode).toBe(200);
    const secondJson = second.json() as WhatsAppIngestResponse;
    expect(secondJson.deduplicated).toBe(true);
    expect(secondJson.operationId).toBe(firstJson.operationId);
    expect(secondJson.draftId).toBe(firstJson.draftId);

    const auth = await loginAsOperator(built);
    const listRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/drafts',
      headers: { cookie: auth.cookieHeader },
    });
    expect((listRes.json() as { total: number }).total).toBe(1);
  });

  // ===========================================================================
  // CASE 11: n8n resending the exact same signed event -> HMAC nonce replay protection & safe dedup
  // ===========================================================================
  it('11. n8n resending exact same signed event -> safe dedup; tampered payload with same nonce -> 401 REPLAY_DETECTED', async () => {
    const { built } = await createHarness('case11');

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-N8N-RETRY-11',
      rawText: 'Brinco Argola Fina\nPreço: 49,90\nCusto: 18\nEstoque: 10',
    });
    const fixedTs = String(Math.floor(Date.now() / 1000));
    const fixedNonce = 'n8n-fixed-nonce-case-11-abcdef123456';
    const headers = makeSignedHeaders(rawBody, { timestamp: fixedTs, nonce: fixedNonce });

    // 1st delivery
    const res1 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ingest/whatsapp',
      headers,
      payload: rawBody,
    });
    expect(res1.statusCode).toBe(200);
    const j1 = res1.json() as WhatsAppIngestResponse;
    expect(j1.deduplicated).toBe(false);

    // Exact retry by n8n with identical timestamp, nonce, signature & rawBody -> safe dedup (no duplicate)
    const res2 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ingest/whatsapp',
      headers,
      payload: rawBody,
    });
    expect(res2.statusCode).toBe(200);
    const j2 = res2.json() as WhatsAppIngestResponse;
    expect(j2.deduplicated).toBe(true);
    expect(j2.draftId).toBe(j1.draftId);

    // Replay attack: same nonce reused with a DIFFERENT payload (even validly signed!) -> 401 REPLAY_DETECTED
    const tamperedBody = makeWhatsAppPayload({
      messageId: 'EVO-N8N-TAMPERED-11',
      rawText: 'Brinco Argola Fina\nPreço: 1,00\nEstoque: 999',
    });
    const replayHeaders = makeSignedHeaders(tamperedBody, {
      timestamp: fixedTs,
      nonce: fixedNonce,
    });
    const replayRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ingest/whatsapp',
      headers: replayHeaders,
      payload: tamperedBody,
    });
    expect(replayRes.statusCode).toBe(401);
    expect((replayRes.json() as { error: { code: string } }).error.code).toBe('REPLAY_DETECTED');
  });

  // ===========================================================================
  // CASE 12: Expired Bling access token (HTTP 401) -> single-flight refresh with enable-jwt: 1, retries once & succeeds
  // ===========================================================================
  it('12. Expired Bling access token (HTTP 401) -> single-flight refresh with enable-jwt: 1, retries once and succeeds', async () => {
    const { mockBling, built } = await createHarness('case12');
    const auth = await loginAsOperator(built);

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-401-CASE-12',
      rawText: 'Colar Escapulário\nPreço: 139,90\nCusto: 55\nEstoque: 4',
    });
    const { draftId } = (await ingestSignedMessage(built, rawBody)).json() as WhatsAppIngestResponse;
    const draft = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftId}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;

    // Expire current access token on Bling mock server so next API call returns 401 invalid_token
    mockBling.expireAllAccessTokens();

    // Also prove single-flight refresh under concurrent 401-triggered calls
    const [depositsA, depositsB] = await Promise.all([
      built.services.blingCatalog.listDeposits({ correlationId: 'corr-12-a' }),
      built.services.blingCatalog.listDeposits({ correlationId: 'corr-12-b' }),
    ]);
    expect(depositsA.deposits.length).toBeGreaterThan(0);
    expect(depositsB.deposits.length).toBeGreaterThan(0);

    // Check /oauth/token refresh requests: ONLY ONE refresh_token call happened, WITH enable-jwt: 1!
    const oauthRequests = mockBling
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path === '/Api/v3/oauth/token');
    // 1 initial exchangeCode + 1 single-flight refresh = 2 total
    expect(oauthRequests).toHaveLength(2);
    expect(oauthRequests[1]?.headers['enable-jwt']).toBe('1');

    // Now expire again right before approve -> approve auto-refreshes, retries once, and completes!
    mockBling.expireAllAccessTokens();
    const approveRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draft.version },
    });
    expect(approveRes.statusCode).toBe(200);
    expect((approveRes.json() as ApproveDraftResponse).state).toBe('COMPLETED');
  });

  // ===========================================================================
  // CASE 13: Bling rate limit (HTTP 429 second -> backoff+jitter succeeds; day -> fails fast cleanly)
  // ===========================================================================
  it('13. Bling rate limit (HTTP 429 second -> backoff+jitter succeeds; day -> fails fast cleanly)', async () => {
    const { mockBling, built } = await createHarness('case13');
    const auth = await loginAsOperator(built);

    // 13a. 429 period='second' -> retries with backoff + jitter and succeeds!
    const bodySecond = makeWhatsAppPayload({
      messageId: 'EVO-429-SEC',
      rawText: 'Anel Cravejado\nPreço: 85,00\nCusto: 30\nEstoque: 3',
    });
    const { draftId: draftIdSec } = (
      await ingestSignedMessage(built, bodySecond)
    ).json() as WhatsAppIngestResponse;
    const draftSec = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftIdSec}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;

    mockBling.injectRateLimit('second', 1);
    const approveSec = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draftSec.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draftSec.version },
    });
    expect(approveSec.statusCode).toBe(200);
    expect((approveSec.json() as ApproveDraftResponse).state).toBe('COMPLETED');
    expect(mockBling.getRecordedRequests().some((r) => r.statusCode === 429)).toBe(true);

    // 13b. 429 period='day' -> fails fast cleanly WITHOUT spinning!
    const bodyDay = makeWhatsAppPayload({
      messageId: 'EVO-429-DAY',
      rawText: 'Anel Liso Prata\nPreço: 75,00\nCusto: 25\nEstoque: 2',
    });
    const { draftId: draftIdDay } = (
      await ingestSignedMessage(built, bodyDay)
    ).json() as WhatsAppIngestResponse;
    const draftDay = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftIdDay}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;

    const before429Count = mockBling
      .getRecordedRequests()
      .filter((r) => r.statusCode === 429).length;

    mockBling.injectRateLimit('day', 5);
    const startMs = Date.now();
    const approveDay = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draftDay.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draftDay.version },
    });
    const elapsedMs = Date.now() - startMs;

    // Must fail fast (either HTTP 429 from pre-flight collision check or FAILED saga state) with at most 1 new 429!
    expect(elapsedMs).toBeLessThan(2000);
    const after429Count = mockBling
      .getRecordedRequests()
      .filter((r) => r.statusCode === 429).length;
    expect(after429Count - before429Count).toBe(1);
    expect([200, 429]).toContain(approveDay.statusCode);
    if (approveDay.statusCode === 200) {
      expect((approveDay.json() as ApproveDraftResponse).state).toBe('FAILED');
    } else {
      expect((approveDay.json() as { error: { code: string } }).error.code).toContain(
        'TOO_MANY_REQUESTS',
      );
    }
  });

  // ===========================================================================
  // CASE 14: Timeout after POST /produtos write -> reconciles remote state via GET /produtos?codigos[]=... without creating duplicate!
  // ===========================================================================
  it('14. Timeout after POST /produtos write -> reconciles remote state via GET /produtos?codigos[]=... without creating duplicate product', async () => {
    const { mockBling, built } = await createHarness('case14', {
      envOverrides: {
        BLING_TIMEOUT_MS: 500,
      },
    });
    const auth = await loginAsOperator(built);

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-TIMEOUT-14',
      rawText: 'Colar Ponto de Luz\nPreço: 99,90\nCusto: 38\nEstoque: 7',
    });
    const { draftId, operationId } = (
      await ingestSignedMessage(built, rawBody)
    ).json() as WhatsAppIngestResponse;

    const draft = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftId}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;

    // Mock server persists the product on POST /produtos, then delays 900ms (> 500ms client timeout!)
    mockBling.injectTimeoutAfterProductWrite(900);

    const approveRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draft.version },
    });
    expect(approveRes.statusCode).toBe(200);
    const approved = ApproveDraftResponseSchema.parse(approveRes.json());
    expect(approved.state).toBe('COMPLETED');
    expect(approved.blingParentProductId).toBeGreaterThan(0);
    expect(approved.stockReport?.allVerified).toBe(true);

    // Crucial: ONLY ONE POST /produtos and ONLY ONE product in Bling (zero duplicates!)
    const postProductCalls = mockBling
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path === '/Api/v3/produtos');
    expect(postProductCalls).toHaveLength(1);
    expect(mockBling.getAllProducts().filter((p) => p.codigo === draft.sku)).toHaveLength(1);

    // Reconciliation query GET /produtos?codigos[]=...&criterio=5 MUST have executed
    const reconcileLookup = mockBling
      .getRecordedRequests()
      .filter(
        (r) =>
          r.method === 'GET' &&
          r.path === '/Api/v3/produtos' &&
          r.query.includes('codigos') &&
          r.query.includes('criterio=5'),
      );
    expect(reconcileLookup.length).toBeGreaterThanOrEqual(1);

    // Audit records OPERATION_RECONCILED
    const opDetail = OperationDetailResponseSchema.parse(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/operations/${operationId}`,
          headers: { cookie: auth.cookieHeader },
        })
      ).json(),
    );
    expect(opDetail.auditEvents.some((e) => e.eventType === 'OPERATION_RECONCILED')).toBe(true);
  });

  // ===========================================================================
  // CASE 15: Parent product created, variation fails -> persists parent ID, marks PARTIAL_SUCCESS, resumes ONLY pending variations cleanly
  // ===========================================================================
  it('15. Parent product created, variation fails -> persists parent ID, marks PARTIAL_SUCCESS, resumes ONLY pending variations cleanly', async () => {
    const { mockBling, built } = await createHarness('case15');
    const auth = await loginAsOperator(built);

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-PARTIAL-15',
      rawText: 'Brinco Coração Vazado\nPreço: 69,90\nCusto: 24\nCores: Dourado (4), Prata (6)',
    });
    const { draftId, operationId } = (
      await ingestSignedMessage(built, rawBody)
    ).json() as WhatsAppIngestResponse;

    const draft = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftId}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;
    expect(draft.variations).toHaveLength(2);

    const failedSku = draft.variations[1]!.sku;
    mockBling.injectPartialVariationFailure([failedSku]);

    const firstApprove = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draft.id}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: draft.version },
    });
    expect(firstApprove.statusCode).toBe(200);
    const partial = ApproveDraftResponseSchema.parse(firstApprove.json());
    expect(partial.state).toBe('PARTIAL_SUCCESS');
    expect(partial.blingParentProductId).toBeGreaterThan(0);
    const firstVarBlingId = partial.draft.variations[0]!.blingProductId;
    expect(firstVarBlingId).toBeGreaterThan(0);
    expect(partial.draft.variations[1]!.blingProductId).toBeNull();

    // Resume via /operations/:id/resume -> recovers ONLY pending variation without creating a second parent!
    const resumeRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/operations/${operationId}/resume`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { reason: 'Retomar variação pendente' },
    });
    expect(resumeRes.statusCode).toBe(200);
    const resumed = ApproveDraftResponseSchema.parse(resumeRes.json());
    expect(resumed.state).toBe('COMPLETED');
    expect(resumed.blingParentProductId).toBe(partial.blingParentProductId);
    expect(resumed.draft.variations[0]!.blingProductId).toBe(firstVarBlingId);
    expect(resumed.draft.variations[1]!.blingProductId).toBeGreaterThan(0);
    expect(resumed.stockReport?.allVerified).toBe(true);

    // Verify ONLY 1 POST /produtos happened (resume used PUT /produtos/:parentId) and 1 parent + 2 variations total!
    const postProducts = mockBling
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path === '/Api/v3/produtos');
    expect(postProducts).toHaveLength(1);
    expect(mockBling.getAllProducts().filter((p) => p.parentId === null)).toHaveLength(1);
    expect(
      mockBling.getAllProducts().filter((p) => p.parentId === partial.blingParentProductId),
    ).toHaveLength(2);
  });

  // ===========================================================================
  // CASE 16: Stock divergence -> bounded safe 'B' correction & re-verify; concurrent external movement -> NEEDS_MANUAL_INTERVENTION
  // ===========================================================================
  it('16. Stock divergence -> detects, applies bounded safe operacao B correction & verifies; stops on concurrent external movement (NEEDS_MANUAL_INTERVENTION)', async () => {
    // 16a. Recoverable divergence -> auto-corrected via operacao 'B' and verified
    const h1 = await createHarness('case16a');
    const auth1 = await loginAsOperator(h1.built);
    const bodyA = makeWhatsAppPayload({
      messageId: 'EVO-DIV-16A',
      rawText: 'Colar Elo Cartier\nPreço: 129,90\nCusto: 50\nEstoque: 9',
    });
    const { draftId: draftIdA } = (
      await ingestSignedMessage(h1.built, bodyA)
    ).json() as WhatsAppIngestResponse;
    const draftA = (
      await h1.built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftIdA}`,
        headers: { cookie: auth1.cookieHeader },
      })
    ).json() as ProductDraft;

    // First POST /estoques will record wrongBalance=3 instead of 9; second POST /estoques ('B' correction) succeeds with 9
    h1.mockBling.injectStockDivergence(draftA.sku, 3, 1);

    const resA = await h1.built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draftA.id}/approve`,
      headers: { cookie: auth1.cookieHeader, [CSRF_HEADER]: auth1.csrfToken },
      payload: { expectedVersion: draftA.version },
    });
    expect(resA.statusCode).toBe(200);
    const approvedA = ApproveDraftResponseSchema.parse(resA.json());
    expect(approvedA.state).toBe('COMPLETED');
    expect(approvedA.stockReport?.allVerified).toBe(true);
    expect(approvedA.stockReport?.divergencesFound).toBe(1);
    expect(approvedA.stockReport?.correctionsApplied).toBe(1);
    expect(approvedA.stockReport?.items[0]?.corrected).toBe(true);
    expect(approvedA.stockReport?.items[0]?.actual).toBe(9);

    // 16b. Concurrent external movement during correction -> halts immediately & marks NEEDS_MANUAL_INTERVENTION
    let capturedParentId: number | null = null;
    let h2MockRef: BlingMockServer | null = null;

    const h2 = await createHarness('case16b', {
      fetchFn: async (input, init) => {
        const resp = await fetch(input, init);
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (init?.method === 'POST' && urlStr.endsWith('/produtos') && resp.status === 201) {
          const cloned = resp.clone();
          const json = (await cloned.json()) as { data?: { id?: number } };
          if (json.data?.id && h2MockRef) {
            capturedParentId = json.data.id;
            // After initial divergent post (wrongBalance=2), any correction attempt will see an external balance of 4!
            h2MockRef.injectExternalMovement(capturedParentId, DEFAULT_DEPOSIT_ID, 4);
          }
        }
        return resp;
      },
    });
    h2MockRef = h2.mockBling;

    const auth2 = await loginAsOperator(h2.built);
    const bodyB = makeWhatsAppPayload({
      messageId: 'EVO-DIV-16B',
      rawText: 'Pulseira Riviera Prata\nPreço: 149,90\nCusto: 60\nEstoque: 10',
    });
    const { draftId: draftIdB } = (
      await ingestSignedMessage(h2.built, bodyB)
    ).json() as WhatsAppIngestResponse;
    const draftB = (
      await h2.built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftIdB}`,
        headers: { cookie: auth2.cookieHeader },
      })
    ).json() as ProductDraft;

    // Initial stock post writes 2 instead of 10; correction post hits externalMovement=4 -> unexpected external movement -> HALT!
    h2.mockBling.injectStockDivergence(draftB.sku, 2, 1);

    const resB = await h2.built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draftB.id}/approve`,
      headers: { cookie: auth2.cookieHeader, [CSRF_HEADER]: auth2.csrfToken },
      payload: { expectedVersion: draftB.version },
    });
    expect(resB.statusCode).toBe(200);
    const manualB = ApproveDraftResponseSchema.parse(resB.json());
    expect(capturedParentId).toBeGreaterThan(0);
    expect(manualB.state).toBe('NEEDS_MANUAL_INTERVENTION');
    expect(manualB.stockReport?.requiresManualIntervention).toBe(true);
    expect(manualB.stockReport?.allVerified).toBe(false);
    expect(manualB.stockReport?.items[0]?.status).toBe('MISMATCH');
    expect(manualB.stockReport?.items[0]?.error).toMatch(/external concurrent/i);
  });

  // ===========================================================================
  // CASE 17: Unauthorized UI / API request (no session, bad CSRF, unauthorized WhatsApp sender, bad HMAC) -> 401/403 rejected
  // ===========================================================================
  it('17. Unauthorized UI / API request (no session, bad CSRF, unauthorized WhatsApp sender, bad HMAC) -> 401/403 rejected', async () => {
    const { built } = await createHarness('case17');

    // 17a. Unauthenticated operator API calls -> 401
    for (const url of ['/api/v1/auth/me', '/api/v1/drafts', '/api/v1/operations', '/api/v1/deposits']) {
      const res = await built.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(401);
    }

    // Bad operator credentials -> 401
    const badLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'wrong-password' },
    });
    expect(badLogin.statusCode).toBe(401);

    // Ingest one valid draft first so we can test bad CSRF on PATCH
    const validBody = makeWhatsAppPayload({
      messageId: 'EVO-AUTH-17-OK',
      rawText: 'Anel Minimalista\nPreço: 65,00\nCusto: 22\nEstoque: 4',
    });
    const { draftId } = (await ingestSignedMessage(built, validBody)).json() as WhatsAppIngestResponse;

    // 17b. Valid session cookie + missing or wrong CSRF token -> 403 INVALID_CSRF_TOKEN
    const auth = await loginAsOperator(built);
    const missingCsrf = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draftId}`,
      headers: { cookie: auth.cookieHeader },
      payload: { expectedVersion: 1, name: 'Hacked' },
    });
    expect(missingCsrf.statusCode).toBe(403);
    expect((missingCsrf.json() as { error: { code: string } }).error.code).toBe(
      'INVALID_CSRF_TOKEN',
    );

    const badCsrf = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draftId}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: 'forged-csrf-token' },
      payload: { expectedVersion: 1, name: 'Hacked' },
    });
    expect(badCsrf.statusCode).toBe(403);

    // 17c. Unauthorized WhatsApp sender, group JID, fromMe=true, wrong Evolution instance -> 403
    const unauthSender = await ingestSignedMessage(
      built,
      makeWhatsAppPayload({
        messageId: 'EVO-UNAUTH-SENDER',
        remoteJid: '5511000000000@s.whatsapp.net',
        rawText: 'Colar Fake\nPreço: 10\nEstoque: 1',
      }),
    );
    expect(unauthSender.statusCode).toBe(403);

    const groupMsg = await ingestSignedMessage(
      built,
      makeWhatsAppPayload({
        messageId: 'EVO-GROUP',
        remoteJid: '120363000000000@g.us',
        rawText: 'Colar Grupo\nPreço: 10\nEstoque: 1',
      }),
    );
    expect(groupMsg.statusCode).toBe(403);

    const fromMeMsg = await ingestSignedMessage(
      built,
      makeWhatsAppPayload({
        messageId: 'EVO-FROMME',
        fromMe: true,
        rawText: 'Colar FromMe\nPreço: 10\nEstoque: 1',
      }),
    );
    expect(fromMeMsg.statusCode).toBe(403);

    const wrongInstance = await ingestSignedMessage(
      built,
      makeWhatsAppPayload({
        messageId: 'EVO-WRONG-INST',
        instance: 'rogue-instance',
        rawText: 'Colar Rogue\nPreço: 10\nEstoque: 1',
      }),
    );
    expect(wrongInstance.statusCode).toBe(403);

    // 17d. Bad HMAC signature, missing HMAC headers, and expired timestamp -> 401
    const badHmac = await ingestSignedMessage(built, validBody, {
      secret: 'completely-wrong-hmac-secret-0000000000000000',
    });
    expect(badHmac.statusCode).toBe(401);

    const missingHmac = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ingest/whatsapp',
      headers: { 'content-type': 'application/json' },
      payload: validBody,
    });
    expect(missingHmac.statusCode).toBe(401);

    const expiredTs = String(Math.floor(Date.now() / 1000) - 600);
    const expiredHmac = await ingestSignedMessage(built, validBody, { timestamp: expiredTs });
    expect(expiredHmac.statusCode).toBe(401);
    expect((expiredHmac.json() as { error: { code: string } }).error.code).toBe(
      'EXPIRED_HMAC_TIMESTAMP',
    );
  });

  // ===========================================================================
  // CASE 18: Attempting to submit/publish a draft modified after approval (stale revision/hash) or editing while COMMITTING -> 409
  // ===========================================================================
  it('18. Submitting draft with stale revision/hash or editing while COMMITTING -> blocked with 409', async () => {
    const { built } = await createHarness('case18');
    const auth = await loginAsOperator(built);

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-LOCK-18',
      rawText: 'Colar Cadeado\nPreço: 119,90\nCusto: 45\nEstoque: 5',
    });
    const { draftId, operationId } = (
      await ingestSignedMessage(built, rawBody)
    ).json() as WhatsAppIngestResponse;

    const v1 = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftId}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;

    // Operator edits price -> advances to v2 with new draftHash
    const patchRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draftId}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: v1.version, price: 149.9 },
    });
    expect(patchRes.statusCode).toBe(200);
    const v2 = patchRes.json() as ProductDraft;
    expect(v2.version).toBe(2);
    expect(v2.draftHash).not.toBe(v1.draftHash);

    // 18a. Stale version on approve -> 409 DRAFT_VERSION_CONFLICT
    const staleVersionApprove = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draftId}/approve`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: v1.version },
    });
    expect(staleVersionApprove.statusCode).toBe(409);
    expect((staleVersionApprove.json() as { error: { code: string } }).error.code).toBe(
      'DRAFT_VERSION_CONFLICT',
    );

    // 18b. Current version but STALE draftHash -> 409 DRAFT_MODIFIED_AFTER_APPROVAL
    const staleHashApprove = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draftId}/approve-and-send`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: {
        expectedVersion: v2.version,
        expectedDraftHash: v1.draftHash,
      },
    });
    expect(staleHashApprove.statusCode).toBe(409);
    expect((staleHashApprove.json() as { error: { code: string } }).error.code).toBe(
      'DRAFT_MODIFIED_AFTER_APPROVAL',
    );

    // 18c. Editing OR cancelling while COMMITTING -> 409 DRAFT_NOT_EDITABLE / DRAFT_CANNOT_CANCEL
    built.services.repos.operations.transitionState(operationId, 'APPROVED');
    built.services.repos.operations.transitionState(operationId, 'COMMITTING');
    built.services.repos.drafts.saveExecutionState({ ...v2, state: 'COMMITTING' });

    const editWhileCommitting = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/drafts/${draftId}`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: v2.version, name: 'Tentativa Durante Commit' },
    });
    expect(editWhileCommitting.statusCode).toBe(409);
    expect((editWhileCommitting.json() as { error: { code: string } }).error.code).toBe(
      'DRAFT_NOT_EDITABLE',
    );

    const cancelWhileCommitting = await built.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draftId}/cancel`,
      headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
      payload: { expectedVersion: v2.version },
    });
    expect(cancelWhileCommitting.statusCode).toBe(409);
    expect((cancelWhileCommitting.json() as { error: { code: string } }).error.code).toBe(
      'DRAFT_CANNOT_CANCEL',
    );
  });

  // ===========================================================================
  // CASE 19: Backend restart mid-operation (re-instantiate buildApp against same SQLite WAL file after partial commit) -> intact & resumes cleanly
  // ===========================================================================
  it('19. Backend restart mid-operation against same SQLite WAL file -> state & audit intact, resumes cleanly', async () => {
    const dbPath = createTempDbPath('case19-restart');
    cleanupFns.push(() => fs.rmSync(path.dirname(dbPath), { recursive: true, force: true }));

    const mockBling = new BlingMockServer({
      clientId: TEST_CLIENT_ID,
      clientSecret: TEST_CLIENT_SECRET,
    });
    await mockBling.start();
    cleanupFns.push(() => mockBling.stop());

    const sharedEnv = {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      SQLITE_DB_PATH: dbPath,
      REDIS_URL: 'memory://',
      ALLOW_INMEMORY_REDIS_FALLBACK: 'true',
      ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      INGEST_HMAC_SECRET: TEST_HMAC_SECRET,
      WHATSAPP_ALLOWED_SENDERS: AUTHORIZED_SENDER,
      EVOLUTION_ALLOWED_INSTANCE: ALLOWED_INSTANCE,
      OPERATOR_ADMIN_USERNAME: 'admin',
      OPERATOR_ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
      OPERATOR_SESSION_SECRET: TEST_SESSION_SECRET,
      BLING_API_BASE_URL: mockBling.baseUrl,
      BLING_OAUTH_AUTHORIZE_URL: mockBling.oauthAuthorizeUrl,
      BLING_OAUTH_TOKEN_URL: mockBling.oauthTokenUrl,
      BLING_OAUTH_REVOKE_URL: mockBling.oauthRevokeUrl,
      BLING_CLIENT_ID: TEST_CLIENT_ID,
      BLING_CLIENT_SECRET: TEST_CLIENT_SECRET,
    };

    // Boot instance 1
    const inst1 = await buildApp({
      env: sharedEnv,
      blingRateLimiterOptions: { sleepFn: async () => undefined },
      disableRateLimit: true,
    });
    await inst1.services.blingOAuth.exchangeCode('case19-auth-code');

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-RESTART-19',
      rawText: 'Colar Camadas\nPreço: 159,90\nCusto: 62\nCores: Dourado (5), Prata (3)',
    });
    const { operationId, draftId } = (
      await ingestSignedMessage(inst1, rawBody)
    ).json() as WhatsAppIngestResponse;
    const auth1 = await loginAsOperator(inst1);
    const draft1 = (
      await inst1.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftId}`,
        headers: { cookie: auth1.cookieHeader },
      })
    ).json() as ProductDraft;

    // Cause partial commit (parent + 1st variation created, 2nd variation fails)
    mockBling.injectPartialVariationFailure([draft1.variations[1]!.sku]);
    const partialRes = await inst1.app.inject({
      method: 'POST',
      url: `/api/v1/drafts/${draftId}/approve`,
      headers: { cookie: auth1.cookieHeader, [CSRF_HEADER]: auth1.csrfToken },
      payload: { expectedVersion: draft1.version },
    });
    const partialJson = ApproveDraftResponseSchema.parse(partialRes.json());
    expect(partialJson.state).toBe('PARTIAL_SUCCESS');

    const auditCountBeforeRestart = (
      await inst1.app.inject({
        method: 'GET',
        url: `/api/v1/operations/${operationId}/audit`,
        headers: { cookie: auth1.cookieHeader },
      })
    ).json() as { items: unknown[] };
    expect(auditCountBeforeRestart.items.length).toBeGreaterThanOrEqual(5);

    // SIMULATE CRASH / RESTART: close instance 1 completely (fresh memory store, same SQLite WAL file)
    await inst1.close();
    mockBling.resetFaults();

    const inst2 = await buildApp({
      env: sharedEnv,
      blingRateLimiterOptions: { sleepFn: async () => undefined },
      disableRateLimit: true,
    });
    cleanupFns.push(() => inst2.close());

    // Verify OAuth tokens, operation state, and audit trail survived restart in SQLite WAL
    const auth2 = await loginAsOperator(inst2);
    const oauthAfter = (
      await inst2.app.inject({
        method: 'GET',
        url: '/api/v1/oauth/bling/status',
        headers: { cookie: auth2.cookieHeader },
      })
    ).json() as { connected: boolean; connectionState: string };
    expect(oauthAfter.connected).toBe(true);
    expect(oauthAfter.connectionState).toBe('CONNECTED');

    const opBeforeResume = OperationDetailResponseSchema.parse(
      (
        await inst2.app.inject({
          method: 'GET',
          url: `/api/v1/operations/${operationId}`,
          headers: { cookie: auth2.cookieHeader },
        })
      ).json(),
    );
    expect(opBeforeResume.operation.state).toBe('PARTIAL_SUCCESS');
    expect(opBeforeResume.operation.blingParentProductId).toBe(partialJson.blingParentProductId);
    expect(opBeforeResume.auditEvents.length).toBe(auditCountBeforeRestart.items.length);

    // Resume on instance 2 -> completes cleanly!
    const resumeRes = await inst2.app.inject({
      method: 'POST',
      url: `/api/v1/operations/${operationId}/resume`,
      headers: { cookie: auth2.cookieHeader, [CSRF_HEADER]: auth2.csrfToken },
      payload: { reason: 'Retomada após reinicialização do backend' },
    });
    expect(resumeRes.statusCode).toBe(200);
    const resumed = ApproveDraftResponseSchema.parse(resumeRes.json());
    expect(resumed.state).toBe('COMPLETED');
    expect(resumed.blingParentProductId).toBe(partialJson.blingParentProductId);
    expect(resumed.stockReport?.allVerified).toBe(true);
  });

  // ===========================================================================
  // CASE 20: Full recovery of partial registration without duplicating any product or stock entry + full security audit of logs/audit/SQLite
  // ===========================================================================
  it('20. Full recovery without duplicating product/stock + security audit (ZERO tokens/secrets leaked & append-only audit verified)', async () => {
    const { mockBling, built } = await createHarness('case20');
    const auth = await loginAsOperator(built);

    const rawBody = makeWhatsAppPayload({
      messageId: 'EVO-RECOVERY-SEC-20',
      rawText:
        'Conjunto Luxo Pedraria\nPreço: R$ 219,90\nCusto: 85\nCores: Dourado (4), Prata (5), Rose (2)',
    });
    const { operationId, draftId } = (
      await ingestSignedMessage(built, rawBody)
    ).json() as WhatsAppIngestResponse;

    const draft = (
      await built.app.inject({
        method: 'GET',
        url: `/api/v1/drafts/${draftId}`,
        headers: { cookie: auth.cookieHeader },
      })
    ).json() as ProductDraft;
    expect(draft.variations).toHaveLength(3);

    // Step 1: Partial failure on the 3rd variation
    mockBling.injectPartialVariationFailure([draft.variations[2]!.sku]);
    const step1 = ApproveDraftResponseSchema.parse(
      (
        await built.app.inject({
          method: 'POST',
          url: `/api/v1/drafts/${draftId}/approve-and-send`,
          headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
          payload: { expectedVersion: draft.version, expectedDraftHash: draft.draftHash },
        })
      ).json(),
    );
    expect(step1.state).toBe('PARTIAL_SUCCESS');

    // Step 2: Resume completes 3rd variation & syncs all 3 variations' stock cleanly
    const step2 = ApproveDraftResponseSchema.parse(
      (
        await built.app.inject({
          method: 'POST',
          url: `/api/v1/operations/${operationId}/resume`,
          headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
          payload: { reason: 'Recuperação completa' },
        })
      ).json(),
    );
    expect(step2.state).toBe('COMPLETED');
    expect(step2.stockReport?.allVerified).toBe(true);

    // Step 3: Calling /resume AGAIN on COMPLETED operation is idempotent -> ZERO extra products or stock posts!
    const stockPostsBeforeIdempotentResume = mockBling
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path === '/Api/v3/estoques').length;

    const step3 = ApproveDraftResponseSchema.parse(
      (
        await built.app.inject({
          method: 'POST',
          url: `/api/v1/operations/${operationId}/resume`,
          headers: { cookie: auth.cookieHeader, [CSRF_HEADER]: auth.csrfToken },
          payload: { reason: 'Retry duplicado' },
        })
      ).json(),
    );
    expect(step3.state).toBe('COMPLETED');

    const stockPostsAfterIdempotentResume = mockBling
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path === '/Api/v3/estoques').length;
    expect(stockPostsAfterIdempotentResume).toBe(stockPostsBeforeIdempotentResume);
    expect(stockPostsAfterIdempotentResume).toBe(3); // Exactly 1 stock post per variation!

    // Verify Bling has EXACTLY 1 parent + 3 variations (zero duplicates)
    expect(mockBling.getAllProducts().filter((p) => p.parentId === null)).toHaveLength(1);
    expect(
      mockBling.getAllProducts().filter((p) => p.parentId === step2.blingParentProductId),
    ).toHaveLength(3);

    // --- COMPREHENSIVE SECURITY AUDIT ---
    const opDetailRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/operations/${operationId}`,
      headers: { cookie: auth.cookieHeader },
    });
    const oauthStatusRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/oauth/bling/status',
      headers: { cookie: auth.cookieHeader },
    });
    const auditRows = built.services.sqlite.db
      .prepare('SELECT * FROM audit_events')
      .all();
    const tokenRows = built.services.sqlite.db
      .prepare('SELECT access_token_ciphertext, refresh_token_ciphertext FROM bling_tokens')
      .all() as Array<{ access_token_ciphertext: string; refresh_token_ciphertext: string }>;

    // 1. Bling tokens in SQLite MUST be encrypted (never plaintext JWT/refresh token)
    expect(tokenRows).toHaveLength(1);
    expect(tokenRows[0]!.access_token_ciphertext).not.toContain('eyJ');
    expect(tokenRows[0]!.refresh_token_ciphertext).not.toContain('mock-refresh-');

    // 2. ZERO secrets/tokens in HTTP responses or SQLite audit_events!
    const combinedAuditDump = [
      opDetailRes.body,
      oauthStatusRes.body,
      JSON.stringify(auditRows),
    ].join('\n');

    const forbiddenSecrets = [
      TEST_CLIENT_SECRET,
      TEST_HMAC_SECRET,
      TEST_SESSION_SECRET,
      TEST_ADMIN_PASSWORD,
      TEST_ENCRYPTION_KEY,
      auth.rawSessionCookie,
      'mock-refresh-',
      'eyJ', // JWT header prefix
      'Basic ',
      'Bearer ',
    ];
    for (const secret of forbiddenSecrets) {
      expect(combinedAuditDump).not.toContain(secret);
    }

    // 3. Verify append-only immutability on audit_events
    const firstAuditId = (auditRows[0] as { id: string }).id;
    expect(() => {
      built.services.sqlite.db
        .prepare('UPDATE audit_events SET summary = ? WHERE id = ?')
        .run('tampered', firstAuditId);
    }).toThrow(/append-only/i);
    expect(() => {
      built.services.sqlite.db
        .prepare('DELETE FROM audit_events WHERE id = ?')
        .run(firstAuditId);
    }).toThrow(/append-only/i);
  });
});
