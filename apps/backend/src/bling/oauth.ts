import {
  BLING_HEADERS,
  BlingErrorResponseSchema,
  BlingOAuthTokenResponseSchema,
  type BlingOAuthAuthorizeResponse,
  type BlingOAuthStatusResponse,
  type BlingOAuthTokenResponse,
} from '@byjoyce/shared';
import {
  decryptSecret,
  encryptSecret,
  generateRandomState,
  sanitizeForAudit,
} from './crypto.js';
import { BlingRateLimiter } from './rate-limiter.js';
import {
  BlingApiError,
  InMemoryBlingLockProvider,
  InMemoryBlingTokenStore,
  NoopBlingAuditLogger,
  type BlingAuditLogger,
  type BlingConfig,
  type BlingEncryptedTokenRecord,
  type BlingFetchFn,
  type BlingLockProvider,
  type BlingRequestContext,
  type BlingTokenStore,
} from './types.js';

const OAUTH_STATE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const REFRESH_TOKEN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000; // Bling documented 30 days
const REFRESH_LOCK_TTL_MS = 20_000;

export interface BlingOAuthServiceDeps {
  config: BlingConfig;
  tokenStore?: BlingTokenStore;
  lockProvider?: BlingLockProvider;
  rateLimiter?: BlingRateLimiter;
  auditLogger?: BlingAuditLogger;
  fetchFn?: BlingFetchFn;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface BlingOAuthCallbackInput {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Manages Bling API v3 OAuth 2.0 Authorization Code flow with JWT (`enable-jwt: 1`),
 * AES-256-GCM encrypted token persistence, CSRF `state` verification, single-use `code` protection,
 * and single-flight distributed locking around token refreshes.
 */
export class BlingOAuthService {
  private readonly config: BlingConfig;
  private readonly tokenStore: BlingTokenStore;
  private readonly lockProvider: BlingLockProvider;
  private readonly rateLimiter: BlingRateLimiter;
  private readonly auditLogger: BlingAuditLogger;
  private readonly fetchFn: BlingFetchFn;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  /** In-process single-flight refresh promises keyed by accountKey. */
  private readonly inFlightRefreshes = new Map<string, Promise<string>>();
  /** In-process guard so an authorization `code` is NEVER sent twice (reuse revokes user in Bling!). */
  private readonly consumedAuthCodes = new Set<string>();

  constructor(deps: BlingOAuthServiceDeps) {
    this.config = deps.config;
    this.tokenStore = deps.tokenStore ?? new InMemoryBlingTokenStore();
    this.lockProvider = deps.lockProvider ?? new InMemoryBlingLockProvider();
    this.rateLimiter = deps.rateLimiter ?? new BlingRateLimiter();
    this.auditLogger = deps.auditLogger ?? new NoopBlingAuditLogger();
    this.fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
    this.nowFn = deps.nowFn ?? Date.now;
    this.sleepFn = deps.sleepFn ?? defaultSleep;
  }

  private getBasicAuthHeader(): string {
    const encoded = Buffer.from(
      `${this.config.clientId}:${this.config.clientSecret}`,
      'utf8',
    ).toString('base64');
    return `Basic ${encoded}`;
  }

  /**
   * Builds the official Bling OAuth 2.0 authorize URL with a cryptographically random CSRF `state`.
   * Persists the `state` so `handleCallback` can verify and consume it atomically.
   */
  public async buildAuthorizeUrl(
    metadata?: Record<string, unknown>,
  ): Promise<BlingOAuthAuthorizeResponse> {
    const state = generateRandomState(24);
    const now = this.nowFn();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + OAUTH_STATE_TTL_MS).toISOString();

    await this.tokenStore.saveOAuthState({
      state,
      createdAt,
      expiresAt,
      usedAt: null,
      metadata,
    });

    const url = new URL(this.config.oauthAuthorizeUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('state', state);

    return {
      authorizeUrl: url.toString(),
      state,
      expiresAt,
    };
  }

  /**
   * Handles the OAuth callback from Bling:
   * - Rejects callback errors (`access_denied`, `app_inativo`, `UNAUTHORIZED_ERROR`)
   * - Validates and atomically consumes CSRF `state`
   * - Protects single-use authorization `code` from accidental replay
   * - Exchanges `code` server-to-server for JWT tokens (`enable-jwt: 1`)
   */
  public async handleCallback(
    input: BlingOAuthCallbackInput,
    ctx: BlingRequestContext = {},
  ): Promise<BlingOAuthStatusResponse> {
    const correlationId = ctx.correlationId ?? `oauth-${this.nowFn()}`;

    if (input.error) {
      await this.auditLogger.log({
        eventType: 'BLING_OAUTH_FAILED',
        correlationId,
        operationId: ctx.operationId ?? null,
        draftId: ctx.draftId ?? null,
        summary: `Bling OAuth callback returned error: ${input.error}`,
        metadata: sanitizeForAudit({
          error: input.error,
          errorDescription: input.errorDescription ?? '',
        }) as Record<string, unknown>,
      });
      throw new BlingApiError({
        httpStatus: 400,
        category: 'AUTH_REAUTH_REQUIRED',
        blingType: input.error,
        message: `Bling OAuth authorization failed: ${input.error}`,
        description: input.errorDescription ?? 'Authorization was denied or failed on Bling.',
        retryable: false,
        requiresReconciliation: false,
        endpoint: this.config.oauthAuthorizeUrl,
        method: 'GET',
      });
    }

    if (!input.state || !input.code) {
      throw new BlingApiError({
        httpStatus: 400,
        category: 'VALIDATION',
        blingType: 'INVALID_OAUTH_CALLBACK',
        message: 'Missing required OAuth callback parameters (code or state).',
        description: 'Both authorization code and CSRF state are mandatory.',
        retryable: false,
        requiresReconciliation: false,
        endpoint: this.config.oauthTokenUrl,
        method: 'POST',
      });
    }

    const stateRecord = await this.tokenStore.consumeOAuthState(input.state);
    if (!stateRecord) {
      await this.auditLogger.log({
        eventType: 'BLING_OAUTH_FAILED',
        correlationId,
        summary: 'Bling OAuth callback rejected due to invalid, expired, or reused CSRF state.',
      });
      throw new BlingApiError({
        httpStatus: 400,
        category: 'VALIDATION',
        blingType: 'INVALID_OAUTH_STATE',
        message: 'Invalid, expired, or already used OAuth CSRF state.',
        description: 'Aborting OAuth flow to prevent CSRF or replay attacks.',
        retryable: false,
        requiresReconciliation: false,
        endpoint: this.config.oauthTokenUrl,
        method: 'POST',
      });
    }

    if (this.consumedAuthCodes.has(input.code)) {
      throw new BlingApiError({
        httpStatus: 400,
        category: 'VALIDATION',
        blingType: 'AUTHORIZATION_CODE_ALREADY_USED',
        message: 'Authorization code was already submitted.',
        description:
          'Bling authorization codes are strictly single-use; re-sending would revoke the user.',
        retryable: false,
        requiresReconciliation: false,
        endpoint: this.config.oauthTokenUrl,
        method: 'POST',
      });
    }
    this.consumedAuthCodes.add(input.code);
    // Keep memory bounded
    if (this.consumedAuthCodes.size > 1000) {
      const oldest = this.consumedAuthCodes.values().next().value;
      if (oldest) this.consumedAuthCodes.delete(oldest);
    }

    await this.exchangeCode(input.code, { ...ctx, correlationId });
    return this.getStatus(ctx.accountKey);
  }

  /**
   * Exchanges a single-use authorization_code for JWT access + refresh tokens via POST /Api/v3/oauth/token.
   */
  public async exchangeCode(
    code: string,
    ctx: BlingRequestContext = {},
  ): Promise<BlingEncryptedTokenRecord> {
    const accountKey = ctx.accountKey ?? this.config.accountKey;
    const correlationId = ctx.correlationId ?? `oauth-exchange-${this.nowFn()}`;

    await this.rateLimiter.acquireOAuthTokenSlot(this.config.oauthTokenUrl);

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
    });

    const tokenData = await this.postTokenEndpoint(body, correlationId, 'exchange');
    const saved = await this.persistTokens(accountKey, tokenData, false);

    await this.auditLogger.log({
      eventType: 'BLING_OAUTH_CONNECTED',
      correlationId,
      operationId: ctx.operationId ?? null,
      draftId: ctx.draftId ?? null,
      summary: 'Bling OAuth connected and encrypted JWT tokens persisted.',
      metadata: {
        accountKey,
        tokenType: saved.tokenType,
        expiresAt: saved.expiresAt,
        enableJwt: this.config.enableJwt,
      },
    });

    return saved;
  }

