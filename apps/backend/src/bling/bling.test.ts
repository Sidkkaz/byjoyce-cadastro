import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BYJOYCE_DOMAIN_CONFIG,
  StockConsistencyReportSchema,
  type ProductDraft,
} from '@byjoyce/shared';
import {
  BlingApiError,
  BlingCatalogService,
  BlingHttpClient,
  BlingMockServer,
  BlingOAuthService,
  BlingProductService,
  BlingRateLimiter,
  BlingStockService,
  InMemoryBlingLockProvider,
  InMemoryBlingRateLimitStore,
  InMemoryBlingTokenStore,
  decryptSecret,
  encryptSecret,
  sanitizeForAudit,
  type BlingAuditEntry,
  type BlingAuditLogger,
  type BlingConfig,
} from './index.js';

const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeTestConfig(mock: BlingMockServer, overrides: Partial<BlingConfig> = {}): BlingConfig {
  return {
    apiBaseUrl: mock.baseUrl,
    oauthAuthorizeUrl: mock.oauthAuthorizeUrl,
    oauthTokenUrl: mock.oauthTokenUrl,
    oauthRevokeUrl: mock.oauthRevokeUrl,
    clientId: 'mock-client-id',
    clientSecret: 'mock-client-secret',
    redirectUri: 'http://localhost:3001/api/v1/oauth/bling/callback',
    encryptionKeyHex: TEST_ENCRYPTION_KEY,
    enableJwt: true,
    timeoutMs: 5_000,
    rateLimitPerSecond: 3,
    maxRequestsPerDay: 115_000,
    proactiveRefreshBufferSeconds: 300,
    defaultDepositId: null,
    maxStockCorrectionAttempts: 2,
    accountKey: 'default',
    ...overrides,
  };
}

