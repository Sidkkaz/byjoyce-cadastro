import { z } from 'zod';

// ============================================================================
// Bling API v3 Verified Constants & URLs
// ============================================================================

export const BLING_API_BASE_URL = 'https://api.bling.com.br/Api/v3' as const;
export const BLING_OAUTH_AUTHORIZE_URL = 'https://www.bling.com.br/Api/v3/oauth/authorize' as const;
export const BLING_OAUTH_TOKEN_URL = 'https://api.bling.com.br/Api/v3/oauth/token' as const;
export const BLING_OAUTH_REVOKE_URL = 'https://api.bling.com.br/Api/v3/oauth/revoke' as const;

export const BLING_RATE_LIMITS = {
  MAX_REQ_PER_SECOND: 3,
  SAFE_REQ_PER_SECOND: 2.5,
  MAX_REQ_PER_DAY: 120_000,
  MAX_IDS_PER_STOCK_BALANCE_QUERY: 100,
  DEFAULT_PAGE_LIMIT: 100,
} as const;

export const BLING_HEADERS = {
  ENABLE_JWT: 'enable-jwt',
  ENABLE_JWT_VALUE: '1',
  ACCEPT_OAUTH: '1.0',
} as const;

// ============================================================================
// OAuth 2.0 + JWT Schemas
// ============================================================================

export const BlingOAuthTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.coerce.number().int().positive(),
  token_type: z.string().min(1).default('Bearer'),
  scope: z
    .string()
    .nullable()
    .optional()
    .transform((v) => v ?? ''),
  refresh_token: z.string().min(1),
});
export type BlingOAuthTokenResponse = z.infer<typeof BlingOAuthTokenResponseSchema>;

export const BlingOAuthConnectionStateSchema = z.enum([
  'DISCONNECTED',
  'CONNECTED',
  'NEEDS_REAUTH',
]);
export type BlingOAuthConnectionState = z.infer<typeof BlingOAuthConnectionStateSchema>;

// ============================================================================
// Bling API v3 Product Enums & Sub-objects
// ============================================================================

export const BlingProductTypeSchema = z.enum(['P', 'S', 'N']);
export type BlingProductType = z.infer<typeof BlingProductTypeSchema>;

export const BlingProductSituationSchema = z.enum(['A', 'I']);
export type BlingProductSituation = z.infer<typeof BlingProductSituationSchema>;

export const BlingProductFormatSchema = z.enum(['S', 'V', 'E']);
export type BlingProductFormat = z.infer<typeof BlingProductFormatSchema>;

export const BlingVariationFormatSchema = z.enum(['S', 'E']);
export type BlingVariationFormat = z.infer<typeof BlingVariationFormatSchema>;

export const BlingProductionTypeSchema = z.enum(['P', 'T']);
export type BlingProductionType = z.infer<typeof BlingProductionTypeSchema>;

export const BlingConditionSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);
export type BlingCondition = z.infer<typeof BlingConditionSchema>;

export const BlingDimensionUnitSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);
export type BlingDimensionUnit = z.infer<typeof BlingDimensionUnitSchema>;

/**
 * GET /produtos query criterio:
 * 1 = Últimos incluídos (default), 2 = Ativos, 3 = Inativos, 4 = Excluídos, 5 = Todos (incl. excluídos)
 */
export const BlingProductListCriterioSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);
export type BlingProductListCriterio = z.infer<typeof BlingProductListCriterioSchema>;

/**
 * GET /produtos query tipo:
 * T = Todos, P = Produtos, S = Serviços, E = Composições, PS = Produtos simples, C = Com variações, V = Variações
 */
export const BlingProductListTipoSchema = z.enum(['T', 'P', 'S', 'E', 'PS', 'C', 'V']);
export type BlingProductListTipo = z.infer<typeof BlingProductListTipoSchema>;

export const BlingIdRefSchema = z.object({
  id: z.number().int().positive(),
});
export type BlingIdRef = z.infer<typeof BlingIdRefSchema>;

export const BlingDimensionsSchema = z.object({
  largura: z.number().nonnegative().optional(),
  altura: z.number().nonnegative().optional(),
  profundidade: z.number().nonnegative().optional(),
  unidadeMedida: BlingDimensionUnitSchema.optional(),
});
export type BlingDimensions = z.infer<typeof BlingDimensionsSchema>;