  /**
   * Returns a valid plaintext Bearer access token.
   * - Proactively refreshes before expiry (`proactiveRefreshBufferSeconds`)
   * - Uses in-process coalescing + distributed lock to guarantee single-flight refresh
   *   and prevent concurrent 401 storms against `/oauth/token` (20 req/60s = 60m IP block!)
   */
  public async getValidAccessToken(
    ctx: BlingRequestContext = {},
    options: { forceRefresh?: boolean } = {},
  ): Promise<string> {
    const accountKey = ctx.accountKey ?? this.config.accountKey;
    const record = await this.tokenStore.getToken(accountKey);

    if (!record || record.connectionState === 'DISCONNECTED' || !record.accessTokenCiphertext) {
      throw new BlingApiError({
        httpStatus: 401,
        category: 'AUTH_REAUTH_REQUIRED',
        blingType: 'NOT_CONNECTED',
        message: 'Bling OAuth is not connected.',
        description: 'Authorize the Bling application before executing API calls.',
        retryable: false,
        requiresReconciliation: false,
        endpoint: this.config.oauthTokenUrl,
        method: 'POST',
      });
    }

    if (record.connectionState === 'NEEDS_REAUTH') {
      throw new BlingApiError({
        httpStatus: 401,
        category: 'AUTH_REAUTH_REQUIRED',
        blingType: 'NEEDS_REAUTH',
        message: 'Bling OAuth connection requires manual re-authorization.',
        description: record.lastError ?? 'Previous token refresh failed terminally.',
        retryable: false,
        requiresReconciliation: false,
        endpoint: this.config.oauthTokenUrl,
        method: 'POST',
      });
    }

    const now = this.nowFn();
    const expiresAtMs = Date.parse(record.expiresAt);
    const bufferMs = this.config.proactiveRefreshBufferSeconds * 1000;
    const needsRefresh = options.forceRefresh === true || Number.isNaN(expiresAtMs) || now + bufferMs >= expiresAtMs;

    if (!needsRefresh) {
      return this.safeDecrypt(record.accessTokenCiphertext, accountKey);
    }

    return this.refreshAccessTokenSingleFlight(accountKey, record.updatedAt, ctx);
  }

