import type {
  AuditEventType,
  BlingDeposit,
  BlingErrorCategory,
  BlingErrorField,
  BlingNormalizedError,
  BlingOAuthConnectionState,
  BlingProductFormat,
  BlingProductSituation,
  BlingProductType,
  StockConsistencyItem,
  StockConsistencyReport,
  StockSyncStatus,
} from '@byjoyce/shared';

// ============================================================================
// Configuration
// ============================================================================

export interface BlingConfig {
  /** Must be https://api.bling.com.br/Api/v3 in production (overridable for mock/tests). */
  apiBaseUrl: string;
  /** Default: https://www.bling.com.br/Api/v3/oauth/authorize */
  oauthAuthorizeUrl: string;
  /** Default: https://api.bling.com.br/Api/v3/oauth/token */
  oauthTokenUrl: string;
  /** Default: https://api.bling.com.br/Api/v3/oauth/revoke */
  oauthRevokeUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** 32-byte hex string (64 hex chars) for AES-256-GCM token encryption at rest. */
  encryptionKeyHex: string;
  /** Sends `enable-jwt: 1` on token exchange, refresh, and all API calls. Default: true. */
  enableJwt: boolean;
  /** HTTP request timeout in ms. Default: 15000. */
  timeoutMs: number;
  /** Conservative req/s limit safely below Bling's 3 req/s hard cap. Default: 2.5. */
  rateLimitPerSecond: number;
  /** Daily request cap safely below Bling's 120,000 req/day cap. Default: 115000. */
  maxRequestsPerDay: number;
  /** Proactive refresh buffer in seconds before access_token expiry. Default: 600 (10m). */
  proactiveRefreshBufferSeconds: number;
  /** Optional default deposit ID; resolved via GET /depositos if null. */
  defaultDepositId: number | null;
  /** Max bounded auto-correction attempts per SKU during stock verification. Default: 2. */
  maxStockCorrectionAttempts: number;
  /** Account key for multi-account extensibility. Default: 'default'. */
  accountKey: string;
}

export interface BlingRequestContext {
  correlationId?: string;
  operationId?: string | null;
  draftId?: string | null;
  accountKey?: string;
}

// ============================================================================
// Persistence, Locking, Rate Limit & Audit Dependency Interfaces
// ============================================================================

export interface BlingEncryptedTokenRecord {
  accountKey: string;
  connectionState: BlingOAuthConnectionState;
  /** AES-256-GCM encrypted ciphertext (must support >= 4096 chars for JWT tokens). */
  accessTokenCiphertext: string;
  /** AES-256-GCM encrypted ciphertext. */
  refreshTokenCiphertext: string;
  tokenType: string;
  scope: string;
  /** ISO-8601 UTC timestamp when access_token expires. */
  expiresAt: string;
  /** ISO-8601 UTC timestamp when refresh_token expires (~30 days). */
  refreshExpiresAt: string | null;
  lastRefreshedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface BlingOAuthStateRecord {
  state: string;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  metadata?: Record<string, unknown>;
}

export interface BlingTokenStore {
  getToken(accountKey?: string): Promise<BlingEncryptedTokenRecord | null>;
  saveToken(record: BlingEncryptedTokenRecord): Promise<void>;
  updateConnectionState(
    accountKey: string,
    state: BlingOAuthConnectionState,
    lastError: string | null,
  ): Promise<void>;
  deleteToken(accountKey?: string): Promise<void>;
  saveOAuthState(record: BlingOAuthStateRecord): Promise<void>;
  /**
   * Atomically validates that `state` exists, is unexpired, and has not been used yet,
   * marks it as used, and returns the record; otherwise returns null.
   */
  consumeOAuthState(state: string): Promise<BlingOAuthStateRecord | null>;
}

export interface BlingLockProvider {
  /**
   * Acquires a lock for `key` with `ttlMs`. Returns an opaque lock token if acquired, or null if busy.
   */
  acquire(key: string, ttlMs: number): Promise<string | null>;
  /**
   * Releases lock only if `token` still matches current owner.
   */
  release(key: string, token: string): Promise<boolean>;
}

export interface BlingRateLimitStore {
  /**
   * Increments a counter for `key` with expiration `windowMs` (set when key is newly created).
   * Returns current count and remaining window TTL in ms.
   */
  incrementWindow(key: string, windowMs: number): Promise<{ count: number; ttlMs: number }>;
  getWindowCount(key: string): Promise<number>;
  setFlag(key: string, value: string, ttlMs: number): Promise<void>;
  getFlag(key: string): Promise<string | null>;
}

export interface BlingAuditEntry {
  eventType: AuditEventType;
  correlationId: string;
  operationId?: string | null;
  draftId?: string | null;
  summary: string;
  metadata?: Record<string, unknown>;
}

export interface BlingAuditLogger {
  log(entry: BlingAuditEntry): Promise<void> | void;
}

export interface BlingFetchFn {
  (input: string | URL, init?: RequestInit): Promise<Response>;
}

// ============================================================================
// Structured Bling API Error
// ============================================================================

export class BlingApiError extends Error implements BlingNormalizedError {
  public readonly httpStatus: number;
  public readonly category: BlingErrorCategory;
  public readonly blingType: string;
  public readonly description: string;
  public readonly retryable: boolean;
  public readonly requiresReconciliation: boolean;
  public readonly fields?: BlingErrorField[];
  public readonly endpoint: string;
  public readonly method: string;
  public readonly limit?: number;
  public readonly period?: 'second' | 'day';
  public readonly retryAfterMs?: number;

