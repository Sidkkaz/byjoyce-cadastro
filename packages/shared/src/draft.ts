import { z } from 'zod';
import { DimensionsCmSchema } from './domain-config.js';
import { OperationStateSchema, StockSyncStatusSchema } from './state-machine.js';

export const ConfidenceLevelSchema = z.enum(['HIGH', 'MEDIUM', 'LOW']);
export type ConfidenceLevel = z.infer<typeof ConfidenceLevelSchema>;

export const ValidationSeveritySchema = z.enum(['ERROR', 'WARNING', 'INFO']);
export type ValidationSeverity = z.infer<typeof ValidationSeveritySchema>;

export const ParserEngineSchema = z.enum(['deterministic', 'llm', 'hybrid']);
export type ParserEngine = z.infer<typeof ParserEngineSchema>;

export const SkuOriginSchema = z.enum([
  'BLING_AUTO_SEQUENCE',
  'OPERATOR_OVERRIDE',
  'MESSAGE_EXPLICIT',
]);
export type SkuOrigin = z.infer<typeof SkuOriginSchema>;

export const ProductFormatSchema = z.enum(['S', 'V']);
export type ProductFormat = z.infer<typeof ProductFormatSchema>;

export const ValidationIssueSchema = z.object({
  code: z.string().min(1),
  field: z.string().min(1),
  severity: ValidationSeveritySchema,
  message: z.string().min(1),
  blocking: z.boolean(),
});
export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

export const MediaAttachmentSchema = z.object({
  url: z.string().url().optional(),
  mimetype: z.string().optional(),
  caption: z.string().optional(),
  sha256: z.string().optional(),
  fileLength: z.number().int().nonnegative().optional(),
  source: z.enum(['whatsapp', 'external_url']).default('whatsapp'),
});
export type MediaAttachment = z.infer<typeof MediaAttachmentSchema>;

export const VariationDraftSchema = z.object({
  id: z.string().min(1),
  sku: z.string().min(1).max(60),
  skuSuffix: z.string().min(1).max(40),
  skuOrigin: SkuOriginSchema,
  attributeName: z.string().min(1).default('COR'),
  attributeValue: z.string().min(1),
  /**
   * Supports multi-attribute variations (e.g. { Cor: "Preta", Tamanho: "M" }).
   */
  attributes: z.record(z.string(), z.string()).default({}),
  /**
   * Canonical Bling v3 variation name: e.g. "COR:DOURADO" or "Cor:Preta;Tamanho:M"
   */
  blingVariationName: z.string().min(1),
  order: z.number().int().min(1),
  quantity: z.number().int().min(0),
  price: z.number().nonnegative(),
  costPrice: z.number().nonnegative(),
  netWeightKg: z.number().nonnegative().nullable(),
  grossWeightKg: z.number().nonnegative().nullable(),
  gtin: z.string().max(20).nullable().default(null),
  cloneParentInfo: z.boolean().default(true),
  inheritedFields: z.array(z.string()).default([]),
  overriddenFields: z.array(z.string()).default([]),
  pendingFields: z.array(z.string()).default([]),
  blingProductId: z.number().int().positive().nullable().default(null),
  stockStatus: StockSyncStatusSchema.default('PENDING'),
  stockMovementId: z.number().int().positive().nullable().default(null),
  stockVerifiedQuantity: z.number().nullable().default(null),
  stockError: z.string().nullable().default(null),
});
export type VariationDraft = z.infer<typeof VariationDraftSchema>;

export const ProductDraftSchema = z.object({
  id: z.string().min(1),
  operationId: z.string().min(1),
  /**
   * Optimistic concurrency token incremented on every PATCH or recalculation.
   */
  version: z.number().int().min(1),
  state: OperationStateSchema,
  name: z.string().min(1).max(120),
  sku: z.string().min(1).max(60),
  skuPrefix: z.string().min(1).max(12),
  skuOrigin: SkuOriginSchema,
  productFormat: ProductFormatSchema,
  productType: z.enum(['P', 'S', 'N']).default('P'),
  situation: z.enum(['A', 'I']).default('A'),
  unit: z.string().min(1).max(6),
  brand: z.string().min(1).max(120),
  price: z.number().nonnegative(),
  costPrice: z.number().nonnegative(),
  /**
   * For productFormat === 'S', holds initial stock to launch in Bling.
   * For productFormat === 'V', MUST be 0 (stock is launched per variation child).
   */
  quantity: z.number().int().min(0),
  netWeightKg: z.number().nonnegative().nullable(),
  grossWeightKg: z.number().nonnegative().nullable(),
  dimensionsCm: DimensionsCmSchema,
  ncm: z.string().nullable().default(null),
  cest: z.string().nullable().default(null),
  origin: z.number().int().min(0).max(8).nullable().default(null),
  gtin: z.string().max(20).nullable().default(null),
  shortDescription: z.string().nullable().default(null),
  complementaryDescription: z.string().nullable().default(null),
  observations: z.string().nullable().default(null),
  categoryId: z.number().int().positive().nullable().default(null),
  depositId: z.number().int().positive().nullable().default(null),
  itemsPerBox: z.number().int().positive().default(1),
  volumes: z.number().int().positive().default(1),
  crossDockingDays: z.number().int().min(0).default(0),
  freeShipping: z.boolean().default(false),
  condition: z.union([z.literal(0), z.literal(1), z.literal(2)]).default(1),
  productionType: z.enum(['P', 'T']).default('T'),
  spedItemType: z.string().default('00'),
  media: z.array(MediaAttachmentSchema).default([]),
  variations: z.array(VariationDraftSchema).default([]),
  confidence: ConfidenceLevelSchema,
  parserEngine: ParserEngineSchema,
  inheritedFields: z.array(z.string()).default([]),
  overriddenFields: z.array(z.string()).default([]),
  pendingFields: z.array(z.string()).default([]),
  validationIssues: z.array(ValidationIssueSchema).default([]),
  /**
   * Deterministic SHA-256 hash of publishable draft fields to detect edits after approval.
   */
  draftHash: z.string().nullable().default(null),
  rawMessageText: z.string(),
  senderJid: z.string(),
  senderName: z.string().nullable(),
  whatsappMessageId: z.string(),
  blingParentProductId: z.number().int().positive().nullable().default(null),
  simpleStockStatus: StockSyncStatusSchema.default('PENDING'),
  simpleStockMovementId: z.number().int().positive().nullable().default(null),
  simpleStockVerifiedQuantity: z.number().nullable().default(null),
  simpleStockError: z.string().nullable().default(null),
  approvedBy: z.string().nullable().default(null),
  approvedAt: z.string().datetime().nullable().default(null),
  expiresAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ProductDraft = z.infer<typeof ProductDraftSchema>;
