import {
  ApiErrorBodySchema,
  ApproveDraftResponseSchema,
  AuthMeResponseSchema,
  BlingOAuthAuthorizeResponseSchema,
  BlingOAuthStatusResponseSchema,
  CatalogParentSkusResponseSchema,
  CSRF_HEADER,
  HealthResponseSchema,
  IDEMPOTENCY_HEADER,
  ListDepositsResponseSchema,
  ListDraftsResponseSchema,
  ListOperationAuditResponseSchema,
  ListOperationsResponseSchema,
  LoginResponseSchema,
  OperationDetailResponseSchema,
  ProductDraftSchema,
  ReadyResponseSchema,
  ReconcileOperationResponseSchema,
  StockAdjustResponseSchema,
  StockCheckResponseSchema,
  ValidateDraftResponseSchema,
  type ApproveDraftRequest,
  type ApproveDraftResponse,
  type AuthMeResponse,
  type BlingOAuthAuthorizeResponse,
  type BlingOAuthStatusResponse,
  type CancelDraftRequest,
  type CatalogParentSkusResponse,
  type HealthResponse,
  type ListDepositsResponse,
  type ListDraftsQuery,
  type ListDraftsResponse,
  type ListOperationAuditResponse,
  type ListOperationsQuery,
  type ListOperationsResponse,
  type LoginRequest,
  type LoginResponse,
  type OperationDetailResponse,
  type PatchDraftRequest,
  type ProductDraft,
  type ReadyResponse,
  type RecalculateSkuRequest,
  type ReconcileOperationResponse,
  type RetryOperationRequest,
  type StockAdjustRequest,
  type StockAdjustResponse,
  type StockCheckResponse,
  type ValidateDraftResponse,
} from '@byjoyce/shared';
import type { ZodType, ZodTypeDef } from 'zod';

const API_BASE = '/api/v1';
const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly correlationId: string;
  public readonly retryable: boolean;
  public readonly details?: unknown;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    correlationId?: string;
    retryable?: boolean;
    details?: unknown;
  }) {
    super(params.message);
    this.name = 'ApiClientError';
    this.status = params.status;
    this.code = params.code;
    this.correlationId = params.correlationId ?? 'unknown';
    this.retryable = params.retryable ?? false;
    this.details = params.details;
  }
}

let inMemoryCsrfToken: string | null = null;

export function setCsrfToken(token: string | null): void {
  inMemoryCsrfToken = token;
}

function readCookie(name: string): string | null {
  if (typeof document === 'undefined' || !document.cookie) {
    return null;
  }
  const cookies = document.cookie.split(';');
  for (const part of cookies) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex < 0) continue;
    const key = decodeURIComponent(trimmed.slice(0, eqIndex));
    if (key === name) {
      return decodeURIComponent(trimmed.slice(eqIndex + 1));
    }
  }
  return null;
}

export function getCsrfToken(): string | null {
  return readCookie('byjoyce_csrf') ?? inMemoryCsrfToken;
}

interface RequestOptions<TOutput> {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  skipCsrf?: boolean;
  schema?: ZodType<TOutput, ZodTypeDef, unknown>;
  signal?: AbortSignal;
}