export const BlingTributacaoSchema = z.object({
  origem: z.number().int().min(0).max(8).optional(),
  nFCI: z.string().optional(),
  ncm: z.string().optional(),
  cest: z.string().optional(),
  codigoListaServicos: z.string().optional(),
  spedTipoItem: z.string().optional(),
  codigoItem: z.string().optional(),
  percentualTributos: z.number().optional(),
  valorBaseStRetencao: z.number().optional(),
  valorStRetencao: z.number().optional(),
  valorICMSSubstituto: z.number().optional(),
  codigoExcecaoTipi: z.string().optional(),
  classeEnquadramentoIpi: z.string().optional(),
  valorIpiFixo: z.number().optional(),
  codigoSeloIpi: z.string().optional(),
  valorPisFixo: z.number().optional(),
  valorCofinsFixo: z.number().optional(),
  dadosAdicionais: z.string().optional(),
  grupoProduto: BlingIdRefSchema.optional(),
});
export type BlingTributacao = z.infer<typeof BlingTributacaoSchema>;

/**
 * Stock metadata accepted on POST /produtos.
 * NEVER sets actual stock quantity (saldoVirtualTotal is readOnly).
 */
export const BlingProductStockMetadataSchema = z.object({
  minimo: z.number().nonnegative().optional(),
  maximo: z.number().nonnegative().optional(),
  crossdocking: z.number().int().min(0).optional(),
  localizacao: z.string().optional(),
});
export type BlingProductStockMetadata = z.infer<typeof BlingProductStockMetadataSchema>;

/**
 * Media object for POST /produtos.
 * Omit entirely when no media is attached (video & imagens required when midia is sent).
 */
export const BlingProductMediaRequestSchema = z.object({
  video: z.object({
    url: z.string(),
  }),
  imagens: z.object({
    imagensURL: z.array(z.object({ link: z.string().url() })),
  }),
});
export type BlingProductMediaRequest = z.infer<typeof BlingProductMediaRequestSchema>;

// ============================================================================
// GET /produtos & GET /produtos/variacoes/{idProdutoPai}
// ============================================================================

export const BlingProductListItemSchema = z.object({
  id: z.number().int().positive(),
  idProdutoPai: z.number().int().positive().nullable().optional(),
  nome: z.string(),
  codigo: z.string().nullable().optional(),
  preco: z.number().optional(),
  precoCusto: z.number().optional(),
  estoque: z
    .object({
      saldoVirtualTotal: z.number(),
    })
    .optional(),
  tipo: BlingProductTypeSchema,
  situacao: BlingProductSituationSchema,
  formato: BlingProductFormatSchema,
  descricaoCurta: z.string().nullable().optional(),
  imagemURL: z.string().nullable().optional(),
});
export type BlingProductListItem = z.infer<typeof BlingProductListItemSchema>;

export const BlingProductListResponseSchema = z.object({
  data: z.array(BlingProductListItemSchema),
});
export type BlingProductListResponse = z.infer<typeof BlingProductListResponseSchema>;

export const BlingVariationInfoResponseSchema = z.object({
  nome: z.string(),
  ordem: z.number().int().optional(),
  produtoPai: z
    .object({
      id: z.number().int().positive().optional(),
      cloneInfo: z.boolean().optional(),
    })
    .optional(),
});
export type BlingVariationInfoResponse = z.infer<typeof BlingVariationInfoResponseSchema>;

export const BlingVariationDetailSchema = z.object({
  id: z.number().int().positive(),
  nome: z.string(),
  codigo: z.string().nullable().optional(),
  preco: z.number().optional(),
  tipo: BlingProductTypeSchema.optional(),
  situacao: BlingProductSituationSchema.optional(),
  formato: BlingProductFormatSchema.optional(),
  variacao: BlingVariationInfoResponseSchema.optional(),
});
export type BlingVariationDetail = z.infer<typeof BlingVariationDetailSchema>;

export const BlingProductDetailSchema = z.object({
  id: z.number().int().positive(),
  nome: z.string(),
  codigo: z.string().nullable().optional(),
  preco: z.number().optional(),
  tipo: BlingProductTypeSchema,
  situacao: BlingProductSituationSchema,
  formato: BlingProductFormatSchema,
  descricaoCurta: z.string().nullable().optional(),
  descricaoComplementar: z.string().nullable().optional(),
  unidade: z.string().nullable().optional(),
  pesoLiquido: z.number().optional(),
  pesoBruto: z.number().optional(),
  volumes: z.number().optional(),
  itensPorCaixa: z.number().optional(),
  gtin: z.string().nullable().optional(),
  tipoProducao: BlingProductionTypeSchema.optional(),
  condicao: BlingConditionSchema.optional(),
  freteGratis: z.boolean().optional(),
  marca: z.string().nullable().optional(),
  observacoes: z.string().nullable().optional(),
  dimensoes: BlingDimensionsSchema.optional(),
  tributacao: BlingTributacaoSchema.optional(),
  variacoes: z.array(BlingVariationDetailSchema).optional(),
});
export type BlingProductDetail = z.infer<typeof BlingProductDetailSchema>;

export const BlingProductDetailResponseSchema = z.object({
  data: BlingProductDetailSchema,
});
export type BlingProductDetailResponse = z.infer<typeof BlingProductDetailResponseSchema>;