function makeSampleDraft(overrides: Partial<ProductDraft> = {}): ProductDraft {
  const now = new Date().toISOString();
  return {
    id: 'draft-1',
    operationId: 'op-1',
    version: 1,
    state: 'APPROVED',
    name: 'Colar Elo Dourado',
    sku: 'CLR-146',
    skuPrefix: 'CLR',
    skuOrigin: 'BLING_AUTO_SEQUENCE',
    productFormat: 'V',
    productType: 'P',
    situation: 'A',
    unit: 'UN',
    brand: 'By joyce',
    price: 129.9,
    costPrice: 45,
    quantity: 0,
    netWeightKg: 0.05,
    grossWeightKg: 0.05,
    dimensionsCm: { width: 11, height: 6, depth: 16, unitCode: 1 },
    ncm: '7117.90.00',
    cest: '28.058.00',
    origin: 0,
    gtin: null,
    shortDescription: '<p>.</p>',
    complementaryDescription: null,
    observations: null,
    categoryId: null,
    depositId: 14886872001,
    itemsPerBox: 1,
    volumes: 1,
    crossDockingDays: 0,
    freeShipping: false,
    condition: 1,
    productionType: 'T',
    spedItemType: '00',
    media: [],
    variations: [
      {
        id: 'var-1',
        sku: 'CLR-146 D',
        skuSuffix: 'D',
        skuOrigin: 'BLING_AUTO_SEQUENCE',
        attributeName: 'COR',
        attributeValue: 'DOURADO',
        attributes: { COR: 'DOURADO' },
        blingVariationName: 'COR:DOURADO',
        order: 1,
        quantity: 5,
        price: 129.9,
        costPrice: 45,
        netWeightKg: 0.05,
        grossWeightKg: 0.05,
        gtin: null,
        cloneParentInfo: true,
        inheritedFields: [],
        overriddenFields: [],
        pendingFields: [],
        blingProductId: null,
        stockStatus: 'PENDING',
        stockMovementId: null,
        stockVerifiedQuantity: null,
        stockError: null,
      },
      {
        id: 'var-2',
        sku: 'CLR-146 P',
        skuSuffix: 'P',
        skuOrigin: 'BLING_AUTO_SEQUENCE',
        attributeName: 'COR',
        attributeValue: 'PRATA',
        attributes: { COR: 'PRATA' },
        blingVariationName: 'COR:PRATA',
        order: 2,
        quantity: 8,
        price: 129.9,
        costPrice: 45,
        netWeightKg: 0.05,
        grossWeightKg: 0.05,
        gtin: null,
        cloneParentInfo: true,
        inheritedFields: [],
        overriddenFields: [],
        pendingFields: [],
        blingProductId: null,
        stockStatus: 'PENDING',
        stockMovementId: null,
        stockVerifiedQuantity: null,
        stockError: null,
      },
    ],
    inheritedFields: [],
    overriddenFields: [],
    pendingFields: [],
    draftHash: 'hash-1',
    confidence: 'HIGH',
    parserEngine: 'deterministic',
    validationIssues: [],
    rawMessageText: 'Colar Elo Dourado 129,90 custo 45 dourado 5 prata 8',
    senderJid: '5511999999999@s.whatsapp.net',
    senderName: 'Joyce',
    whatsappMessageId: 'wamid-1',
    blingParentProductId: null,
    simpleStockStatus: 'PENDING',
    simpleStockMovementId: null,
    simpleStockVerifiedQuantity: null,
    simpleStockError: null,
    approvedBy: 'admin',
    approvedAt: now,
    expiresAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

class MemoryAuditCollector implements BlingAuditLogger {
  public readonly entries: BlingAuditEntry[] = [];
  public log(entry: BlingAuditEntry): void {
    this.entries.push(entry);
  }
}

describe('Bling API v3 Integration Module', () => {
  const mock = new BlingMockServer();

  beforeAll(async () => {
    await mock.start();
  });

  afterAll(async () => {
    await mock.stop();
  });

  beforeEach(() => {
    mock.resetAll();
  });

  // --------------------------------------------------------------------------
  // 1. Crypto & Redaction
  // --------------------------------------------------------------------------
  describe('crypto.ts', () => {
    it('encrypts and decrypts large JWT tokens with AES-256-GCM and unique random IVs', () => {
      const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${'a'.repeat(2400)}.sig`;
      const c1 = encryptSecret(fakeJwt, TEST_ENCRYPTION_KEY);
      const c2 = encryptSecret(fakeJwt, TEST_ENCRYPTION_KEY);

      expect(c1).not.toBe(fakeJwt);
      expect(c1).not.toBe(c2);
      expect(c1.startsWith('v1:')).toBe(true);
      expect(decryptSecret(c1, TEST_ENCRYPTION_KEY)).toBe(fakeJwt);
      expect(decryptSecret(c2, TEST_ENCRYPTION_KEY)).toBe(fakeJwt);
    });

    it('throws when ciphertext is tampered or wrong key is supplied', () => {
      const ct = encryptSecret('secret-token', TEST_ENCRYPTION_KEY);
      const tampered = `${ct.slice(0, -2)}AA`;
      expect(() => decryptSecret(tampered, TEST_ENCRYPTION_KEY)).toThrow();
      const wrongKey = 'f'.repeat(64);
      expect(() => decryptSecret(ct, wrongKey)).toThrow();
    });

    it('sanitizes secrets, Bearer/Basic headers, and raw JWTs for audit logs', () => {
      const rawJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123';
      const cleaned = sanitizeForAudit({
        authorization: `Bearer ${rawJwt}`,
        access_token: rawJwt,
        refresh_token: 'ref-123',
        client_secret: 'super-secret',
        nested: { note: `Bearer ${rawJwt}`, rawJwt, safe: 'CLR-146' },
      }) as Record<string, unknown>;

      const json = JSON.stringify(cleaned);
      expect(json).not.toContain(rawJwt);
      expect(json).not.toContain('ref-123');
      expect(json).not.toContain('super-secret');
      expect(json).toContain('CLR-146');
    });
  });

  // --------------------------------------------------------------------------
  // 2. Rate Limiter & IP-Block Guards
  // --------------------------------------------------------------------------
  describe('rate-limiter.ts', () => {
    it('enforces OAuth /oauth/token burst guard well below 20/60s IP block', async () => {
      const limiter = new BlingRateLimiter({
        maxOAuthTokenRequestsPerMinute: 3,
        store: new InMemoryBlingRateLimitStore(),
        sleepFn: async () => undefined,
      });

      await limiter.acquireOAuthTokenSlot('/oauth/token');
      await limiter.acquireOAuthTokenSlot('/oauth/token');
      await limiter.acquireOAuthTokenSlot('/oauth/token');

      await expect(limiter.acquireOAuthTokenSlot('/oauth/token')).rejects.toMatchObject({
        blingType: 'LOCAL_OAUTH_PROTECTION',
        httpStatus: 429,
      });
    });

    it('trips error-burst circuit breaker and fails fast on daily quota exhaustion', async () => {
      const limiter = new BlingRateLimiter({
        errorBurstThresholdPer10s: 3,
        circuitOpenDurationMs: 10_000,
        store: new InMemoryBlingRateLimitStore(),
        sleepFn: async () => undefined,
      });

      await limiter.recordError(500);
      await limiter.recordError(500);
      expect(await limiter.isCircuitOpen()).toBe(false);
      await limiter.recordError(500);
      expect(await limiter.isCircuitOpen()).toBe(true);

      await expect(limiter.acquireApiSlot('/produtos', 'GET')).rejects.toMatchObject({
        blingType: 'LOCAL_CIRCUIT_OPEN',
      });

      const limiterDay = new BlingRateLimiter({
        maxRequestsPerDay: 2,
        store: new InMemoryBlingRateLimitStore(),
        sleepFn: async () => undefined,
      });
      await limiterDay.acquireApiSlot('/produtos', 'GET');
      await limiterDay.acquireApiSlot('/produtos', 'GET');
      await expect(limiterDay.acquireApiSlot('/produtos', 'GET')).rejects.toMatchObject({
        category: 'RATE_LIMIT_DAY',
        retryable: false,
      });
    });
  });

  // --------------------------------------------------------------------------
  // 3. OAuth 2.0 + JWT + Single-Flight Refresh
  // --------------------------------------------------------------------------
  describe('oauth.ts', () => {
    it('completes Authorization Code flow with CSRF state validation, enable-jwt: 1, and encrypted persistence', async () => {
      const tokenStore = new InMemoryBlingTokenStore();
      const audit = new MemoryAuditCollector();
      const oauth = new BlingOAuthService({
        config: makeTestConfig(mock),
        tokenStore,
        lockProvider: new InMemoryBlingLockProvider(),
        rateLimiter: new BlingRateLimiter({ sleepFn: async () => undefined }),
        auditLogger: audit,
      });

      const { authorizeUrl, state } = await oauth.buildAuthorizeUrl();
      expect(authorizeUrl).toContain('response_type=code');
      expect(authorizeUrl).toContain(`state=${state}`);

      // Invalid state must be rejected
      await expect(
        oauth.handleCallback({ code: 'valid-code-1', state: 'wrong-state' }),
      ).rejects.toMatchObject({ blingType: 'INVALID_OAUTH_STATE' });

      // Valid callback succeeds
      const status = await oauth.handleCallback({ code: 'valid-code-1', state });
      expect(status.connected).toBe(true);
      expect(status.connectionState).toBe('CONNECTED');
      expect(status.refreshTokenPresent).toBe(true);

      // Reused state is rejected (CSRF / replay protection)
      await expect(
        oauth.handleCallback({ code: 'valid-code-2', state }),
      ).rejects.toMatchObject({ blingType: 'INVALID_OAUTH_STATE' });

      // Stored tokens are encrypted at rest (not plaintext JWT)
      const stored = await tokenStore.getToken('default');
      expect(stored).not.toBeNull();
      expect(stored!.accessTokenCiphertext.startsWith('v1:')).toBe(true);
      const decrypted = decryptSecret(stored!.accessTokenCiphertext, TEST_ENCRYPTION_KEY);
      expect(decrypted.startsWith('eyJ')).toBe(true);

      // Verify enable-jwt: 1 was sent to /oauth/token
      const tokenCalls = mock
        .getRecordedRequests()
        .filter((r) => r.path === '/Api/v3/oauth/token');
      expect(tokenCalls).toHaveLength(1);
      expect(tokenCalls[0]!.headers['enable-jwt']).toBe('1');

      // Audit entries contain ZERO secrets
      const auditBlob = JSON.stringify(audit.entries);
      expect(auditBlob).not.toContain(decrypted);
      expect(auditBlob).not.toContain('mock-client-secret');
    });

    it('coalesces concurrent token refreshes via single-flight lock (only 1 /oauth/token call)', async () => {
      const tokenStore = new InMemoryBlingTokenStore();
      const oauth = new BlingOAuthService({
        config: makeTestConfig(mock),
        tokenStore,
        lockProvider: new InMemoryBlingLockProvider(),
        rateLimiter: new BlingRateLimiter({ sleepFn: async () => undefined }),
      });

      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-singleflight', state });

      // Expire token timestamp locally
      const stored = (await tokenStore.getToken('default'))!;
      await tokenStore.saveToken({
        ...stored,
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
      });

      const results = await Promise.all([
        oauth.getValidAccessToken(),
        oauth.getValidAccessToken(),
        oauth.getValidAccessToken(),
        oauth.getValidAccessToken(),
        oauth.getValidAccessToken(),
      ]);

      expect(new Set(results).size).toBe(1);
      const tokenCalls = mock
        .getRecordedRequests()
        .filter((r) => r.path === '/Api/v3/oauth/token');
      // 1 for initial exchange + 1 for all 5 concurrent refreshes
      expect(tokenCalls).toHaveLength(2);
    });

    it('marks connection NEEDS_REAUTH when refresh fails terminally (invalid_grant)', async () => {
      const tokenStore = new InMemoryBlingTokenStore();
      const oauth = new BlingOAuthService({
        config: makeTestConfig(mock),
        tokenStore,
        rateLimiter: new BlingRateLimiter({ sleepFn: async () => undefined }),
      });

      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-reauth', state });
      mock.injectFailRefreshTerminally(true);

      await expect(
        oauth.getValidAccessToken({}, { forceRefresh: true }),
      ).rejects.toMatchObject({ category: 'AUTH_REAUTH_REQUIRED' });

      const status = await oauth.getStatus();
      expect(status.connectionState).toBe('NEEDS_REAUTH');
      expect(status.connected).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // 4. HTTP Client (401 refresh+retry once, 429 second vs day, legacy URL guard)
  // --------------------------------------------------------------------------
  describe('client.ts', () => {
    function createWiredStack(overrides: Partial<BlingConfig> = {}) {
      const config = makeTestConfig(mock, overrides);
      const tokenStore = new InMemoryBlingTokenStore();
      const rateLimiter = new BlingRateLimiter({
        requestsPerSecond: 3,
        sleepFn: async () => undefined,
      });
      const audit = new MemoryAuditCollector();
      const oauth = new BlingOAuthService({
        config,
        tokenStore,
        rateLimiter,
        auditLogger: audit,
      });
      const client = new BlingHttpClient({
        config,
        oauthService: oauth,
        rateLimiter,
        sleepFn: async () => undefined,
        baseBackoffMs: 10,
      });
      const catalog = new BlingCatalogService({ client, config, auditLogger: audit });
      const products = new BlingProductService({ client, catalog, auditLogger: audit });
      const stock = new BlingStockService({ client, config, auditLogger: audit });
      return { config, tokenStore, rateLimiter, audit, oauth, client, catalog, products, stock };
    }

    it('rejects legacy bling.com.br/Api/v3 base URL at construction', () => {
      const stack = createWiredStack();
      expect(
        () =>
          new BlingHttpClient({
            config: makeTestConfig(mock, { apiBaseUrl: 'https://bling.com.br/Api/v3' }),
            oauthService: stack.oauth,
            rateLimiter: stack.rateLimiter,
          }),
      ).toThrow(/Invalid Bling API base URL/);
    });

    it('auto-refreshes once on 401 expired token and retries request cleanly', async () => {
      const { oauth, catalog } = createWiredStack();
      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-401-retry', state });

      // Server rejects current access token as expired
      mock.expireAllAccessTokens();

      const res = await catalog.listDeposits();
      expect(res.deposits.length).toBeGreaterThan(0);
      expect(res.defaultDeposit?.id).toBe(14886872001);
    });

    it('retries 429 period=second with backoff and fails fast on 429 period=day', async () => {
      const { oauth, catalog } = createWiredStack();
      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-429', state });

      mock.injectRateLimit('second', 2);
      const deposits = await catalog.listDeposits();
      expect(deposits.deposits.length).toBe(2);

      mock.injectRateLimit('day', 1);
      await expect(catalog.listDeposits()).rejects.toMatchObject({
        category: 'RATE_LIMIT_DAY',
        retryable: false,
      });
    });

    // ------------------------------------------------------------------------
    // 5. Catalog Scanning (pagination + variations)
    // ------------------------------------------------------------------------
    it('scans ALL pages of products AND variations exhaustively', async () => {
      const { oauth, catalog } = createWiredStack();
      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-catalog', state });

      mock.seedProduct({ nome: 'Colar A', codigo: 'CLR-100', formato: 'S' });
      const parent = mock.seedProduct({ nome: 'Colar B', codigo: 'CLR-145', formato: 'V' });
      mock.seedProduct({
        parentId: parent.id,
        nome: 'Colar B Dourado',
        codigo: 'CLR-145 D',
        formato: 'S',
        variacaoNome: 'COR:DOURADO',
      });
      mock.seedProduct({
        parentId: parent.id,
        nome: 'Colar B Prata',
        codigo: 'CLR-145 P',
        formato: 'S',
        variacaoNome: 'COR:PRATA',
      });
      mock.seedProduct({ nome: 'Brinco C', codigo: 'BRN-050', formato: 'S', situacao: 'I' });

      const scan = await catalog.listAllCatalogSkus({}, { limite: 2 });
      expect(scan.skus).toEqual(['BRN-050', 'CLR-100', 'CLR-145', 'CLR-145 D', 'CLR-145 P']);
      expect(scan.pagesFetched).toBeGreaterThanOrEqual(3);

      const found = await catalog.findBySkus(['CLR-145', 'CLR-145 D', 'NON-EXISTENT']);
      expect(found.map((f) => f.codigo).sort()).toEqual(['CLR-145', 'CLR-145 D']);
    });

    // ------------------------------------------------------------------------
    // 6. Product Creation, Timeout Reconciliation & Partial Recovery
    // ------------------------------------------------------------------------
    it('creates parent + variations, resolves authoritative variationId <-> SKU via GET /produtos/variacoes/{id}, and never sends deprecated atributos', async () => {
      const { oauth, products } = createWiredStack();
      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-prod-create', state });

      const draft = makeSampleDraft();
      const res = await products.createOrReconcileProduct(draft, DEFAULT_BYJOYCE_DOMAIN_CONFIG);

      expect(res.parentBlingId).toBeGreaterThan(0);
      expect(res.reconciledFromExisting).toBe(false);
      expect(res.missingVariationSkus).toEqual([]);
      expect(res.variations).toHaveLength(2);
      expect(res.variations.map((v) => v.sku)).toEqual(['CLR-146 D', 'CLR-146 P']);
      expect(res.variations[0]!.blingProductId).not.toBe(res.variations[1]!.blingProductId);

      // Verify POST /produtos payload had NO `variacao.atributos` and NO `midia`
      const postReq = mock
        .getRecordedRequests()
        .find((r) => r.method === 'POST' && r.path === '/Api/v3/produtos');
      expect(postReq).toBeDefined();
      const body = postReq!.body as Record<string, unknown>;
      expect(body.midia).toBeUndefined();
      const vars = body.variacoes as Array<Record<string, unknown>>;
      expect(vars).toHaveLength(2);
      expect((vars[0]!.variacao as Record<string, unknown>).atributos).toBeUndefined();
      expect(vars[0]!.formato).toBe('S');
    });

    it('reconciles remote product after timeout-after-write WITHOUT creating duplicate', async () => {
      const { oauth, products } = createWiredStack({ timeoutMs: 80 });
      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-timeout-write', state });

      // Mock writes product to store FIRST, then sleeps 250ms (> 80ms client timeout)
      mock.injectTimeoutAfterProductWrite(250);

      const draft = makeSampleDraft();
      const res = await products.createOrReconcileProduct(draft, DEFAULT_BYJOYCE_DOMAIN_CONFIG);

      expect(res.reconciledFromExisting).toBe(true);
      expect(res.parentBlingId).toBeGreaterThan(0);
      expect(res.variations).toHaveLength(2);
      expect(res.missingVariationSkus).toEqual([]);

      // Strictly ONE parent and TWO variations exist in Bling (zero duplicates!)
      const all = mock.getAllProducts();
      expect(all.filter((p) => p.codigo === 'CLR-146')).toHaveLength(1);
      expect(all.filter((p) => p.codigo === 'CLR-146 D')).toHaveLength(1);
      expect(all.filter((p) => p.codigo === 'CLR-146 P')).toHaveLength(1);
    });

    it('recovers partial variation failure on resume without duplicating existing parent or variations', async () => {
      const { oauth, products } = createWiredStack();
      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-partial-var', state });

      // Simulate CLR-146 P failing during initial POST /produtos
      mock.injectPartialVariationFailure(['CLR-146 P']);

      const draft = makeSampleDraft();
      const firstRun = await products.createOrReconcileProduct(
        draft,
        DEFAULT_BYJOYCE_DOMAIN_CONFIG,
      );

      expect(firstRun.parentBlingId).toBeGreaterThan(0);
      expect(firstRun.variations.map((v) => v.sku)).toEqual(['CLR-146 D']);
      expect(firstRun.missingVariationSkus).toEqual(['CLR-146 P']);
      const existingDId = firstRun.variations[0]!.blingProductId;

      // Resume with persisted parentBlingId -> creates ONLY missing CLR-146 P via PUT preserving CLR-146 D
      const resumedDraft = makeSampleDraft({ blingParentProductId: firstRun.parentBlingId });
      const secondRun = await products.createOrReconcileProduct(
        resumedDraft,
        DEFAULT_BYJOYCE_DOMAIN_CONFIG,
      );

      expect(secondRun.parentBlingId).toBe(firstRun.parentBlingId);
      expect(secondRun.missingVariationSkus).toEqual([]);
      expect(secondRun.variations).toHaveLength(2);
      const varD = secondRun.variations.find((v) => v.sku === 'CLR-146 D')!;
      const varP = secondRun.variations.find((v) => v.sku === 'CLR-146 P')!;
      expect(varD.blingProductId).toBe(existingDId);
      expect(varD.alreadyExisted).toBe(true);
      expect(varP.alreadyExisted).toBe(false);

      // Still zero duplicates in mock Bling store
      expect(mock.getAllProducts().filter((p) => p.codigo === 'CLR-146')).toHaveLength(1);
      expect(mock.getAllProducts().filter((p) => p.codigo === 'CLR-146 D')).toHaveLength(1);
      expect(mock.getAllProducts().filter((p) => p.codigo === 'CLR-146 P')).toHaveLength(1);
    });

    it('blocks product mapping when mandatory fiscal field (NCM or origin) is missing', () => {
      const { products } = createWiredStack();
      const missingNcm = makeSampleDraft({ ncm: null });
      expect(() =>
        products.mapDraftToCreatePayload(missingNcm, DEFAULT_BYJOYCE_DOMAIN_CONFIG),
      ).toThrow(BlingApiError);

      const missingOrigin = makeSampleDraft({ origin: null });
      expect(() =>
        products.mapDraftToCreatePayload(missingOrigin, DEFAULT_BYJOYCE_DOMAIN_CONFIG),
      ).toThrow(BlingApiError);
    });

    // ------------------------------------------------------------------------
    // 7. Stock Sync, Verification, Auto-Correction & Manual Intervention Halts
    // ------------------------------------------------------------------------
    it('syncs stock via POST /estoques (operacao=B), verifies via GET /estoques/saldos/{depositId}, and auto-corrects bounded divergence', async () => {
      const { oauth, products, stock } = createWiredStack();
      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-stock-correct', state });

      const draft = makeSampleDraft();
      const created = await products.createOrReconcileProduct(draft, DEFAULT_BYJOYCE_DOMAIN_CONFIG);
      const varD = created.variations.find((v) => v.sku === 'CLR-146 D')!;
      const varP = created.variations.find((v) => v.sku === 'CLR-146 P')!;

      // Inject 1-time divergence on CLR-146 P (first POST lands 3 instead of 8; correction fixes to 8)
      mock.injectStockDivergence('CLR-146 P', 3, 1);

      const result = await stock.syncAndVerifyStock({
        operationId: 'op-stock-1',
        depositId: 14886872001,
        items: [
          {
            sku: varD.sku,
            blingProductId: varD.blingProductId,
            parentBlingId: created.parentBlingId,
            draftVariationId: varD.draftVariationId,
            depositId: 14886872001,
            expectedQuantity: 5,
            price: 129.9,
            costPrice: 45,
          },
          {
            sku: varP.sku,
            blingProductId: varP.blingProductId,
            parentBlingId: created.parentBlingId,
            draftVariationId: varP.draftVariationId,
            depositId: 14886872001,
            expectedQuantity: 8,
            price: 129.9,
            costPrice: 45,
          },
        ],
      });

      expect(() => StockConsistencyReportSchema.parse(result.report)).not.toThrow();
      expect(result.report.allVerified).toBe(true);
      expect(result.report.divergencesFound).toBe(1);
      expect(result.report.correctionsApplied).toBe(1);
      expect(result.report.requiresManualIntervention).toBe(false);

      const itemD = result.report.items.find((i) => i.sku === 'CLR-146 D')!;
      const itemP = result.report.items.find((i) => i.sku === 'CLR-146 P')!;
      expect(itemD.status).toBe('VERIFIED');
      expect(itemD.actual).toBe(5);
      expect(itemP.status).toBe('CORRECTED');
      expect(itemP.actual).toBe(8);
      expect(itemP.corrected).toBe(true);
    });

    it('halts auto-correction immediately and flags NEEDS_MANUAL_INTERVENTION on concurrent sale/reservation', async () => {
      const { oauth, products, stock } = createWiredStack();
      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-stock-concurrent', state });

      const draft = makeSampleDraft({ productFormat: 'S', variations: [], quantity: 10 });
      const created = await products.createOrReconcileProduct(draft, DEFAULT_BYJOYCE_DOMAIN_CONFIG);

      // Simulate concurrent reservation (2 units reserved by an order)
      mock.setStockBalance(created.parentBlingId, 14886872001, 10, 2);

      const result = await stock.syncAndVerifyStock({
        operationId: 'op-stock-concurrent',
        depositId: 14886872001,
        items: [
          {
            sku: draft.sku,
            blingProductId: created.parentBlingId,
            depositId: 14886872001,
            expectedQuantity: 10,
            price: 129.9,
            costPrice: 45,
          },
        ],
      });

      expect(result.report.allVerified).toBe(false);
      expect(result.report.requiresManualIntervention).toBe(true);
      expect(result.report.items[0]!.status).toBe('MISMATCH');
      expect(result.report.items[0]!.corrected).toBe(false);
    });

    it('verifies balance after POST /estoques timeout instead of blindly double-posting', async () => {
      const { oauth, products, stock } = createWiredStack({ timeoutMs: 80 });
      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-stock-timeout', state });

      const draft = makeSampleDraft({ productFormat: 'S', variations: [], quantity: 12 });
      const created = await products.createOrReconcileProduct(draft, DEFAULT_BYJOYCE_DOMAIN_CONFIG);

      // Stock POST writes 12 FIRST, then delays 250ms (> 80ms timeout)
      mock.injectTimeoutAfterStockWrite(250);

      const result = await stock.syncAndVerifyStock({
        operationId: 'op-stock-timeout',
        depositId: 14886872001,
        items: [
          {
            sku: draft.sku,
            blingProductId: created.parentBlingId,
            depositId: 14886872001,
            expectedQuantity: 12,
          },
        ],
      });

      expect(result.report.allVerified).toBe(true);
      expect(result.report.requiresManualIntervention).toBe(false);
      expect(result.report.items[0]!.actual).toBe(12);
      expect(result.report.items[0]!.status).toBe('VERIFIED');

      // Strictly ONE POST /estoques was sent (no blind duplicate!)
      const stockPosts = mock
        .getRecordedRequests()
        .filter((r) => r.method === 'POST' && r.path === '/Api/v3/estoques');
      expect(stockPosts).toHaveLength(1);
    });

    it('halts auto-correction on unexpected external concurrent stock drift', async () => {
      const { oauth, products, stock } = createWiredStack();
      const { state } = await oauth.buildAuthorizeUrl();
      await oauth.handleCallback({ code: 'code-stock-drift', state });

      const draft = makeSampleDraft({ productFormat: 'S', variations: [], quantity: 10 });
      const created = await products.createOrReconcileProduct(draft, DEFAULT_BYJOYCE_DOMAIN_CONFIG);

      // Initial POST lands 7 (divergence); correction lands 4 (external movement happened!)
      mock.injectStockDivergence(created.parentBlingId, 7, 1);
      mock.injectExternalMovement(created.parentBlingId, 14886872001, 4);

      const result = await stock.syncAndVerifyStock({
        operationId: 'op-stock-drift',
        depositId: 14886872001,
        items: [
          {
            sku: draft.sku,
            blingProductId: created.parentBlingId,
            depositId: 14886872001,
            expectedQuantity: 10,
          },
        ],
      });

      expect(result.report.allVerified).toBe(false);
      expect(result.report.requiresManualIntervention).toBe(true);
      expect(result.report.items[0]!.status).toBe('MISMATCH');
      expect(result.items[0]!.correctionAttempts).toBe(1); // Halted immediately after detecting external drift!
    });
  });
});