async function requestJson<TOutput>(
  path: string,
  options: RequestOptions<TOutput> = {},
): Promise<TOutput> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...options.headers,
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (MUTATING_METHODS.has(method) && !options.skipCsrf) {
    const csrf = getCsrfToken();
    if (csrf) {
      headers[CSRF_HEADER] = csrf;
    }
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      credentials: 'include',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiClientError({
      status: 0,
      code: 'NETWORK_ERROR',
      message: 'Não foi possível conectar ao servidor. Verifique se o backend está em execução.',
      retryable: true,
    });
  }

  const rawText = await response.text();
  let parsedBody: unknown = undefined;
  if (rawText.length > 0) {
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      parsedBody = rawText;
    }
  }

  if (!response.ok) {
    const errorEnvelope = ApiErrorBodySchema.safeParse(parsedBody);
    if (errorEnvelope.success) {
      const { error } = errorEnvelope.data;
      throw new ApiClientError({
        status: response.status,
        code: error.code,
        message: error.message,
        correlationId: error.correlationId,
        retryable: error.retryable,
        details: error.details,
      });
    }

    const fallbackMsg =
      typeof parsedBody === 'object' &&
      parsedBody !== null &&
      'message' in parsedBody &&
      typeof (parsedBody as { message: unknown }).message === 'string'
        ? (parsedBody as { message: string }).message
        : `Erro HTTP ${response.status} ao comunicar com o servidor.`;

    throw new ApiClientError({
      status: response.status,
      code: `HTTP_${response.status}`,
      message: fallbackMsg,
      retryable: response.status >= 500 || response.status === 429,
    });
  }

  if (options.schema) {
    return options.schema.parse(parsedBody);
  }

  return parsedBody as TOutput;
}

function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      sp.set(key, String(value));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

function generateIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// ============================================================================
// Public API Client (communicates exclusively with /api/v1/*)
// ============================================================================