  /**
   * Coalesces concurrent refreshes in-process and coordinates across processes with `BlingLockProvider`.
   */
  public async refreshAccessTokenSingleFlight(
    accountKey = this.config.accountKey,
    observedUpdatedAt?: string,
    ctx: BlingRequestContext = {},
  ): Promise<string> {
    const existingPromise = this.inFlightRefreshes.get(accountKey);
    if (existingPromise) {
      return existingPromise;
    }

    const refreshPromise = this.executeLockedRefresh(accountKey, observedUpdatedAt, ctx).finally(
      () => {
        this.inFlightRefreshes.delete(accountKey);
      },
    );
    this.inFlightRefreshes.set(accountKey, refreshPromise);
    return refreshPromise;
  }

  private async executeLockedRefresh(
    accountKey: string,
    observedUpdatedAt: string | undefined,
    ctx: BlingRequestContext,
  ): Promise<string> {
    const correlationId = ctx.correlationId ?? `oauth-refresh-${this.nowFn()}`;
    const lockKey = `bling:oauth:refresh:${accountKey}`;

    let lockToken: string | null = null;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      lockToken = await this.lockProvider.acquire(lockKey, REFRESH_LOCK_TTL_MS);
      if (lockToken) break;
      await this.sleepFn(150);

      // Re-check if another process already completed the refresh while we waited
      const latestWhileWaiting = await this.tokenStore.getToken(accountKey);
      if (
        latestWhileWaiting &&
        latestWhileWaiting.connectionState === 'CONNECTED' &&
        observedUpdatedAt &&
        latestWhileWaiting.updatedAt !== observedUpdatedAt &&
        Date.parse(latestWhileWaiting.expiresAt) > this.nowFn() + 30_000
      ) {
        return decryptSecret(latestWhileWaiting.accessTokenCiphertext, this.config.encryptionKeyHex);
      }
    }