// ============================================================================
// POST /produtos Request & 201 Response
// ============================================================================

export const BlingVariationCreatePayloadSchema = z.object({
  nome: z.string().min(1).max(120),
  codigo: z.string().min(1).max(60),
  preco: z.number().nonnegative().optional(),
  tipo: BlingProductTypeSchema,
  situacao: BlingProductSituationSchema,
  formato: BlingVariationFormatSchema,
  unidade: z.string().optional(),
  pesoLiquido: z.number().nonnegative().optional(),
  pesoBruto: z.number().nonnegative().optional(),
  gtin: z.string().optional(),
  dimensoes: BlingDimensionsSchema.optional(),
  tributacao: BlingTributacaoSchema.optional(),
  /**
   * Note (Bling changelog #149): Do NOT send `variacao.atributos`.
   */
  variacao: z.object({
    nome: z.string().min(1),
    ordem: z.number().int().min(1),
    produtoPai: z.object({
      cloneInfo: z.boolean(),
    }),
  }),
});
export type BlingVariationCreatePayload = z.infer<typeof BlingVariationCreatePayloadSchema>;

export const BlingProductCreateRequestSchema = z.object({
  nome: z.string().min(1).max(120),
  codigo: z.string().min(1).max(60).optional(),
  preco: z.number().nonnegative().optional(),
  tipo: BlingProductTypeSchema,
  situacao: BlingProductSituationSchema,
  formato: BlingProductFormatSchema,
  descricaoCurta: z.string().optional(),
  descricaoComplementar: z.string().optional(),
  unidade: z.string().optional(),
  pesoLiquido: z.number().nonnegative().optional(),
  pesoBruto: z.number().nonnegative().optional(),
  volumes: z.number().int().positive().optional(),
  itensPorCaixa: z.number().positive().optional(),
  gtin: z.string().optional(),
  gtinEmbalagem: z.string().optional(),
  tipoProducao: BlingProductionTypeSchema.optional(),
  condicao: BlingConditionSchema.optional(),
  freteGratis: z.boolean().optional(),
  marca: z.string().optional(),
  linkExterno: z.string().optional(),
  observacoes: z.string().optional(),
  dataValidade: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  categoria: BlingIdRefSchema.optional(),
  linhaProduto: BlingIdRefSchema.optional(),
  actionEstoque: z.enum(['Z', 'T']).optional(),
  dimensoes: BlingDimensionsSchema.optional(),
  tributacao: BlingTributacaoSchema.optional(),
  estoque: BlingProductStockMetadataSchema.optional(),
  midia: BlingProductMediaRequestSchema.optional(),
  variacoes: z.array(BlingVariationCreatePayloadSchema).optional(),
});
export type BlingProductCreateRequest = z.infer<typeof BlingProductCreateRequestSchema>;

export const BlingSavedVariationItemSchema = z.object({
  id: z.number().int().positive(),
  warnings: z.array(z.string()).optional(),
});
export type BlingSavedVariationItem = z.infer<typeof BlingSavedVariationItemSchema>;

/**
 * 201 Created response from POST /produtos.
 * Note: variations.saved[] contains only IDs; follow up with GET /produtos/variacoes/{parentId}
 * to map each variation ID to its authoritative SKU (`codigo`).
 */
export const BlingProductCreateResponseSchema = z.object({
  data: z.object({
    id: z.number().int().positive(),
    variations: z
      .object({
        saved: z.array(BlingSavedVariationItemSchema).optional(),
        updated: z.array(BlingSavedVariationItemSchema).optional(),
        deleted: z.array(BlingSavedVariationItemSchema).optional(),
      })
      .optional(),
    warnings: z.array(z.string()).optional(),
  }),
});
export type BlingProductCreateResponse = z.infer<typeof BlingProductCreateResponseSchema>;

// ============================================================================
// GET /depositos
// ============================================================================

export const BlingDepositSchema = z.object({
  id: z.number().int().positive(),
  descricao: z.string(),
  situacao: z.union([z.literal(0), z.literal(1)]),
  padrao: z.boolean(),
  desconsiderarSaldo: z.boolean(),
});
export type BlingDeposit = z.infer<typeof BlingDepositSchema>;

export const BlingDepositsResponseSchema = z.object({
  data: z.array(BlingDepositSchema),
});
export type BlingDepositsResponse = z.infer<typeof BlingDepositsResponseSchema>;

// ============================================================================
// POST /estoques & GET /estoques/saldos*
// ============================================================================

/**
 * B = Balanço (sets absolute balance — preferred for safe idempotent initial stock),
 * E = Entrada (adds to balance),
 * S = Saída (subtracts from balance).
 */