  constructor(params: {
    httpStatus: number;
    category: BlingErrorCategory;
    blingType: string;
    message: string;
    description: string;
    retryable: boolean;
    requiresReconciliation: boolean;
    fields?: BlingErrorField[];
    endpoint: string;
    method: string;
    limit?: number;
    period?: 'second' | 'day';
    retryAfterMs?: number;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = 'BlingApiError';
    this.httpStatus = params.httpStatus;
    this.category = params.category;
    this.blingType = params.blingType;
    this.description = params.description;
    this.retryable = params.retryable;
    this.requiresReconciliation = params.requiresReconciliation;
    this.fields = params.fields;
    this.endpoint = params.endpoint;
    this.method = params.method;
    this.limit = params.limit;
    this.period = params.period;
    this.retryAfterMs = params.retryAfterMs;
  }

  public toNormalized(): BlingNormalizedError {
    return {
      httpStatus: this.httpStatus,
      category: this.category,
      blingType: this.blingType,
      message: this.message,
      description: this.description,
      retryable: this.retryable,
      requiresReconciliation: this.requiresReconciliation,
      fields: this.fields,
    };
  }
}

// ============================================================================
// Catalog, Product & Stock Service Output Contracts
// ============================================================================

export interface BlingCatalogSkuEntry {
  id: number;
  parentId: number | null;
  sku: string;
  name: string;
  type: BlingProductType;
  situation: BlingProductSituation;
  format: BlingProductFormat;
  isVariation: boolean;
}

export interface BlingCatalogScanResult {
  entries: BlingCatalogSkuEntry[];
  skus: string[];
  pagesFetched: number;
  parentVariationsInspected: number;
  scannedAt: string;
}

export interface BlingDepositResolutionResult {
  deposits: BlingDeposit[];
  defaultDeposit: BlingDeposit | null;
}

export interface BlingResolvedVariationMapping {
  draftVariationId?: string;
  sku: string;
  blingProductId: number;
  blingVariationName: string;
  alreadyExisted: boolean;
}

export interface BlingProductCreateExecutionResult {
  parentBlingId: number;
  parentSku: string;
  productFormat: 'S' | 'V';
  reconciledFromExisting: boolean;
  /** Authoritative variationId <-> SKU map resolved via GET /produtos/variacoes/{parentId}. */
  variations: BlingResolvedVariationMapping[];
  /** Variations from the draft that still could not be created/resolved (triggers PARTIAL_SUCCESS). */
  missingVariationSkus: string[];
  warnings: string[];
}

export interface BlingStockSyncItemInput {
  sku: string;
  blingProductId: number;
  parentBlingId?: number | null;
  draftVariationId?: string | null;
  depositId: number;
  expectedQuantity: number;
  price?: number;
  costPrice?: number;
  observations?: string;
}

export interface BlingStockItemExecutionDetail {
  sku: string;
  blingProductId: number;
  parentBlingId: number | null;
  draftVariationId: string | null;
  depositId: number;
  expectedQuantity: number;
  initialObservedQuantity: number | null;
  actualQuantity: number | null;
  actualVirtualQuantity: number | null;
  movementId: number | null;
  correctionAttempts: number;
  corrected: boolean;
  stockSyncStatus: StockSyncStatus;
  consistencyItem: StockConsistencyItem;
  requiresManualIntervention: boolean;
  reason: string | null;
}

export interface BlingStockSyncExecutionResult {
  report: StockConsistencyReport;
  items: BlingStockItemExecutionDetail[];
}

// ============================================================================
// In-Memory Reference Implementations (Tests & Local Dev)
// ============================================================================

export class InMemoryBlingTokenStore implements BlingTokenStore {
  private readonly tokens = new Map<string, BlingEncryptedTokenRecord>();
  private readonly states = new Map<string, BlingOAuthStateRecord>();