export const apiClient = {
  // --- Health & Readiness ---
  async getHealth(): Promise<HealthResponse> {
    return requestJson('/health', { schema: HealthResponseSchema });
  },

  async getReady(): Promise<ReadyResponse> {
    return requestJson('/ready', { schema: ReadyResponseSchema });
  },

  // --- Operator Authentication ---
  async login(payload: LoginRequest): Promise<LoginResponse> {
    const res = await requestJson('/auth/login', {
      method: 'POST',
      body: payload,
      skipCsrf: true,
      schema: LoginResponseSchema,
    });
    setCsrfToken(res.csrfToken);
    return res;
  },

  async getMe(): Promise<AuthMeResponse> {
    const res = await requestJson('/auth/me', {
      schema: AuthMeResponseSchema,
    });
    setCsrfToken(res.csrfToken);
    return res;
  },

  async logout(): Promise<void> {
    try {
      await requestJson('/auth/logout', { method: 'POST' });
    } finally {
      setCsrfToken(null);
    }
  },

  // --- Bling OAuth Status & Authorize ---
  async getBlingOAuthStatus(): Promise<BlingOAuthStatusResponse> {
    return requestJson('/oauth/bling/status', {
      schema: BlingOAuthStatusResponseSchema,
    });
  },

  async getBlingAuthorizeUrl(): Promise<BlingOAuthAuthorizeResponse> {
    return requestJson('/oauth/bling/authorize', {
      schema: BlingOAuthAuthorizeResponseSchema,
    });
  },

  async disconnectBling(): Promise<void> {
    await requestJson('/oauth/bling/disconnect', { method: 'POST' });
  },

  // --- Deposits ---
  async listDeposits(): Promise<ListDepositsResponse> {
    return requestJson('/deposits', {
      schema: ListDepositsResponseSchema,
    });
  },

  // --- Drafts ---
  async listDrafts(query: Partial<ListDraftsQuery> = {}): Promise<ListDraftsResponse> {
    const qs = buildQuery({
      state: query.state,
      search: query.search,
      page: query.page,
      pageSize: query.pageSize,
    });
    return requestJson(`/drafts${qs}`, {
      schema: ListDraftsResponseSchema,
    });
  },

  async getDraft(draftId: string): Promise<ProductDraft> {
    return requestJson(`/drafts/${encodeURIComponent(draftId)}`, {
      schema: ProductDraftSchema,
    });
  },

  async patchDraft(draftId: string, payload: PatchDraftRequest): Promise<ProductDraft> {
    return requestJson(`/drafts/${encodeURIComponent(draftId)}`, {
      method: 'PATCH',
      body: payload,
      schema: ProductDraftSchema,
    });
  },

  async recalculateSku(draftId: string, payload: RecalculateSkuRequest): Promise<ProductDraft> {
    return requestJson(`/drafts/${encodeURIComponent(draftId)}/recalculate-sku`, {
      method: 'POST',
      body: payload,
      schema: ProductDraftSchema,
    });
  },

  async validateDraft(draftId: string): Promise<ValidateDraftResponse> {
    return requestJson(`/drafts/${encodeURIComponent(draftId)}/validate`, {
      method: 'POST',
      schema: ValidateDraftResponseSchema,
    });
  },

  async approveDraft(
    draftId: string,
    payload: ApproveDraftRequest,
    idempotencyKey?: string,
  ): Promise<ApproveDraftResponse> {
    return requestJson(`/drafts/${encodeURIComponent(draftId)}/approve-and-send`, {
      method: 'POST',
      body: payload,
      headers: {
        [IDEMPOTENCY_HEADER]: idempotencyKey ?? generateIdempotencyKey(`approve-${draftId}`),
      },
      schema: ApproveDraftResponseSchema,
    });
  },

  async cancelDraft(draftId: string, payload: CancelDraftRequest = {}): Promise<ProductDraft> {
    return requestJson(`/drafts/${encodeURIComponent(draftId)}/cancel`, {
      method: 'POST',
      body: payload,
      schema: ProductDraftSchema,
    });
  },

  // --- Operations & Audit ---
  async listOperations(query: Partial<ListOperationsQuery> = {}): Promise<ListOperationsResponse> {
    const qs = buildQuery({
      state: query.state,
      page: query.page,
      pageSize: query.pageSize,
    });
    return requestJson(`/operations${qs}`, {
      schema: ListOperationsResponseSchema,
    });
  },

  async getOperation(operationId: string): Promise<OperationDetailResponse> {
    return requestJson(`/operations/${encodeURIComponent(operationId)}`, {
      schema: OperationDetailResponseSchema,
    });
  },

  async getOperationAudit(operationId: string): Promise<ListOperationAuditResponse> {
    return requestJson(`/operations/${encodeURIComponent(operationId)}/audit`, {
      schema: ListOperationAuditResponseSchema,
    });
  },

  async retryOperation(
    operationId: string,
    payload: RetryOperationRequest = {},
  ): Promise<OperationDetailResponse | ApproveDraftResponse> {
    return requestJson(`/operations/${encodeURIComponent(operationId)}/resume`, {
      method: 'POST',
      body: payload,
    });
  },

  async reconcileOperation(operationId: string): Promise<ReconcileOperationResponse> {
    return requestJson(`/operations/${encodeURIComponent(operationId)}/reconcile`, {
      method: 'POST',
      schema: ReconcileOperationResponseSchema,
    });
  },

  async checkOperationStock(
    operationId: string,
    depositId?: number,
  ): Promise<StockCheckResponse> {
    const qs = depositId !== undefined ? `?depositId=${depositId}` : '';
    return requestJson(`/operations/${encodeURIComponent(operationId)}/stock-check${qs}`, {
      method: 'GET',
      schema: StockCheckResponseSchema,
    });
  },

  async adjustOperationStock(
    operationId: string,
    payload: StockAdjustRequest,
  ): Promise<StockAdjustResponse> {
    return requestJson(`/operations/${encodeURIComponent(operationId)}/stock-adjust`, {
      method: 'POST',
      body: payload,
      schema: StockAdjustResponseSchema,
    });
  },

  async getCatalogParentSkus(): Promise<CatalogParentSkusResponse> {
    return requestJson('/catalog/parent-skus', {
      method: 'GET',
      schema: CatalogParentSkusResponseSchema,
    });
  },

  async reparseErroredDrafts(): Promise<{
    ok: boolean;
    reparsedCount: number;
    items: Array<{
      id: string;
      oldSku: string;
      sku: string;
      name: string;
      state: string;
      variationCount: number;
      totalQuantity: number;
    }>;
  }> {
    return requestJson('/drafts/reparse-errored', {
      method: 'POST',
      body: {},
    });
  },
};