    if (!lockToken) {
      throw new BlingApiError({
        httpStatus: 503,
        category: 'SERVER_ERROR',
        blingType: 'REFRESH_LOCK_TIMEOUT',
        message: 'Could not acquire distributed lock for Bling OAuth token refresh.',
        description: 'Another refresh is taking too long; try again shortly.',
        retryable: true,
        requiresReconciliation: false,
        endpoint: this.config.oauthTokenUrl,
        method: 'POST',
      });
    }

    try {
      // Double-check inside the lock so we never refresh twice consecutively
      const latest = await this.tokenStore.getToken(accountKey);
      if (!latest || latest.connectionState === 'DISCONNECTED' || !latest.refreshTokenCiphertext) {
        throw new BlingApiError({
          httpStatus: 401,
          category: 'AUTH_REAUTH_REQUIRED',
          blingType: 'MISSING_REFRESH_TOKEN',
          message: 'No Bling refresh token available.',
          description: 'Re-authorize the Bling application to obtain new tokens.',
          retryable: false,
          requiresReconciliation: false,
          endpoint: this.config.oauthTokenUrl,
          method: 'POST',
        });
      }

      if (latest.connectionState === 'NEEDS_REAUTH') {
        throw new BlingApiError({
          httpStatus: 401,
          category: 'AUTH_REAUTH_REQUIRED',
          blingType: 'NEEDS_REAUTH',
          message: 'Bling OAuth connection requires manual re-authorization.',
          description: latest.lastError ?? 'Refresh token is no longer valid.',
          retryable: false,
          requiresReconciliation: false,
          endpoint: this.config.oauthTokenUrl,
          method: 'POST',
        });
      }

      if (
        observedUpdatedAt &&
        latest.updatedAt !== observedUpdatedAt &&
        Date.parse(latest.expiresAt) > this.nowFn() + 30_000
      ) {
        return this.safeDecrypt(latest.accessTokenCiphertext, accountKey);
      }

      const refreshToken = this.safeDecrypt(latest.refreshTokenCiphertext, accountKey);

      await this.rateLimiter.acquireOAuthTokenSlot(this.config.oauthTokenUrl);

      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      });

      try {
        const tokenData = await this.postTokenEndpoint(body, correlationId, 'refresh');
        const saved = await this.persistTokens(accountKey, tokenData, true);

        await this.auditLogger.log({
          eventType: 'BLING_OAUTH_REFRESHED',
          correlationId,
          operationId: ctx.operationId ?? null,
          draftId: ctx.draftId ?? null,
          summary: 'Bling OAuth JWT token refreshed successfully.',
          metadata: {
            accountKey,
            expiresAt: saved.expiresAt,
            enableJwt: this.config.enableJwt,
          },
        });

        return tokenData.access_token;
      } catch (err) {
        if (err instanceof BlingApiError && this.isTerminalRefreshError(err)) {
          const reason = `${err.blingType}: ${err.description || err.message}`;
          await this.tokenStore.updateConnectionState(accountKey, 'NEEDS_REAUTH', reason);
          await this.auditLogger.log({
            eventType: 'BLING_OAUTH_FAILED',
            correlationId,
            operationId: ctx.operationId ?? null,
            draftId: ctx.draftId ?? null,
            summary: 'Bling OAuth refresh failed terminally; marked NEEDS_REAUTH.',
            metadata: {
              accountKey,
              httpStatus: err.httpStatus,
              blingType: err.blingType,
              description: err.description,
            },
          });
          throw new BlingApiError({
            httpStatus: 401,
            category: 'AUTH_REAUTH_REQUIRED',
            blingType: err.blingType,
            message: 'Bling OAuth refresh failed; manual re-authorization is required.',
            description: err.description || err.message,
            retryable: false,
            requiresReconciliation: false,
            endpoint: this.config.oauthTokenUrl,
            method: 'POST',
            cause: err,
          });
        }
        throw err;
      }
    } finally {
      await this.lockProvider.release(lockKey, lockToken).catch(() => undefined);
    }
  }

  /**
   * Revokes the current token on Bling (`POST /Api/v3/oauth/revoke`) and clears local storage.
   */
  public async revoke(
    options: {
      tokenTypeHint?: 'access_token' | 'refresh_token';
      revokeAction?: 'logout' | 'uninstall';
      revokeTarget?: 'user' | 'company';
    } = {},
    ctx: BlingRequestContext = {},
  ): Promise<void> {
    const accountKey = ctx.accountKey ?? this.config.accountKey;
    const correlationId = ctx.correlationId ?? `oauth-revoke-${this.nowFn()}`;
    const record = await this.tokenStore.getToken(accountKey);

    if (record && (record.accessTokenCiphertext || record.refreshTokenCiphertext)) {
      const hint = options.tokenTypeHint ?? 'refresh_token';
      const ciphertext =
        hint === 'access_token'
          ? record.accessTokenCiphertext || record.refreshTokenCiphertext
          : record.refreshTokenCiphertext || record.accessTokenCiphertext;

      if (ciphertext) {
        let token: string | null = null;
        try {
          token = decryptSecret(ciphertext, this.config.encryptionKeyHex);
        } catch {
          token = null;
        }
        if (token) {
          const body = new URLSearchParams({
            token,
            token_type_hint: hint,
          });
          if (options.revokeAction) body.set('revoke_action', options.revokeAction);
          if (options.revokeTarget) body.set('revoke_target', options.revokeTarget);

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
          try {
            await this.fetchFn(this.config.oauthRevokeUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Authorization: this.getBasicAuthHeader(),
                ...(this.config.enableJwt
                  ? { [BLING_HEADERS.ENABLE_JWT]: BLING_HEADERS.ENABLE_JWT_VALUE }
                  : {}),
              },
              body: body.toString(),
              signal: controller.signal,
            });
          } finally {
            clearTimeout(timer);
          }
        }
      }
    }

    await this.tokenStore.deleteToken(accountKey);
    await this.auditLogger.log({
      eventType: 'BLING_OAUTH_DISCONNECTED',
      correlationId,
      operationId: ctx.operationId ?? null,
      draftId: ctx.draftId ?? null,
      summary: 'Bling OAuth token revoked and removed from local store.',
      metadata: { accountKey },
    });
  }

  /**
   * Returns sanitized OAuth connection status (never exposes tokens).
   */
  public async getStatus(accountKey = this.config.accountKey): Promise<BlingOAuthStatusResponse> {
    const record = await this.tokenStore.getToken(accountKey);
    if (!record || record.connectionState === 'DISCONNECTED') {
      return {
        connected: false,
        connectionState: 'DISCONNECTED',
        expiresAt: null,
        refreshTokenPresent: false,
        scope: null,
        tokenType: null,
        lastRefreshedAt: null,
        lastError: record?.lastError ?? null,
      };
    }

    return {
      connected: record.connectionState === 'CONNECTED' && Boolean(record.accessTokenCiphertext),
      connectionState: record.connectionState,
      expiresAt: record.expiresAt || null,
      refreshTokenPresent: Boolean(record.refreshTokenCiphertext),
      scope: record.scope || null,
      tokenType: record.tokenType || null,
      lastRefreshedAt: record.lastRefreshedAt,
      lastError: record.lastError,
    };
  }

  private async postTokenEndpoint(
    body: URLSearchParams,
    correlationId: string,
    action: 'exchange' | 'refresh',
  ): Promise<BlingOAuthTokenResponse> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: BLING_HEADERS.ACCEPT_OAUTH,
      Authorization: this.getBasicAuthHeader(),
    };
    if (this.config.enableJwt) {
      headers[BLING_HEADERS.ENABLE_JWT] = BLING_HEADERS.ENABLE_JWT_VALUE;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchFn(this.config.oauthTokenUrl, {
        method: 'POST',
        headers,
        body: body.toString(),
        signal: controller.signal,
      });
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      throw new BlingApiError({
        httpStatus: 0,
        category: 'NETWORK_TIMEOUT',
        blingType: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: isTimeout
          ? `Timeout during Bling OAuth ${action} request.`
          : `Network error during Bling OAuth ${action} request.`,
        description: err instanceof Error ? err.message : String(err),
        retryable: true,
        requiresReconciliation: false,
        endpoint: this.config.oauthTokenUrl,
        method: 'POST',
        cause: err,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let parsedJson: unknown = null;
    try {
      parsedJson = text ? JSON.parse(text) : null;
    } catch {
      parsedJson = null;
    }

    if (!response.ok) {
      await this.rateLimiter.recordError(response.status);
      const parsedError = BlingErrorResponseSchema.safeParse(parsedJson);
      const blingType = parsedError.success ? parsedError.data.error.type : `HTTP_${response.status}`;
      const message = parsedError.success
        ? parsedError.data.error.message
        : `Bling OAuth ${action} failed with HTTP ${response.status}`;
      const description = parsedError.success
        ? parsedError.data.error.description
        : `Correlation ${correlationId}`;

      throw new BlingApiError({
        httpStatus: response.status,
        category: response.status === 429 ? 'RATE_LIMIT_SECOND' : 'AUTH_REAUTH_REQUIRED',
        blingType,
        message,
        description,
        retryable: response.status >= 500,
        requiresReconciliation: false,
        fields: parsedError.success ? parsedError.data.error.fields : undefined,
        endpoint: this.config.oauthTokenUrl,
        method: 'POST',
      });
    }

    const validated = BlingOAuthTokenResponseSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new BlingApiError({
        httpStatus: response.status,
        category: 'UNKNOWN',
        blingType: 'INVALID_OAUTH_TOKEN_RESPONSE',
        message: 'Bling OAuth token endpoint returned unexpected response shape.',
        description: validated.error.message,
        retryable: false,
        requiresReconciliation: false,
        endpoint: this.config.oauthTokenUrl,
        method: 'POST',
      });
    }

    return validated.data;
  }

  private async persistTokens(
    accountKey: string,
    tokenData: BlingOAuthTokenResponse,
    isRefresh: boolean,
  ): Promise<BlingEncryptedTokenRecord> {
    const now = this.nowFn();
    const nowIso = new Date(now).toISOString();
    const record: BlingEncryptedTokenRecord = {
      accountKey,
      connectionState: 'CONNECTED',
      accessTokenCiphertext: encryptSecret(tokenData.access_token, this.config.encryptionKeyHex),
      refreshTokenCiphertext: encryptSecret(tokenData.refresh_token, this.config.encryptionKeyHex),
      tokenType: tokenData.token_type,
      scope: tokenData.scope,
      expiresAt: new Date(now + tokenData.expires_in * 1000).toISOString(),
      refreshExpiresAt: new Date(now + REFRESH_TOKEN_LIFETIME_MS).toISOString(),
      lastRefreshedAt: isRefresh ? nowIso : null,
      lastError: null,
      updatedAt: nowIso,
    };
    await this.tokenStore.saveToken(record);
    return record;
  }

  private safeDecrypt(ciphertext: string, accountKey: string): string {
    try {
      return decryptSecret(ciphertext, this.config.encryptionKeyHex);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to decrypt Bling OAuth token.';
      void this.tokenStore.updateConnectionState(accountKey, 'NEEDS_REAUTH', msg);
      throw new BlingApiError({
        httpStatus: 401,
        category: 'AUTH_REAUTH_REQUIRED',
        blingType: 'DECRYPTION_FAILED',
        message: 'Stored Bling OAuth token could not be decrypted.',
        description: msg,
        retryable: false,
        requiresReconciliation: false,
        endpoint: this.config.oauthTokenUrl,
        method: 'POST',
        cause: err,
      });
    }
  }

  private isTerminalRefreshError(err: BlingApiError): boolean {
    if (err.httpStatus === 400 || err.httpStatus === 401 || err.httpStatus === 403) {
      return true;
    }
    const normalized = err.blingType.toLowerCase();
    return (
      normalized === 'invalid_grant' ||
      normalized === 'invalid_client' ||
      normalized === 'unauthorized_error' ||
      normalized === 'unauthorized' ||
      normalized === 'invalid_token'
    );
  }
}
