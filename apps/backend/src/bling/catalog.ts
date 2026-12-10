import {
  BLING_RATE_LIMITS,
  BlingDepositsResponseSchema,
  BlingProductDetailResponseSchema,
  BlingProductListResponseSchema,
  type BlingDeposit,
  type BlingProductDetail,
  type BlingProductListCriterio,
  type BlingProductListItem,
  type BlingProductListTipo,
} from '@byjoyce/shared';
import { BlingHttpClient } from './client.js';
import {
  BlingApiError,
  NoopBlingAuditLogger,
  type BlingAuditLogger,
  type BlingCatalogScanResult,
  type BlingCatalogSkuEntry,
  type BlingConfig,
  type BlingDepositResolutionResult,
  type BlingRequestContext,
} from './types.js';

const MAX_PAGINATION_PAGES = 5_000;
const SKU_QUERY_CHUNK_SIZE = 50;

export interface BlingCatalogServiceDeps {
  client: BlingHttpClient;
  config: BlingConfig;
  auditLogger?: BlingAuditLogger;
  nowFn?: () => number;
}

export interface ListAllCatalogSkusOptions {
  /** Defaults to 5 (Todos — active, inactive, and excluded, avoiding any Bling SKU collision). */
  criterio?: BlingProductListCriterio;
  /** Page size (max 100 per Bling API v3). Default: 100. */
  limite?: number;
  /**
   * When true, ensures every parent with formato === 'V' has its child variations verified
   * via GET /produtos/variacoes/{idProdutoPai} if not already captured by the flat scan
   * (or always if `forceInspectAllVariationParents` is true). Default: true.
   */
  inspectVariationParents?: boolean;
  /** Forces calling GET /produtos/variacoes/{idProdutoPai} for every formato === 'V' parent. */
  forceInspectAllVariationParents?: boolean;
}

/**
 * Exhaustive Bling API v3 catalog reader:
 * - Scans ALL products and ALL variations across ALL pages (never trusts ordering or last item)
 * - Performs targeted SKU collision/reconciliation lookups via `GET /produtos?codigos[]=...&criterio=5`
 * - Lists active deposits and resolves the target deposit safely via `GET /depositos`
 */
export class BlingCatalogService {
  private readonly client: BlingHttpClient;
  private readonly config: BlingConfig;
  private readonly auditLogger: BlingAuditLogger;
  private readonly nowFn: () => number;

  constructor(deps: BlingCatalogServiceDeps) {
    this.client = deps.client;
    this.config = deps.config;
    this.auditLogger = deps.auditLogger ?? new NoopBlingAuditLogger();
    this.nowFn = deps.nowFn ?? Date.now;
  }

  /**
   * Exhaustively scans the Bling product catalog (parents + simple products + variations)
   * across every page and returns every indexed SKU and product ID.
   */
  public async listAllCatalogSkus(
    ctx: BlingRequestContext = {},
    options: ListAllCatalogSkusOptions = {},
  ): Promise<BlingCatalogScanResult> {
    const criterio: BlingProductListCriterio = options.criterio ?? 5;
    const limite = Math.max(1, Math.min(options.limite ?? BLING_RATE_LIMITS.DEFAULT_PAGE_LIMIT, 100));
    const inspectVariationParents = options.inspectVariationParents ?? true;
    const forceInspectAllVariationParents = options.forceInspectAllVariationParents ?? false;
    const correlationId = ctx.correlationId ?? `catalog-scan-${this.nowFn()}`;

    await this.auditLogger.log({
      eventType: 'SKU_SCAN_STARTED',
      correlationId,
      operationId: ctx.operationId ?? null,
      draftId: ctx.draftId ?? null,
      summary: `Starting exhaustive Bling catalog SKU scan (criterio=${criterio}, limite=${limite}).`,
      metadata: { criterio, limite },
    });

    const entriesById = new Map<number, BlingCatalogSkuEntry>();
    const parentsWithSeenChildren = new Set<number>();
    const variationParentIds = new Set<number>();
    let pagesFetched = 0;

    // 1. Scan all products with tipo=T (Todos)
    pagesFetched += await this.scanPaginatedProducts(
      'T',
      criterio,
      limite,
      ctx,
      entriesById,
      parentsWithSeenChildren,
      variationParentIds,
    );

    // 2. Also explicitly scan tipo=V (Variações) in case the account/endpoint excludes child variations from tipo=T
    pagesFetched += await this.scanPaginatedProducts(
      'V',
      criterio,
      limite,
      ctx,
      entriesById,
      parentsWithSeenChildren,
      variationParentIds,
    );

    // 3. Inspect GET /produtos/variacoes/{idProdutoPai} for any parent with formato === 'V'
    //    that did not yield children in the flat scans (or all parents when forced).
    let parentVariationsInspected = 0;
    if (inspectVariationParents) {
      for (const parentId of variationParentIds) {
        if (!forceInspectAllVariationParents && parentsWithSeenChildren.has(parentId)) {
          continue;
        }
        try {
          const detail = await this.getProductWithVariations(parentId, ctx);
          parentVariationsInspected += 1;
          for (const v of detail.variacoes ?? []) {
            const sku = (v.codigo ?? '').trim();
            if (!sku) continue;
            entriesById.set(v.id, {
              id: v.id,
              parentId,
              sku,
              name: v.nome,
              type: v.tipo ?? detail.tipo,
              situation: v.situacao ?? detail.situacao,
              format: v.formato ?? 'S',
              isVariation: true,
            });
          }
        } catch (err) {
          if (err instanceof BlingApiError && err.httpStatus === 404) {
            continue;
          }
          throw err;
        }
      }
    }

    const entries = Array.from(entriesById.values());
    const skus = Array.from(new Set(entries.map((e) => e.sku))).sort();

    return {
      entries,
      skus,
      pagesFetched,
      parentVariationsInspected,
      scannedAt: new Date(this.nowFn()).toISOString(),
    };
  }