  public async getToken(accountKey = 'default'): Promise<BlingEncryptedTokenRecord | null> {
    const record = this.tokens.get(accountKey);
    return record ? { ...record } : null;
  }

  public async saveToken(record: BlingEncryptedTokenRecord): Promise<void> {
    this.tokens.set(record.accountKey, { ...record });
  }

  public async updateConnectionState(
    accountKey: string,
    state: BlingOAuthConnectionState,
    lastError: string | null,
  ): Promise<void> {
    const existing = this.tokens.get(accountKey);
    if (existing) {
      this.tokens.set(accountKey, {
        ...existing,
        connectionState: state,
        lastError,
        updatedAt: new Date().toISOString(),
      });
    } else {
      this.tokens.set(accountKey, {
        accountKey,
        connectionState: state,
        accessTokenCiphertext: '',
        refreshTokenCiphertext: '',
        tokenType: 'Bearer',
        scope: '',
        expiresAt: new Date(0).toISOString(),
        refreshExpiresAt: null,
        lastRefreshedAt: null,
        lastError,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  public async deleteToken(accountKey = 'default'): Promise<void> {
    this.tokens.delete(accountKey);
  }

  public async saveOAuthState(record: BlingOAuthStateRecord): Promise<void> {
    this.states.set(record.state, { ...record });
  }

  public async consumeOAuthState(state: string): Promise<BlingOAuthStateRecord | null> {
    const existing = this.states.get(state);
    if (!existing) return null;
    if (existing.usedAt !== null) return null;
    if (Date.now() > Date.parse(existing.expiresAt)) {
      this.states.delete(state);
      return null;
    }
    const consumed: BlingOAuthStateRecord = {
      ...existing,
      usedAt: new Date().toISOString(),
    };
    this.states.set(state, consumed);
    return { ...consumed };
  }
}

export class InMemoryBlingLockProvider implements BlingLockProvider {
  private readonly locks = new Map<string, { token: string; expiresAt: number }>();

  public async acquire(key: string, ttlMs: number): Promise<string | null> {
    const now = Date.now();
    const existing = this.locks.get(key);
    if (existing && existing.expiresAt > now) {
      return null;
    }
    const token = `${now}-${Math.random().toString(36).slice(2)}`;
    this.locks.set(key, { token, expiresAt: now + ttlMs });
    return token;
  }

  public async release(key: string, token: string): Promise<boolean> {
    const existing = this.locks.get(key);
    if (!existing || existing.token !== token) {
      return false;
    }
    this.locks.delete(key);
    return true;
  }
}

export class InMemoryBlingRateLimitStore implements BlingRateLimitStore {
  private readonly windows = new Map<string, { count: number; expiresAt: number }>();
  private readonly flags = new Map<string, { value: string; expiresAt: number }>();

  public async incrementWindow(
    key: string,
    windowMs: number,
  ): Promise<{ count: number; ttlMs: number }> {
    const now = Date.now();
    const existing = this.windows.get(key);
    if (!existing || existing.expiresAt <= now) {
      const expiresAt = now + windowMs;
      this.windows.set(key, { count: 1, expiresAt });
      return { count: 1, ttlMs: windowMs };
    }
    existing.count += 1;
    return { count: existing.count, ttlMs: Math.max(1, existing.expiresAt - now) };
  }

  public async getWindowCount(key: string): Promise<number> {
    const now = Date.now();
    const existing = this.windows.get(key);
    if (!existing || existing.expiresAt <= now) {
      this.windows.delete(key);
      return 0;
    }
    return existing.count;
  }

  public async setFlag(key: string, value: string, ttlMs: number): Promise<void> {
    this.flags.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  public async getFlag(key: string): Promise<string | null> {
    const existing = this.flags.get(key);
    if (!existing || existing.expiresAt <= Date.now()) {
      this.flags.delete(key);
      return null;
    }
    return existing.value;
  }
}

export class NoopBlingAuditLogger implements BlingAuditLogger {
  public log(_entry: BlingAuditEntry): void {
    // intentionally no-op
  }
}
