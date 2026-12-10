import {
  BLING_HEADERS,
  BlingErrorResponseSchema,
  type BlingErrorCategory,
  type BlingErrorField,
} from '@byjoyce/shared';
import { sanitizeForAudit } from './crypto.js';
import { BlingOAuthService } from './oauth.js';
import { BlingRateLimiter } from './rate-limiter.js';
import {
  BlingApiError,
  type BlingConfig,
  type BlingFetchFn,
  type BlingRequestContext,
} from './types.js';

export interface BlingHttpExchangeEvent {
  method: string;
  path: string;
  url: string;
  status: number;
  durationMs: number;
  attempt: number;
  correlationId: string;
  operationId: string | null;
  draftId: string | null;
  ok: boolean;
  errorType?: string;
  errorMessage?: string;
}

export interface BlingHttpClientDeps {
  config: BlingConfig;
  oauthService: BlingOAuthService;
  rateLimiter: BlingRateLimiter;
  fetchFn?: BlingFetchFn;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  /** Optional observer for structured technical logging & metrics (never receives secrets). */
  onHttpExchange?: (event: BlingHttpExchangeEvent) => void;
  maxReadRetries?: number;
  maxRateLimitRetries?: number;
  baseBackoffMs?: number;
}

export interface BlingRequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string | number | boolean | Array<string | number> | undefined>;
  body?: unknown;
  ctx?: BlingRequestContext;
  timeoutMs?: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const LEGACY_BLING_HOST_REGEX = /^https?:\/\/(www\.)?bling\.com\.br\/Api\/v3/i;

/**
 * Low-level HTTP client for official Bling API v3 (`https://api.bling.com.br/Api/v3`).
 *
 * Guarantees:
 * - Rejects legacy `bling.com.br/Api/v3` API base URLs (only `api.bling.com.br/Api/v3` or local mock)
 * - Injects `Authorization: Bearer <token>` and `enable-jwt: 1` on every call
 * - Enforces global `BlingRateLimiter` before every outbound attempt
 * - Handles 401 by triggering single-flight OAuth refresh and retrying AT MOST ONCE
 * - Handles 429 `second` via exponential backoff + jitter; fails fast on 429 `day`
 * - Retries 5xx / network timeouts ONLY on idempotent `GET` requests — NEVER blind-retries writes!
 * - Never exposes tokens, secrets, or Authorization headers in logs/errors
 */
export class BlingHttpClient {
  private readonly config: BlingConfig;
  private readonly oauthService: BlingOAuthService;
  private readonly rateLimiter: BlingRateLimiter;
  private readonly fetchFn: BlingFetchFn;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly onHttpExchange?: (event: BlingHttpExchangeEvent) => void;
  private readonly maxReadRetries: number;
  private readonly maxRateLimitRetries: number;
  private readonly baseBackoffMs: number;
  private readonly normalizedBaseUrl: string;

  constructor(deps: BlingHttpClientDeps) {
    if (LEGACY_BLING_HOST_REGEX.test(deps.config.apiBaseUrl)) {
      throw new Error(
        `Invalid Bling API base URL "${deps.config.apiBaseUrl}". Use official "https://api.bling.com.br/Api/v3".`,
      );
    }
    this.config = deps.config;
    this.normalizedBaseUrl = deps.config.apiBaseUrl.replace(/\/+$/, '');
    this.oauthService = deps.oauthService;
    this.rateLimiter = deps.rateLimiter;
    this.fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
    this.sleepFn = deps.sleepFn ?? defaultSleep;
    this.nowFn = deps.nowFn ?? Date.now;
    this.onHttpExchange = deps.onHttpExchange;
    this.maxReadRetries = deps.maxReadRetries ?? 3;
    this.maxRateLimitRetries = deps.maxRateLimitRetries ?? 3;
    this.baseBackoffMs = deps.baseBackoffMs ?? 1_100;
  }

  public async get<T>(
    path: string,
    query?: BlingRequestOptions['query'],
    ctx?: BlingRequestContext,
  ): Promise<T> {
    return this.request<T>({ method: 'GET', path, query, ctx });
  }

  public async post<T>(path: string, body: unknown, ctx?: BlingRequestContext): Promise<T> {
    return this.request<T>({ method: 'POST', path, body, ctx });
  }