  /**
   * Targeted lookup for specific SKUs via `GET /produtos?codigos[]=...&criterio=5`.
   * Chunks requests safely and filters results to exact case-insensitive SKU matches.
   */
  public async findBySkus(
    skus: string[],
    ctx: BlingRequestContext = {},
    criterio: BlingProductListCriterio = 5,
  ): Promise<BlingProductListItem[]> {
    const cleaned = Array.from(new Set(skus.map((s) => s.trim()).filter((s) => s.length > 0)));
    if (cleaned.length === 0) return [];

    const normalizedTargets = new Set(cleaned.map((s) => s.toUpperCase()));
    const matchesById = new Map<number, BlingProductListItem>();

    for (let i = 0; i < cleaned.length; i += SKU_QUERY_CHUNK_SIZE) {
      const chunk = cleaned.slice(i, i + SKU_QUERY_CHUNK_SIZE);
      let pagina = 1;
      const limite = BLING_RATE_LIMITS.DEFAULT_PAGE_LIMIT;

      while (pagina <= MAX_PAGINATION_PAGES) {
        const raw = await this.client.get<unknown>(
          '/produtos',
          {
            pagina,
            limite,
            criterio,
            tipo: 'T',
            'codigos[]': chunk,
          },
          ctx,
        );
        const parsed = BlingProductListResponseSchema.parse(raw);
        for (const item of parsed.data) {
          const itemSku = (item.codigo ?? '').trim().toUpperCase();
          if (itemSku && normalizedTargets.has(itemSku)) {
            matchesById.set(item.id, item);
          }
        }
        if (parsed.data.length < limite) break;
        pagina += 1;
      }
    }

    return Array.from(matchesById.values());
  }

  /**
   * Fetches a single product by Bling ID (`GET /produtos/{idProduto}`).
   */
  public async getProductById(
    productId: number,
    ctx: BlingRequestContext = {},
  ): Promise<BlingProductDetail> {
    const raw = await this.client.get<unknown>(`/produtos/${productId}`, undefined, ctx);
    return BlingProductDetailResponseSchema.parse(raw).data;
  }

  /**
   * Fetches a parent product and its full variations list (`GET /produtos/variacoes/{idProdutoPai}`).
   * Authoritative source for `variationId <-> codigo (SKU)` mapping after `POST /produtos`.
   */
  public async getProductWithVariations(
    parentProductId: number,
    ctx: BlingRequestContext = {},
  ): Promise<BlingProductDetail> {
    const raw = await this.client.get<unknown>(
      `/produtos/variacoes/${parentProductId}`,
      undefined,
      ctx,
    );
    return BlingProductDetailResponseSchema.parse(raw).data;
  }

  /**
   * Lists Bling deposits (`GET /depositos`) and resolves the default active deposit.
   */
  public async listDeposits(
    ctx: BlingRequestContext = {},
    options: { includeInactive?: boolean } = {},
  ): Promise<BlingDepositResolutionResult> {
    const deposits: BlingDeposit[] = [];
    const limite = BLING_RATE_LIMITS.DEFAULT_PAGE_LIMIT;
    let pagina = 1;

    while (pagina <= MAX_PAGINATION_PAGES) {
      const raw = await this.client.get<unknown>(
        '/depositos',
        {
          pagina,
          limite,
          situacao: options.includeInactive ? undefined : 1,
        },
        ctx,
      );
      const parsed = BlingDepositsResponseSchema.parse(raw);
      deposits.push(...parsed.data);
      if (parsed.data.length < limite) break;
      pagina += 1;
    }

    const activeDeposits = deposits.filter((d) => d.situacao === 1);

    let defaultDeposit: BlingDeposit | null = null;
    if (this.config.defaultDepositId !== null) {
      defaultDeposit =
        activeDeposits.find((d) => d.id === this.config.defaultDepositId) ?? null;
    }
    if (!defaultDeposit) {
      defaultDeposit =
        activeDeposits.find((d) => d.padrao) ??
        activeDeposits.find((d) => !d.desconsiderarSaldo) ??
        activeDeposits[0] ??
        null;
    }

    return {
      deposits,
      defaultDeposit,
    };
  }

  private async scanPaginatedProducts(
    tipo: BlingProductListTipo,
    criterio: BlingProductListCriterio,
    limite: number,
    ctx: BlingRequestContext,
    entriesById: Map<number, BlingCatalogSkuEntry>,
    parentsWithSeenChildren: Set<number>,
    variationParentIds: Set<number>,
  ): Promise<number> {
    let pagina = 1;
    let pagesFetched = 0;

    while (pagina <= MAX_PAGINATION_PAGES) {
      const raw = await this.client.get<unknown>(
        '/produtos',
        {
          pagina,
          limite,
          criterio,
          tipo,
        },
        ctx,
      );
      pagesFetched += 1;
      const parsed = BlingProductListResponseSchema.parse(raw);

      for (const item of parsed.data) {
        if (item.formato === 'V') {
          variationParentIds.add(item.id);
        }
        const parentId = item.idProdutoPai ?? null;
        if (parentId !== null) {
          parentsWithSeenChildren.add(parentId);
        }
        const sku = (item.codigo ?? '').trim();
        if (sku) {
          entriesById.set(item.id, {
            id: item.id,
            parentId,
            sku,
            name: item.nome,
            type: item.tipo,
            situation: item.situacao,
            format: item.formato,
            isVariation: parentId !== null || tipo === 'V',
          });
        }
      }

      if (parsed.data.length < limite) {
        break;
      }
      pagina += 1;
    }

    return pagesFetched;
  }
}
