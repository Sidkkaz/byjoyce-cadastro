import { z } from 'zod';
import { AuditEventSchema } from './audit.js';
import {
  BlingOAuthConnectionStateSchema,
  BlingStockOperationSchema,
  StockConsistencyReportSchema,
} from './bling.js';
import { DimensionsCmSchema } from './domain-config.js';
import {
  MediaAttachmentSchema,
  ProductDraftSchema,
  ProductFormatSchema,
  SkuOriginSchema,
  ValidationIssueSchema,
} from './draft.js';
import { OperationStateSchema } from './state-machine.js';

/**
 * Standard HTTP header names used for signed webhook ingestion and tracing.
 */
export const INGEST_HEADERS = {
  TIMESTAMP: 'x-webhook-timestamp',
  NONCE: 'x-webhook-nonce',
  SIGNATURE: 'x-webhook-signature',
  CORRELATION_ID: 'x-correlation-id',
} as const;

export const IDEMPOTENCY_HEADER = 'idempotency-key' as const;
export const CSRF_HEADER = 'x-csrf-token' as const;

// ---------------------------------------------------------------------------
// Standard API Error Envelope
// ---------------------------------------------------------------------------

export const ApiErrorBodySchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    correlationId: z.string().min(1),
    retryable: z.boolean().default(false),
    details: z.unknown().optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

// ---------------------------------------------------------------------------
// 1. WhatsApp Ingest (n8n -> Backend)
// ---------------------------------------------------------------------------

export const WhatsAppIngestRequestSchema = z.object({
  event: z.string().min(1),
  instance: z.string().min(1),
  messageId: z.string().min(1),
  remoteJid: z.string().min(1),
  senderName: z.string().nullable().optional(),
  messageType: z.string().min(1),
  messageTimestamp: z.number().int().positive(),
  rawText: z.string().min(1),
  media: z.array(MediaAttachmentSchema).default([]),
  idempotencyKey: z.string().min(1).optional(),
  n8nExecutionId: z.string().optional(),
});
export type WhatsAppIngestRequest = z.infer<typeof WhatsAppIngestRequestSchema>;

export const WhatsAppIngestResponseSchema = z.object({
  ok: z.literal(true),
  deduplicated: z.boolean(),
  operationId: z.string().min(1),
  draftId: z.string().nullable(),
  state: OperationStateSchema,
  correlationId: z.string().min(1),
});
export type WhatsAppIngestResponse = z.infer<typeof WhatsAppIngestResponseSchema>;

// ---------------------------------------------------------------------------
// 2. Operator Auth
// ---------------------------------------------------------------------------

export const LoginRequestSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const AuthUserSchema = z.object({
  username: z.string().min(1),
  role: z.enum(['admin', 'operator']),
});
export type AuthUser = z.infer<typeof AuthUserSchema>;

export const LoginResponseSchema = z.object({
  ok: z.literal(true),
  user: AuthUserSchema,
  csrfToken: z.string().min(1),
  expiresAt: z.string().datetime(),
});
export type LoginResponse = z.infer<typeof LoginResponseSchema>;

export const AuthMeResponseSchema = z.object({
  ok: z.literal(true),
  user: AuthUserSchema,
  csrfToken: z.string().min(1),
  expiresAt: z.string().datetime(),
});
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

// ---------------------------------------------------------------------------
// 3. Drafts API
// ---------------------------------------------------------------------------