  public async put<T>(path: string, body: unknown, ctx?: BlingRequestContext): Promise<T> {
    return this.request<T>({ method: 'PUT', path, body, ctx });
  }

  public async patch<T>(path: string, body: unknown, ctx?: BlingRequestContext): Promise<T> {
    return this.request<T>({ method: 'PATCH', path, body, ctx });
  }

  public async delete<T = void>(path: string, ctx?: BlingRequestContext): Promise<T> {
    return this.request<T>({ method: 'DELETE', path, ctx });
  }

  public async request<T>(options: BlingRequestOptions): Promise<T> {
    const { method, path, query, body } = options;
    const ctx = options.ctx ?? {};
    const correlationId = ctx.correlationId ?? `bling-${this.nowFn()}`;
    const url = this.buildUrl(path, query);
    const isIdempotentRead = method === 'GET';

    let authRefreshedOnce = false;
    let rateLimitRetries = 0;
    let transientRetries = 0;
    let attempt = 0;

    // Bounded loop; every branch either returns, throws, or increments a bounded counter.
    while (true) {
      attempt += 1;

      await this.rateLimiter.acquireApiSlot(path, method);
      const accessToken = await this.oauthService.getValidAccessToken(ctx);

      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      };
      if (this.config.enableJwt) {
        headers[BLING_HEADERS.ENABLE_JWT] = BLING_HEADERS.ENABLE_JWT_VALUE;
      }
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }

      const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const startedAt = this.nowFn();

      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const durationMs = this.nowFn() - startedAt;
        const isTimeout = err instanceof Error && err.name === 'AbortError';

        this.emitExchange({
          method,
          path,
          url,
          status: 0,
          durationMs,
          attempt,
          correlationId,
          operationId: ctx.operationId ?? null,
          draftId: ctx.draftId ?? null,
          ok: false,
          errorType: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
          errorMessage: err instanceof Error ? err.message : String(err),
        });

        // Safe retry ONLY on idempotent GET. NEVER blind-retry POST/PUT/PATCH/DELETE!
        if (isIdempotentRead && transientRetries < this.maxReadRetries) {
          transientRetries += 1;
          await this.sleepFn(this.computeBackoffMs(transientRetries));
          continue;
        }

