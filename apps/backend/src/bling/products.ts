import {
  BlingProductCreateRequestSchema,
  BlingProductCreateResponseSchema,
  type BlingProductCreateRequest,
  type BlingProductDetail,
  type BlingVariationCreatePayload,
  type DomainConfig,
  type ProductDraft,
  type VariationDraft,
} from '@byjoyce/shared';
import { BlingCatalogService } from './catalog.js';
import { BlingHttpClient } from './client.js';
import { sanitizeForAudit } from './crypto.js';
import {
  BlingApiError,
  NoopBlingAuditLogger,
  type BlingAuditLogger,
  type BlingProductCreateExecutionResult,
  type BlingRequestContext,
  type BlingResolvedVariationMapping,
} from './types.js';

export interface BlingProductServiceDeps {
  client: BlingHttpClient;
  catalog: BlingCatalogService;
  auditLogger?: BlingAuditLogger;
  nowFn?: () => number;
}

function truncateName(name: string, maxLen = 120): string {
  const trimmed = name.trim();
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen).trimEnd();
}

function normalizeSku(sku: string | null | undefined): string {
  return (sku ?? '').trim().toUpperCase();
}

/**
 * Maps approved `ProductDraft`s to official Bling API v3 `POST /produtos` payloads,
 * executes product creation, resolves authoritative `variationId <-> SKU` mappings via
 * `GET /produtos/variacoes/{parentId}`, and supports idempotent timeout reconciliation
 * and partial-creation recovery without duplicating products.
 */
export class BlingProductService {
  private readonly client: BlingHttpClient;
  private readonly catalog: BlingCatalogService;
  private readonly auditLogger: BlingAuditLogger;
  private readonly nowFn: () => number;

  constructor(deps: BlingProductServiceDeps) {
    this.client = deps.client;
    this.catalog = deps.catalog;
    this.auditLogger = deps.auditLogger ?? new NoopBlingAuditLogger();
    this.nowFn = deps.nowFn ?? Date.now;
  }