export const BlingStockOperationSchema = z.enum(['B', 'E', 'S']);
export type BlingStockOperation = z.infer<typeof BlingStockOperationSchema>;

export const BlingStockCreateRequestSchema = z.object({
  produto: z.object({
    id: z.number().int().positive(),
    codigo: z.string().optional(),
  }),
  deposito: z.object({
    id: z.number().int().positive(),
  }),
  operacao: BlingStockOperationSchema,
  quantidade: z.number().nonnegative(),
  preco: z.number().nonnegative().optional(),
  custo: z.number().nonnegative().optional(),
  observacoes: z.string().optional(),
});
export type BlingStockCreateRequest = z.infer<typeof BlingStockCreateRequestSchema>;

export const BlingStockCreateResponseSchema = z.object({
  data: z.object({
    id: z.number().int().positive(),
  }),
});
export type BlingStockCreateResponse = z.infer<typeof BlingStockCreateResponseSchema>;

export const BlingDepositBalanceEntrySchema = z.object({
  id: z.number().int().positive(),
  saldoFisico: z.number(),
  saldoVirtual: z.number(),
  saldoMultiempresa: z.number().optional(),
});
export type BlingDepositBalanceEntry = z.infer<typeof BlingDepositBalanceEntrySchema>;

export const BlingStockBalanceItemSchema = z.object({
  produto: z.object({
    id: z.number().int().positive(),
    codigo: z.string().nullable().optional(),
  }),
  saldoFisicoTotal: z.number(),
  saldoVirtualTotal: z.number(),
  saldoMultiempresa: z.number().optional(),
  depositos: z.array(BlingDepositBalanceEntrySchema).optional(),
});
export type BlingStockBalanceItem = z.infer<typeof BlingStockBalanceItemSchema>;

export const BlingStockBalancesResponseSchema = z.object({
  data: z.array(BlingStockBalanceItemSchema),
});
export type BlingStockBalancesResponse = z.infer<typeof BlingStockBalancesResponseSchema>;

export const StockConsistencyItemSchema = z.object({
  sku: z.string().min(1),
  productId: z.number().int().positive(),
  variationId: z.number().int().positive().nullable().default(null),
  depositId: z.number().int().positive(),
  expected: z.number().nonnegative(),
  actual: z.number().nullable(),
  corrected: z.boolean().default(false),
  attempts: z.number().int().min(0).default(1),
  status: z.enum(['VERIFIED', 'CORRECTED', 'MISMATCH', 'FAILED', 'SKIPPED']),
  error: z.string().nullable().default(null),
});
export type StockConsistencyItem = z.infer<typeof StockConsistencyItemSchema>;

export const StockConsistencyReportSchema = z.object({
  operationId: z.string().min(1),
  depositId: z.number().int().positive(),
  items: z.array(StockConsistencyItemSchema),
  allVerified: z.boolean(),
  divergencesFound: z.number().int().min(0),
  correctionsApplied: z.number().int().min(0),
  requiresManualIntervention: z.boolean(),
  checkedAt: z.string().datetime(),
});
export type StockConsistencyReport = z.infer<typeof StockConsistencyReportSchema>;

// ============================================================================
// Bling API v3 Error Contract & Classification
// ============================================================================

export const BlingErrorFieldCollectionItemSchema = z.object({
  index: z.number().int().optional(),
  code: z.number().int().optional(),
  msg: z.string(),
  element: z.string().optional(),
  namespace: z.string().optional(),
});

export const BlingErrorFieldSchema = z.object({
  code: z.number().int().optional(),
  msg: z.string(),
  element: z.string().optional(),
  namespace: z.string().optional(),
  collection: z.array(BlingErrorFieldCollectionItemSchema).optional(),
});
export type BlingErrorField = z.infer<typeof BlingErrorFieldSchema>;

export const BlingErrorResponseSchema = z.object({
  error: z.object({
    type: z.string(),
    message: z.string(),
    description: z.string().optional().default(''),
    limit: z.number().optional(),
    period: z.enum(['second', 'day']).optional(),
    fields: z.array(BlingErrorFieldSchema).optional(),
  }),
});
export type BlingErrorResponse = z.infer<typeof BlingErrorResponseSchema>;

export const BlingErrorCategorySchema = z.enum([
  'VALIDATION',
  'AUTH_EXPIRED',
  'AUTH_REAUTH_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMIT_SECOND',
  'RATE_LIMIT_DAY',
  'SERVER_ERROR',
  'NETWORK_TIMEOUT',
  'UNKNOWN',
]);
export type BlingErrorCategory = z.infer<typeof BlingErrorCategorySchema>;

export interface BlingNormalizedError {
  httpStatus: number;
  category: BlingErrorCategory;
  blingType: string;
  message: string;
  description: string;
  retryable: boolean;
  requiresReconciliation: boolean;
  fields?: BlingErrorField[];
}