export const ListDraftsQuerySchema = z.object({
  state: OperationStateSchema.optional(),
  search: z.string().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListDraftsQuery = z.infer<typeof ListDraftsQuerySchema>;

export const DraftSummarySchema = z.object({
  id: z.string(),
  operationId: z.string(),
  version: z.number().int().min(1),
  state: OperationStateSchema,
  name: z.string(),
  sku: z.string(),
  productFormat: ProductFormatSchema,
  price: z.number(),
  costPrice: z.number(),
  totalQuantity: z.number().int().min(0),
  variationCount: z.number().int().min(0),
  blockingIssueCount: z.number().int().min(0),
  warningIssueCount: z.number().int().min(0),
  confidence: z.enum(['HIGH', 'MEDIUM', 'LOW']),
  senderName: z.string().nullable(),
  blingParentProductId: z.number().int().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type DraftSummary = z.infer<typeof DraftSummarySchema>;

export const ListDraftsResponseSchema = z.object({
  items: z.array(DraftSummarySchema),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
});
export type ListDraftsResponse = z.infer<typeof ListDraftsResponseSchema>;

export const PatchVariationInputSchema = z.object({
  id: z.string().optional(),
  sku: z.string().min(1).max(60),
  skuSuffix: z.string().min(1).max(40).optional(),
  skuOrigin: SkuOriginSchema.optional(),
  attributeName: z.string().min(1).default('COR'),
  attributeValue: z.string().min(1),
  attributes: z.record(z.string(), z.string()).optional(),
  order: z.number().int().min(1).optional(),
  quantity: z.number().int().min(0),
  price: z.number().nonnegative(),
  costPrice: z.number().nonnegative(),
  netWeightKg: z.number().nonnegative().nullable().optional(),
  grossWeightKg: z.number().nonnegative().nullable().optional(),
  gtin: z.string().max(20).nullable().optional(),
  cloneParentInfo: z.boolean().default(true),
  restoreInheritedFields: z.array(z.string()).optional(),
});
export type PatchVariationInput = z.infer<typeof PatchVariationInputSchema>;

export const PatchDraftRequestSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().min(1).max(120).optional(),
  sku: z.string().min(1).max(60).optional(),
  skuPrefix: z.string().min(1).max(12).optional(),
  skuOrigin: SkuOriginSchema.optional(),
  productFormat: ProductFormatSchema.optional(),
  unit: z.string().min(1).max(6).optional(),
  brand: z.string().min(1).max(120).optional(),
  price: z.number().nonnegative().optional(),
  costPrice: z.number().nonnegative().optional(),
  quantity: z.number().int().min(0).optional(),
  netWeightKg: z.number().nonnegative().nullable().optional(),
  grossWeightKg: z.number().nonnegative().nullable().optional(),
  dimensionsCm: DimensionsCmSchema.optional(),
  ncm: z.string().nullable().optional(),
  cest: z.string().nullable().optional(),
  origin: z.number().int().min(0).max(8).nullable().optional(),
  gtin: z.string().max(20).nullable().optional(),
  shortDescription: z.string().nullable().optional(),
  complementaryDescription: z.string().nullable().optional(),
  observations: z.string().nullable().optional(),
  categoryId: z.number().int().positive().nullable().optional(),
  depositId: z.number().int().positive().nullable().optional(),
  itemsPerBox: z.number().int().positive().optional(),
  volumes: z.number().int().positive().optional(),
  crossDockingDays: z.number().int().min(0).optional(),
  freeShipping: z.boolean().optional(),
  restoreInheritedFields: z.array(z.string()).optional(),
  variations: z.array(PatchVariationInputSchema).optional(),
});
export type PatchDraftRequest = z.infer<typeof PatchDraftRequestSchema>;

export const RecalculateSkuRequestSchema = z.object({
  expectedVersion: z.number().int().min(1),
  prefix: z.string().min(2).max(12).regex(/^[A-Z0-9]+$/).optional(),
  forceCatalogRescan: z.boolean().default(true),
});
export type RecalculateSkuRequest = z.infer<typeof RecalculateSkuRequestSchema>;

export const ValidateDraftResponseSchema = z.object({
  ok: z.literal(true),
  draftId: z.string(),
  version: z.number().int().min(1),
  draftHash: z.string().min(1),
  valid: z.boolean(),
  blockingIssues: z.array(ValidationIssueSchema),
  warnings: z.array(ValidationIssueSchema),
  pendingFields: z.array(z.string()),
  draft: ProductDraftSchema,
});
export type ValidateDraftResponse = z.infer<typeof ValidateDraftResponseSchema>;

export const ApproveDraftRequestSchema = z.object({
  expectedVersion: z.number().int().min(1),
  expectedDraftHash: z.string().min(1).optional(),
  depositId: z.number().int().positive().optional(),
  notes: z.string().max(500).optional(),
});
export type ApproveDraftRequest = z.infer<typeof ApproveDraftRequestSchema>;

export const ApproveDraftResponseSchema = z.object({
  ok: z.literal(true),
  operationId: z.string(),
  draftId: z.string(),
  state: OperationStateSchema,
  blingParentProductId: z.number().int().positive().nullable(),
  correlationId: z.string(),
  draft: ProductDraftSchema,
  stockReport: StockConsistencyReportSchema.nullable().optional(),
});
export type ApproveDraftResponse = z.infer<typeof ApproveDraftResponseSchema>;

export const CancelDraftRequestSchema = z.object({
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().max(500).optional(),
});
export type CancelDraftRequest = z.infer<typeof CancelDraftRequestSchema>;

// ---------------------------------------------------------------------------
// 4. Operations & Audit API
// ---------------------------------------------------------------------------

export const OperationRecordSchema = z.object({
  id: z.string(),
  correlationId: z.string(),
  idempotencyKey: z.string(),
  sourceChannel: z.enum(['whatsapp', 'manual']),
  sourceMessageId: z.string().nullable(),
  state: OperationStateSchema,
  draftId: z.string().nullable(),
  blingParentProductId: z.number().int().positive().nullable(),
  lastErrorCode: z.string().nullable(),
  lastErrorMessage: z.string().nullable(),
  retryCount: z.number().int().min(0),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type OperationRecord = z.infer<typeof OperationRecordSchema>;

export const OperationDetailResponseSchema = z.object({
  operation: OperationRecordSchema,
  draft: ProductDraftSchema.nullable(),
  stockReport: StockConsistencyReportSchema.nullable().optional(),
  auditEvents: z.array(AuditEventSchema),
});
export type OperationDetailResponse = z.infer<typeof OperationDetailResponseSchema>;

export const ListOperationAuditResponseSchema = z.object({
  operationId: z.string(),
  items: z.array(AuditEventSchema),
});
export type ListOperationAuditResponse = z.infer<typeof ListOperationAuditResponseSchema>;

export const ListOperationsQuerySchema = z.object({
  state: OperationStateSchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListOperationsQuery = z.infer<typeof ListOperationsQuerySchema>;

export const ListOperationsResponseSchema = z.object({
  items: z.array(OperationRecordSchema),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
});
export type ListOperationsResponse = z.infer<typeof ListOperationsResponseSchema>;

export const RetryOperationRequestSchema = z.object({
  reason: z.string().max(500).optional(),
});
export type RetryOperationRequest = z.infer<typeof RetryOperationRequestSchema>;

export const ReconcileOperationResponseSchema = z.object({
  ok: z.literal(true),
  operationId: z.string(),
  previousState: OperationStateSchema,
  nextState: OperationStateSchema,
  findings: z.array(z.string()),
  operation: OperationRecordSchema,
  draft: ProductDraftSchema.nullable(),
});
export type ReconcileOperationResponse = z.infer<typeof ReconcileOperationResponseSchema>;

export const StockCheckResponseSchema = z.object({
  ok: z.literal(true),
  operationId: z.string(),
  depositId: z.number().int().positive(),
  checkedAt: z.string().datetime(),
  allVerified: z.boolean(),
  divergencesFound: z.number().int().min(0),
  stockReport: StockConsistencyReportSchema,
  draft: ProductDraftSchema,
  operation: OperationRecordSchema,
});
export type StockCheckResponse = z.infer<typeof StockCheckResponseSchema>;

export const StockAdjustItemInputSchema = z.object({
  sku: z.string().min(1),
  blingProductId: z.number().int().positive(),
  operacao: BlingStockOperationSchema,
  quantidade: z.number().nonnegative(),
  observacoes: z.string().max(300).optional(),
});
export type StockAdjustItemInput = z.infer<typeof StockAdjustItemInputSchema>;

export const StockAdjustRequestSchema = z.object({
  depositId: z.number().int().positive().optional(),
  items: z.array(StockAdjustItemInputSchema).min(1).max(200),
});
export type StockAdjustRequest = z.infer<typeof StockAdjustRequestSchema>;

export const StockAdjustItemResultSchema = z.object({
  sku: z.string(),
  blingProductId: z.number().int().positive(),
  operacao: BlingStockOperationSchema,
  quantidade: z.number().nonnegative(),
  movementId: z.number().int().positive().nullable(),
  actualAfter: z.number().nullable(),
  status: z.enum(['VERIFIED', 'CORRECTED', 'MISMATCH', 'FAILED', 'SKIPPED']),
  error: z.string().nullable(),
});
export type StockAdjustItemResult = z.infer<typeof StockAdjustItemResultSchema>;

export const StockAdjustResponseSchema = z.object({
  ok: z.literal(true),
  operationId: z.string(),
  depositId: z.number().int().positive(),
  adjustedAt: z.string().datetime(),
  results: z.array(StockAdjustItemResultSchema),
  stockReport: StockConsistencyReportSchema,
  draft: ProductDraftSchema,
  operation: OperationRecordSchema,
});
export type StockAdjustResponse = z.infer<typeof StockAdjustResponseSchema>;

// ---------------------------------------------------------------------------
// 5. Bling OAuth Status & Deposits API
// ---------------------------------------------------------------------------

export const BlingOAuthStatusResponseSchema = z.object({
  connected: z.boolean(),
  connectionState: BlingOAuthConnectionStateSchema,
  expiresAt: z.string().datetime().nullable(),
  refreshTokenPresent: z.boolean(),
  scope: z.string().nullable(),
  tokenType: z.string().nullable(),
  lastRefreshedAt: z.string().datetime().nullable(),
  lastError: z.string().nullable(),
});
export type BlingOAuthStatusResponse = z.infer<typeof BlingOAuthStatusResponseSchema>;

export const BlingOAuthAuthorizeResponseSchema = z.object({
  authorizeUrl: z.string().url(),
  state: z.string().min(1),
  expiresAt: z.string().datetime(),
});
export type BlingOAuthAuthorizeResponse = z.infer<typeof BlingOAuthAuthorizeResponseSchema>;

export const DepositOptionSchema = z.object({
  id: z.number().int().positive(),
  descricao: z.string(),
  situacao: z.number().int(),
  padrao: z.boolean(),
  desconsiderarSaldo: z.boolean(),
});
export type DepositOption = z.infer<typeof DepositOptionSchema>;

export const CatalogParentSkuItemSchema = z.object({
  id: z.number().int().positive(),
  sku: z.string(),
  name: z.string(),
  formato: z.enum(['S', 'V', 'E']),
  tipo: z.enum(['P', 'S', 'N']),
  situacao: z.enum(['A', 'I']),
});
export type CatalogParentSkuItem = z.infer<typeof CatalogParentSkuItemSchema>;

export const CatalogPrefixSummarySchema = z.object({
  prefix: z.string(),
  count: z.number().int().min(0),
  highestNumber: z.number().int().nullable(),
  highestSku: z.string().nullable(),
});
export type CatalogPrefixSummary = z.infer<typeof CatalogPrefixSummarySchema>;

export const CatalogParentSkusResponseSchema = z.object({
  scannedAt: z.string().datetime(),
  pagesFetched: z.number().int().min(0),
  totalParents: z.number().int().min(0),
  byPrefix: z.array(CatalogPrefixSummarySchema),
  items: z.array(CatalogParentSkuItemSchema),
});
export type CatalogParentSkusResponse = z.infer<typeof CatalogParentSkusResponseSchema>;

export const ListDepositsResponseSchema = z.object({
  items: z.array(DepositOptionSchema),
  defaultDepositId: z.number().int().positive().nullable(),
});
export type ListDepositsResponse = z.infer<typeof ListDepositsResponseSchema>;

// ---------------------------------------------------------------------------
// 6. Health & Readiness
// ---------------------------------------------------------------------------

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string(),
  version: z.string(),
  uptimeSeconds: z.number().nonnegative(),
  timestamp: z.string().datetime(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const DependencyCheckSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().nonnegative().optional(),
  detail: z.string().optional(),
});
export type DependencyCheck = z.infer<typeof DependencyCheckSchema>;

export const ReadyResponseSchema = z.object({
  status: z.enum(['ready', 'degraded', 'not_ready']),
  checks: z.object({
    sqlite: DependencyCheckSchema,
    redis: DependencyCheckSchema,
    blingOAuth: DependencyCheckSchema,
  }),
  timestamp: z.string().datetime(),
});
export type ReadyResponse = z.infer<typeof ReadyResponseSchema>;