        throw new BlingApiError({
          httpStatus: 0,
          category: 'NETWORK_TIMEOUT',
          blingType: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
          message: isTimeout
            ? `Bling API request timed out (${method} ${path} after ${timeoutMs}ms).`
            : `Network failure calling Bling API (${method} ${path}).`,
          description: err instanceof Error ? err.message : String(err),
          retryable: isIdempotentRead,
          requiresReconciliation: !isIdempotentRead,
          endpoint: path,
          method,
          cause: err,
        });
      } finally {
        clearTimeout(timer);
      }

      const durationMs = this.nowFn() - startedAt;
      const rawText = await response.text();
      let parsedJson: unknown = undefined;
      if (rawText.trim().length > 0) {
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          parsedJson = undefined;
        }
      }

      if (response.ok) {
        this.emitExchange({
          method,
          path,
          url,
          status: response.status,
          durationMs,
          attempt,
          correlationId,
          operationId: ctx.operationId ?? null,
          draftId: ctx.draftId ?? null,
          ok: true,
        });
        return parsedJson as T;
      }

      // Error handling
      await this.rateLimiter.recordError(response.status);
      const apiError = this.buildApiError(response, parsedJson, path, method, isIdempotentRead);

      this.emitExchange({
        method,
        path,
        url,
        status: response.status,
        durationMs,
        attempt,
        correlationId,
        operationId: ctx.operationId ?? null,
        draftId: ctx.draftId ?? null,
        ok: false,
        errorType: apiError.blingType,
        errorMessage: String(sanitizeForAudit(apiError.message)),
      });

      // 401 Unauthorized -> single-flight refresh & retry ONCE (never loop!)
      if (response.status === 401 && !authRefreshedOnce) {
        authRefreshedOnce = true;
        await this.oauthService.getValidAccessToken(ctx, { forceRefresh: true });
        continue;
      }

      // 429 Too Many Requests
      if (response.status === 429) {
        if (apiError.period === 'day') {
          await this.rateLimiter.markDailyQuotaExhausted();
          throw apiError;
        }
        if (rateLimitRetries < this.maxRateLimitRetries) {
          rateLimitRetries += 1;
          const waitMs = Math.max(
            apiError.retryAfterMs ?? 0,
            this.computeBackoffMs(rateLimitRetries),
          );
          await this.sleepFn(waitMs);
          continue;
        }
        throw apiError;
      }

      // 5xx Server Error -> retry ONLY on GET; NEVER blind-retry writes!
      if (response.status >= 500 && isIdempotentRead && transientRetries < this.maxReadRetries) {
        transientRetries += 1;
        await this.sleepFn(this.computeBackoffMs(transientRetries));
        continue;
      }

      throw apiError;
    }
  }

  private buildUrl(
    path: string,
    query?: BlingRequestOptions['query'],
  ): string {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.normalizedBaseUrl}${cleanPath}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            url.searchParams.append(key, String(item));
          }
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  private buildApiError(
    response: Response,
    parsedJson: unknown,
    path: string,
    method: string,
    isIdempotentRead: boolean,
  ): BlingApiError {
    const parsed = BlingErrorResponseSchema.safeParse(parsedJson);
    const blingType = parsed.success ? parsed.data.error.type : `HTTP_${response.status}`;
    const message = parsed.success
      ? parsed.data.error.message
      : `Bling API returned HTTP ${response.status} on ${method} ${path}`;
    const description = parsed.success ? parsed.data.error.description : '';
    const fields: BlingErrorField[] | undefined = parsed.success
      ? parsed.data.error.fields
      : undefined;
    const limit = parsed.success ? parsed.data.error.limit : undefined;
    const period = parsed.success ? parsed.data.error.period : undefined;

    const retryAfterHeader = response.headers.get('retry-after');
    let retryAfterMs: number | undefined;
    if (retryAfterHeader) {
      const secs = Number(retryAfterHeader);
      if (!Number.isNaN(secs) && secs > 0) {
        retryAfterMs = secs * 1000;
      }
    }

    let category: BlingErrorCategory = 'UNKNOWN';
    let retryable = false;
    let requiresReconciliation = false;

    if (response.status === 400) {
      category = 'VALIDATION';
      // Duplicate SKU validation errors benefit from reconciliation awareness
      requiresReconciliation = this.looksLikeDuplicateSkuError(message, description, fields);
    } else if (response.status === 401) {
      category = 'AUTH_EXPIRED';
      retryable = false;
    } else if (response.status === 403) {
      category = 'FORBIDDEN';
      retryable = false;
    } else if (response.status === 404) {
      category = 'NOT_FOUND';
      retryable = false;
    } else if (response.status === 409) {
      category = 'CONFLICT';
      retryable = false;
      requiresReconciliation = true;
    } else if (response.status === 429) {
      if (period === 'day') {
        category = 'RATE_LIMIT_DAY';
        retryable = false;
      } else {
        category = 'RATE_LIMIT_SECOND';
        retryable = true;
      }
    } else if (response.status >= 500) {
      category = 'SERVER_ERROR';
      retryable = isIdempotentRead;
      requiresReconciliation = !isIdempotentRead;
    }

    return new BlingApiError({
      httpStatus: response.status,
      category,
      blingType,
      message,
      description,
      retryable,
      requiresReconciliation,
      fields,
      endpoint: path,
      method,
      limit,
      period,
      retryAfterMs,
    });
  }

  private looksLikeDuplicateSkuError(
    message: string,
    description: string,
    fields?: BlingErrorField[],
  ): boolean {
    const combined = [
      message,
      description,
      ...(fields?.map((f) => `${f.element ?? ''} ${f.msg}`) ?? []),
    ]
      .join(' ')
      .toLowerCase();
    return (
      combined.includes('codigo') ||
      combined.includes('código') ||
      combined.includes('sku')
    ) && (combined.includes('existe') || combined.includes('duplic') || combined.includes('já cadastrado'));
  }

  private computeBackoffMs(retryNumber: number): number {
    const exponential = this.baseBackoffMs * Math.pow(2, retryNumber - 1);
    const jitter = Math.floor(Math.random() * 250);
    return exponential + jitter;
  }

  private emitExchange(event: BlingHttpExchangeEvent): void {
    try {
      this.onHttpExchange?.(event);
    } catch {
      // Observer errors must never break API calls
    }
  }
}