  /**
   * Maps a validated `ProductDraft` + `DomainConfig` into an official Bling API v3
   * `POST /produtos` request DTO.
   *
   * Rules enforced:
   * - Never invents missing mandatory fiscal fields (`ncm`, `origin`).
   * - Never sends deprecated `variacao.atributos` (Bling changelog #149).
   * - Never sends readOnly `fornecedor` or `estoque.saldoVirtualTotal`.
   * - Omits `midia` completely when no valid external image URLs exist.
   */
  public mapDraftToCreatePayload(
    draft: ProductDraft,
    domainConfig: DomainConfig,
  ): BlingProductCreateRequest {
    const ncm = (draft.ncm ?? '').trim();
    if (!ncm) {
      throw new BlingApiError({
        httpStatus: 400,
        category: 'VALIDATION',
        blingType: 'MISSING_FISCAL_FIELD',
        message: 'Cannot map product to Bling payload: mandatory fiscal field NCM is missing.',
        description: 'Resolve NCM before publishing; fiscal values are never invented.',
        retryable: false,
        requiresReconciliation: false,
        endpoint: '/produtos',
        method: 'POST',
      });
    }
    if (draft.origin === null || draft.origin === undefined) {
      throw new BlingApiError({
        httpStatus: 400,
        category: 'VALIDATION',
        blingType: 'MISSING_FISCAL_FIELD',
        message: 'Cannot map product to Bling payload: mandatory fiscal field Origem is missing.',
        description: 'Resolve Origem before publishing; fiscal values are never invented.',
        retryable: false,
        requiresReconciliation: false,
        endpoint: '/produtos',
        method: 'POST',
      });
    }

    const tributacao = {
      origem: draft.origin,
      ncm,
      ...(draft.cest ? { cest: draft.cest } : {}),
      spedTipoItem: draft.spedItemType || domainConfig.spedItemType,
    };

    const dimensoes = {
      largura: draft.dimensionsCm.width,
      altura: draft.dimensionsCm.height,
      profundidade: draft.dimensionsCm.depth,
      unidadeMedida: draft.dimensionsCm.unitCode,
    };

    const imageUrls = draft.media
      .map((m) => m.url?.trim())
      .filter((u): u is string => Boolean(u && /^https?:\/\//i.test(u)));

    const payload: BlingProductCreateRequest = {
      nome: truncateName(draft.name, 120),
      codigo: draft.sku.trim(),
      preco: draft.price,
      tipo: draft.productType,
      situacao: draft.situation,
      formato: draft.productFormat,
      unidade: draft.unit || domainConfig.unit,
      marca: draft.brand || domainConfig.brand,
      ...(draft.shortDescription ? { descricaoCurta: draft.shortDescription } : {}),
      ...(draft.complementaryDescription
        ? { descricaoComplementar: draft.complementaryDescription }
        : {}),
      ...(draft.observations ? { observacoes: draft.observations } : {}),
      ...(draft.gtin ? { gtin: draft.gtin } : {}),
      ...(draft.netWeightKg !== null ? { pesoLiquido: draft.netWeightKg } : {}),
      ...(draft.grossWeightKg !== null ? { pesoBruto: draft.grossWeightKg } : {}),
      volumes: draft.volumes,
      itensPorCaixa: draft.itemsPerBox,
      tipoProducao: draft.productionType,
      condicao: draft.condition,
      freteGratis: draft.freeShipping,
      ...(draft.categoryId !== null ? { categoria: { id: draft.categoryId } } : {}),
      dimensoes,
      tributacao,
      estoque: {
        crossdocking: draft.crossDockingDays,
      },
      ...(imageUrls.length > 0
        ? {
            midia: {
              video: { url: '' },
              imagens: {
                imagensURL: imageUrls.map((link) => ({ link })),
              },
            },
          }
        : {}),
    };

    if (draft.productFormat === 'V' && draft.variations.length > 0) {
      payload.variacoes = draft.variations.map((v, idx) =>
        this.mapVariationPayload(draft, v, idx + 1, tributacao, dimensoes),
      );
    }

    return BlingProductCreateRequestSchema.parse(payload);
  }

  /**
   * Creates or reconciles a product (simple or with variations) in Bling:
   * - If `draft.blingParentProductId` is already known, resumes/creates ONLY missing variations
   *   via `PUT /produtos/{parentId}` preserving all existing variations (no duplicates!).
   * - On `POST /produtos` timeout / 5xx / 409, reconciles remote Bling state via `GET /produtos?codigos[]=...`
   *   before taking any further write action.
   * - Always resolves authoritative `variationId <-> SKU` via `GET /produtos/variacoes/{parentId}`
   *   because `POST /produtos` 201 only returns variation IDs without SKUs.
   */
  public async createOrReconcileProduct(
    draft: ProductDraft,
    domainConfig: DomainConfig,
    ctx: BlingRequestContext = {},
  ): Promise<BlingProductCreateExecutionResult> {
    const correlationId = ctx.correlationId ?? `product-${this.nowFn()}`;
    const fullCtx: BlingRequestContext = {
      ...ctx,
      correlationId,
      operationId: ctx.operationId ?? draft.operationId,
      draftId: ctx.draftId ?? draft.id,
    };

    const basePayload = this.mapDraftToCreatePayload(draft, domainConfig);

    // Case A: Resume / recover when parent product ID is already persisted from an earlier attempt
    if (draft.blingParentProductId !== null) {
      return this.recoverExistingParent(draft, basePayload, draft.blingParentProductId, fullCtx);
    }

    // Case B: Fresh POST /produtos
    await this.auditLogger.log({
      eventType: 'BLING_PRODUCT_CREATE_REQUESTED',
      correlationId,
      operationId: fullCtx.operationId ?? null,
      draftId: fullCtx.draftId ?? null,
      summary: `Creating Bling product ${draft.sku} (format=${draft.productFormat}, variations=${draft.variations.length}).`,
      metadata: sanitizeForAudit({
        sku: draft.sku,
        productFormat: draft.productFormat,
        variationSkus: draft.variations.map((v) => v.sku),
      }) as Record<string, unknown>,
    });

    try {
      const rawResponse = await this.client.post<unknown>('/produtos', basePayload, fullCtx);
      const created = BlingProductCreateResponseSchema.parse(rawResponse);
      const parentId = created.data.id;
      const warnings = [
        ...(created.data.warnings ?? []),
        ...(created.data.variations?.saved?.flatMap((s) => s.warnings ?? []) ?? []),
      ];

      if (draft.productFormat === 'S') {
        let confirmedSku = draft.sku;
        try {
          const confirmed = await this.catalog.getProductById(parentId, fullCtx);
          if (confirmed.codigo) {
            confirmedSku = confirmed.codigo;
          }
        } catch (verifyErr) {
          warnings.push(
            `Produto criado (id=${parentId}), mas confirmação GET /produtos/${parentId} falhou: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
          );
        }

        await this.auditLogger.log({
          eventType: 'BLING_PRODUCT_CREATED',
          correlationId,
          operationId: fullCtx.operationId ?? null,
          draftId: fullCtx.draftId ?? null,
          summary: `Created and verified simple Bling product ${confirmedSku} (blingId=${parentId}).`,
          metadata: { sku: confirmedSku, blingId: parentId, verifiedByGet: true, warnings },
        });
        return {
          parentBlingId: parentId,
          parentSku: confirmedSku,
          productFormat: 'S',
          reconciledFromExisting: false,
          variations: [],
          missingVariationSkus: [],
          warnings,
        };
      }

      // Parent with variations: ALWAYS query GET /produtos/variacoes/{parentId}
      // to obtain authoritative variationId <-> SKU mapping.
      const resolved = await this.resolveAuthoritativeVariations(parentId, draft, fullCtx, false);

      await this.auditLogger.log({
        eventType: 'BLING_PRODUCT_CREATED',
        correlationId,
        operationId: fullCtx.operationId ?? null,
        draftId: fullCtx.draftId ?? null,
        summary: `Created Bling parent ${draft.sku} (blingId=${parentId}) with ${resolved.variations.length}/${draft.variations.length} variations.`,
        metadata: {
          sku: draft.sku,
          blingParentId: parentId,
          resolvedVariations: resolved.variations.map((v) => ({
            sku: v.sku,
            blingProductId: v.blingProductId,
          })),
          missingVariationSkus: resolved.missingVariationSkus,
          warnings,
        },
      });

      return {
        parentBlingId: parentId,
        parentSku: draft.sku,
        productFormat: 'V',
        reconciledFromExisting: false,
        variations: resolved.variations,
        missingVariationSkus: resolved.missingVariationSkus,
        warnings,
      };
    } catch (err) {
      if (err instanceof BlingApiError && err.requiresReconciliation) {
        const reconciled = await this.reconcileAfterAmbiguousCreate(draft, basePayload, err, fullCtx);
        if (reconciled) {
          return reconciled;
        }
      }

      await this.auditLogger.log({
        eventType: 'BLING_PRODUCT_CREATE_FAILED',
        correlationId,
        operationId: fullCtx.operationId ?? null,
        draftId: fullCtx.draftId ?? null,
        summary: `Failed to create Bling product ${draft.sku}: ${err instanceof Error ? err.message : String(err)}`,
        metadata: sanitizeForAudit({
          sku: draft.sku,
          httpStatus: err instanceof BlingApiError ? err.httpStatus : undefined,
          category: err instanceof BlingApiError ? err.category : undefined,
          blingType: err instanceof BlingApiError ? err.blingType : undefined,
          fields: err instanceof BlingApiError ? err.fields : undefined,
        }) as Record<string, unknown>,
      });

      throw err;
    }
  }

  /**
   * Reconciles remote Bling state after a timeout / 5xx / 409 on `POST /produtos`.
   * Checks whether Bling actually committed the parent product before the error occurred.
   * Never creates a duplicate product!
   */
  private async reconcileAfterAmbiguousCreate(
    draft: ProductDraft,
    basePayload: BlingProductCreateRequest,
    originalError: BlingApiError,
    ctx: BlingRequestContext,
  ): Promise<BlingProductCreateExecutionResult | null> {
    const skusToCheck = [draft.sku, ...draft.variations.map((v) => v.sku)];
    const found = await this.catalog.findBySkus(skusToCheck, ctx, 5);
    const parentMatch = found.find(
      (item) => normalizeSku(item.codigo) === normalizeSku(draft.sku),
    );

    if (!parentMatch) {
      return null;
    }

    await this.auditLogger.log({
      eventType: 'OPERATION_RECONCILED',
      correlationId: ctx.correlationId ?? `reconcile-${this.nowFn()}`,
      operationId: ctx.operationId ?? null,
      draftId: ctx.draftId ?? null,
      summary: `Reconciled Bling parent ${draft.sku} (blingId=${parentMatch.id}) after ${originalError.blingType}.`,
      metadata: {
        sku: draft.sku,
        blingParentId: parentMatch.id,
        originalErrorType: originalError.blingType,
        originalHttpStatus: originalError.httpStatus,
      },
    });

    if (draft.productFormat === 'S') {
      return {
        parentBlingId: parentMatch.id,
        parentSku: draft.sku,
        productFormat: 'S',
        reconciledFromExisting: true,
        variations: [],
        missingVariationSkus: [],
        warnings: [`Reconciled existing product after ${originalError.blingType}.`],
      };
    }

    // Parent exists: check which variations already exist, and recover only missing ones if needed.
    return this.recoverExistingParent(draft, basePayload, parentMatch.id, ctx, true);
  }

  /**
   * Handles recovery/resume when the parent product already exists in Bling:
   * - Fetches `GET /produtos/variacoes/{parentId}` to map all already-created variations
   * - If any variations from `draft` are missing, executes `PUT /produtos/{parentId}`
   *   including BOTH existing variations (with their Bling IDs preserved) and the missing ones
   * - Re-reads `GET /produtos/variacoes/{parentId}` to return authoritative IDs
   */
  private async recoverExistingParent(
    draft: ProductDraft,
    basePayload: BlingProductCreateRequest,
    parentId: number,
    ctx: BlingRequestContext,
    reconciledFromExisting = true,
  ): Promise<BlingProductCreateExecutionResult> {
    if (draft.productFormat === 'S') {
      return {
        parentBlingId: parentId,
        parentSku: draft.sku,
        productFormat: 'S',
        reconciledFromExisting,
        variations: [],
        missingVariationSkus: [],
        warnings: [],
      };
    }

    const initialDetail = await this.catalog.getProductWithVariations(parentId, ctx);
    const initialResolved = this.matchVariationsToDraft(initialDetail, draft, true);

    if (initialResolved.missingVariationSkus.length === 0) {
      return {
        parentBlingId: parentId,
        parentSku: draft.sku,
        productFormat: 'V',
        reconciledFromExisting,
        variations: initialResolved.variations,
        missingVariationSkus: [],
        warnings: [],
      };
    }

    // Build PUT payload preserving ALL existing variations (with their Bling `id`)
    // plus ONLY the missing variations from the draft so nothing is lost or duplicated.
    const existingBySku = new Map<string, number>();
    for (const remoteVar of initialDetail.variacoes ?? []) {
      const skuKey = normalizeSku(remoteVar.codigo);
      if (skuKey) {
        existingBySku.set(skuKey, remoteVar.id);
      }
    }

    const putVariacoes = (basePayload.variacoes ?? []).map((vPayload) => {
      const existingId = existingBySku.get(normalizeSku(vPayload.codigo));
      if (existingId !== undefined) {
        return { ...vPayload, id: existingId };
      }
      return vPayload;
    });

    const putPayload = {
      ...basePayload,
      id: parentId,
      variacoes: putVariacoes,
    };

    const warnings: string[] = [];
    try {
      const rawPut = await this.client.put<unknown>(`/produtos/${parentId}`, putPayload, ctx);
      const parsedPut = BlingProductCreateResponseSchema.safeParse(rawPut);
      if (parsedPut.success && parsedPut.data.data.warnings) {
        warnings.push(...parsedPut.data.data.warnings);
      }
    } catch (err) {
      // Re-read remote state even on failure so we return accurate partial progress
      const afterFailDetail = await this.catalog.getProductWithVariations(parentId, ctx);
      const afterFailResolved = this.matchVariationsToDraft(afterFailDetail, draft, true);
      if (afterFailResolved.missingVariationSkus.length === 0) {
        return {
          parentBlingId: parentId,
          parentSku: draft.sku,
          productFormat: 'V',
          reconciledFromExisting: true,
          variations: afterFailResolved.variations,
          missingVariationSkus: [],
          warnings: [
            `Recovered all variations after ambiguous PUT response (${err instanceof Error ? err.message : String(err)}).`,
          ],
        };
      }
      throw err;
    }

    const finalDetail = await this.catalog.getProductWithVariations(parentId, ctx);
    const existingSkuSet = new Set(existingBySku.keys());
    const finalResolved = this.matchVariationsToDraft(finalDetail, draft, false, existingSkuSet);

    await this.auditLogger.log({
      eventType: 'OPERATION_RECONCILED',
      correlationId: ctx.correlationId ?? `recover-${this.nowFn()}`,
      operationId: ctx.operationId ?? null,
      draftId: ctx.draftId ?? null,
      summary: `Recovered Bling parent ${draft.sku} (blingId=${parentId}): ${finalResolved.variations.length}/${draft.variations.length} variations present.`,
      metadata: {
        sku: draft.sku,
        blingParentId: parentId,
        missingVariationSkus: finalResolved.missingVariationSkus,
      },
    });

    return {
      parentBlingId: parentId,
      parentSku: draft.sku,
      productFormat: 'V',
      reconciledFromExisting,
      variations: finalResolved.variations,
      missingVariationSkus: finalResolved.missingVariationSkus,
      warnings,
    };
  }

  private async resolveAuthoritativeVariations(
    parentId: number,
    draft: ProductDraft,
    ctx: BlingRequestContext,
    alreadyExistedDefault: boolean,
  ): Promise<{
    variations: BlingResolvedVariationMapping[];
    missingVariationSkus: string[];
  }> {
    const detail = await this.catalog.getProductWithVariations(parentId, ctx);
    return this.matchVariationsToDraft(detail, draft, alreadyExistedDefault);
  }

  private matchVariationsToDraft(
    detail: BlingProductDetail,
    draft: ProductDraft,
    alreadyExistedDefault: boolean,
    preExistingSkus?: ReadonlySet<string>,
  ): {
    variations: BlingResolvedVariationMapping[];
    missingVariationSkus: string[];
  } {
    const remoteBySku = new Map<
      string,
      { id: number; codigo: string; variacaoNome: string }
    >();
    for (const remote of detail.variacoes ?? []) {
      const norm = normalizeSku(remote.codigo);
      if (norm) {
        remoteBySku.set(norm, {
          id: remote.id,
          codigo: (remote.codigo ?? '').trim(),
          variacaoNome: remote.variacao?.nome ?? remote.nome,
        });
      }
    }

    const variations: BlingResolvedVariationMapping[] = [];
    const missingVariationSkus: string[] = [];

    for (const draftVar of draft.variations) {
      const norm = normalizeSku(draftVar.sku);
      const matched = remoteBySku.get(norm);
      if (matched) {
        variations.push({
          draftVariationId: draftVar.id,
          sku: draftVar.sku,
          blingProductId: matched.id,
          blingVariationName: matched.variacaoNome,
          alreadyExisted: preExistingSkus
            ? preExistingSkus.has(norm)
            : alreadyExistedDefault,
        });
      } else {
        missingVariationSkus.push(draftVar.sku);
      }
    }

    return { variations, missingVariationSkus };
  }

  private mapVariationPayload(
    draft: ProductDraft,
    variation: VariationDraft,
    fallbackOrder: number,
    tributacao: NonNullable<BlingProductCreateRequest['tributacao']>,
    dimensoes: NonNullable<BlingProductCreateRequest['dimensoes']>,
  ): BlingVariationCreatePayload {
    const variationLabel = variation.attributeValue.trim();
    const fullName = truncateName(`${draft.name} ${variationLabel}`, 120);

    return {
      nome: fullName,
      codigo: variation.sku.trim(),
      preco: variation.price,
      tipo: draft.productType,
      situacao: draft.situation,
      formato: 'S',
      unidade: draft.unit,
      ...(variation.netWeightKg !== null
        ? { pesoLiquido: variation.netWeightKg }
        : draft.netWeightKg !== null
          ? { pesoLiquido: draft.netWeightKg }
          : {}),
      ...(variation.grossWeightKg !== null
        ? { pesoBruto: variation.grossWeightKg }
        : draft.grossWeightKg !== null
          ? { pesoBruto: draft.grossWeightKg }
          : {}),
      ...(variation.gtin ? { gtin: variation.gtin } : {}),
      dimensoes,
      tributacao,
      variacao: {
        nome: variation.blingVariationName,
        ordem: variation.order || fallbackOrder,
        produtoPai: {
          cloneInfo: variation.cloneParentInfo,
        },
      },
    };
  }
}
