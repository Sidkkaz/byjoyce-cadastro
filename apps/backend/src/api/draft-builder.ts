import crypto from 'node:crypto';
import type {
  DomainConfig,
  PatchDraftRequest,
  ProductDraft,
  VariationDraft,
  WhatsAppIngestRequest,
} from '@byjoyce/shared';
import {
  applyDomainDefaultsAndInheritance,
  computeDraftHash,
  DomainConfigService,
  normalizeAsciiUpper,
  validateProductDraft,
} from '../config/index.js';
import type { ParsedProductResult } from '../parser/types.js';
import type { AllocatedDraftSkusResult } from '../sku/sku-sequence.js';
import type { DraftFieldChange } from '../storage/repositories.js';

export function buildBlingVariationName(
  attributes: Record<string, string>,
  fallbackName: string,
  fallbackValue: string,
): string {
  const entries = Object.entries(attributes).filter(([, v]) => v.trim().length > 0);
  if (entries.length === 0) {
    return `${fallbackName.trim()}:${fallbackValue.trim()}`;
  }
  return entries.map(([k, v]) => `${k.trim()}:${v.trim()}`).join(';');
}

export function buildDraftFromParsedMessage(params: {
  draftId: string;
  operationId: string;
  ingest: WhatsAppIngestRequest;
  parsed: ParsedProductResult;
  allocatedSkus: AllocatedDraftSkusResult;
  domainConfigService: DomainConfigService;
  defaultDepositId: number | null;
}): ProductDraft {
  const domainConfig = params.domainConfigService.getConfig();
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(
    now.getTime() + domainConfig.draftExpirationHours * 3600 * 1000,
  ).toISOString();

  const inheritance = applyDomainDefaultsAndInheritance(
    {
      name: params.parsed.name,
      sku: params.allocatedSkus.parentSku,
      productFormat: params.parsed.variations.length > 0 ? 'V' : 'S',
      price: params.parsed.price,
      costPrice: params.parsed.costPrice,
      quantity: params.parsed.quantity,
      netWeightKg: params.parsed.netWeightKg,
      grossWeightKg: params.parsed.grossWeightKg,
      ncm: params.parsed.ncm,
      cest: params.parsed.cest,
      origin: params.parsed.origin,
      shortDescription: params.parsed.shortDescription,
      variations: params.parsed.variations.map((v) => ({
        attributeName: v.attributeName,
        attributeValue: v.attributeValue,
        quantity: v.quantity,
        price: v.price,
        costPrice: v.costPrice,
      })),
    },
    domainConfig,
  );

  const hasVariations = params.parsed.variations.length > 0;
  const parentPrice = params.parsed.price ?? 0;
  const parentCost = params.parsed.costPrice ?? 0;

  const variations: VariationDraft[] = params.parsed.variations.map((v, idx) => {
    const skuEntry = params.allocatedSkus.variationSkus[idx] ?? {
      sku: `${params.allocatedSkus.parentSku}${domainConfig.skuSeparator}V${idx + 1}`,
      skuSuffix: `V${idx + 1}`,
    };

    const attributes =
      Object.keys(v.attributes).length > 0
        ? v.attributes
        : { [v.attributeName || domainConfig.defaultVariationAttribute]: v.attributeValue };

    const varInherited: string[] = [];
    const varOverridden: string[] = [];
    const varPending: string[] = [];

    const varPrice = v.price !== null && v.price !== undefined ? v.price : parentPrice;
    if (v.price !== null && v.price !== undefined) {
      varOverridden.push('price');
    } else {
      varInherited.push('price');
    }
    if (varPrice <= 0) varPending.push('price');

    const varCost = v.costPrice !== null && v.costPrice !== undefined ? v.costPrice : parentCost;
    if (v.costPrice !== null && v.costPrice !== undefined) {
      varOverridden.push('costPrice');
    } else {
      varInherited.push('costPrice');
    }

    varInherited.push('netWeightKg', 'grossWeightKg');

    return {
      id: crypto.randomUUID(),
      sku: skuEntry.sku,
      skuSuffix: skuEntry.skuSuffix,
      skuOrigin: 'BLING_AUTO_SEQUENCE',
      attributeName: v.attributeName || domainConfig.defaultVariationAttribute,
      attributeValue: v.attributeValue,
      attributes,
      blingVariationName: buildBlingVariationName(
        attributes,
        v.attributeName || domainConfig.defaultVariationAttribute,
        v.attributeValue,
      ),
      order: idx + 1,
      quantity: v.quantity ?? 0,
      price: varPrice,
      costPrice: varCost,
      netWeightKg: inheritance.resolved.netWeightKg,
      grossWeightKg: inheritance.resolved.grossWeightKg,
      gtin: null,
      cloneParentInfo: domainConfig.cloneParentDataOnVariations,
      inheritedFields: varInherited,
      overriddenFields: varOverridden,
      pendingFields: varPending,
      blingProductId: null,
      stockStatus: 'PENDING',
      stockMovementId: null,
      stockVerifiedQuantity: null,
      stockError: null,
    };
  });

  const baseDraft: ProductDraft = {
    id: params.draftId,
    operationId: params.operationId,
    version: 1,
    state: 'DRAFT_READY',
    name: params.parsed.name?.trim() || 'Produto sem nome (revisar)',
    sku: params.allocatedSkus.parentSku,
    skuPrefix: params.allocatedSkus.prefix,
    skuOrigin: params.parsed.skuExplicit ? 'MESSAGE_EXPLICIT' : 'BLING_AUTO_SEQUENCE',
    productFormat: hasVariations ? 'V' : 'S',
    productType: inheritance.resolved.productType,
    situation: inheritance.resolved.situation,
    unit: inheritance.resolved.unit,
    brand: inheritance.resolved.brand,
    price: parentPrice,
    costPrice: parentCost,
    quantity: hasVariations ? 0 : (params.parsed.quantity ?? 0),
    netWeightKg: inheritance.resolved.netWeightKg,
    grossWeightKg: inheritance.resolved.grossWeightKg,
    dimensionsCm: inheritance.resolved.dimensionsCm,
    ncm: inheritance.resolved.ncm,
    cest: inheritance.resolved.cest,
    origin: inheritance.resolved.origin,
    gtin: params.parsed.gtin,
    shortDescription: inheritance.resolved.shortDescription,
    complementaryDescription: params.parsed.complementaryDescription,
    observations: params.parsed.observations,
    categoryId: null,
    depositId: params.defaultDepositId,
    itemsPerBox: inheritance.resolved.itemsPerBox,
    volumes: inheritance.resolved.volumes,
    crossDockingDays: inheritance.resolved.crossDockingDays,
    freeShipping: inheritance.resolved.freeShipping,
    condition: inheritance.resolved.condition,
    productionType: inheritance.resolved.productionType,
    spedItemType: inheritance.resolved.spedItemType,
    media: params.ingest.media ?? [],
    variations,
    confidence: params.parsed.confidence,
    parserEngine: params.parsed.parserEngine,
    inheritedFields: inheritance.inheritedFields,
    overriddenFields: inheritance.overriddenFields,
    pendingFields: inheritance.pendingFields,
    validationIssues: [],
    draftHash: null,
    rawMessageText: params.ingest.rawText,
    senderJid: params.ingest.remoteJid,
    senderName: params.ingest.senderName ?? null,
    whatsappMessageId: params.ingest.messageId,
    blingParentProductId: null,
    simpleStockStatus: 'PENDING',
    simpleStockMovementId: null,
    simpleStockVerifiedQuantity: null,
    simpleStockError: null,
    approvedBy: null,
    approvedAt: null,
    expiresAt,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const validation = validateProductDraft(baseDraft, domainConfig, {
    weightUsedDefault: inheritance.resolved.weightUsedDefault,
  });

  // Add parser-specific warnings (e.g., prompt-injection neutralized)
  const extraIssues = params.parsed.warnings.map((msg, idx) => ({
    code: params.parsed.injectionAttemptDetected && idx === 0 ? 'PROMPT_INJECTION_DETECTED' : 'PARSER_WARNING',
    field: 'rawMessageText',
    severity: 'WARNING' as const,
    message: msg,
    blocking: false,
  }));

  const allIssues = [...validation.issues, ...extraIssues];
  const needsReview =
    validation.hasBlockingIssues ||
    validation.hasWarnings ||
    extraIssues.length > 0 ||
    inheritance.pendingFields.length > 0 ||
    baseDraft.confidence !== 'HIGH';

  const finalDraft: ProductDraft = {
    ...baseDraft,
    state: needsReview ? 'NEEDS_REVIEW' : 'DRAFT_READY',
    validationIssues: allIssues,
  };

  finalDraft.draftHash = computeDraftHash(finalDraft);
  return finalDraft;
}

/**
 * Applies a manual operator PATCH to an editable draft, tracking every field diff,
 * handling `restoreInheritedFields`, preserving existing SKUs unless explicitly changed,
 * and re-running full validation.
 */
export function applyDraftPatch(params: {
  current: ProductDraft;
  patch: PatchDraftRequest;
  domainConfig: DomainConfig;
}): {
  nextDraft: ProductDraft;
  changes: DraftFieldChange[];
  skusChanged: boolean;
} {
  const { current, patch, domainConfig } = params;
  const changes: DraftFieldChange[] = [];
  const next: ProductDraft = {
    ...current,
    inheritedFields: [...current.inheritedFields],
    overriddenFields: [...current.overriddenFields],
    pendingFields: [...current.pendingFields],
    variations: current.variations.map((v) => ({
      ...v,
      attributes: { ...v.attributes },
      inheritedFields: [...v.inheritedFields],
      overriddenFields: [...v.overriddenFields],
      pendingFields: [...v.pendingFields],
    })),
  };

  const markOverridden = (field: string) => {
    next.inheritedFields = next.inheritedFields.filter((f) => f !== field);
    next.pendingFields = next.pendingFields.filter((f) => f !== field);
    if (!next.overriddenFields.includes(field)) {
      next.overriddenFields.push(field);
    }
  };

  const markInherited = (field: string) => {
    next.overriddenFields = next.overriddenFields.filter((f) => f !== field);
    next.pendingFields = next.pendingFields.filter((f) => f !== field);
    if (!next.inheritedFields.includes(field)) {
      next.inheritedFields.push(field);
    }
  };

  const setField = <K extends keyof ProductDraft>(field: K, newValue: ProductDraft[K]) => {
    const oldValue = current[field];
    if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) {
      changes.push({ field: String(field), oldValue, newValue });
      next[field] = newValue;
    }
  };

  let skusChanged = false;

  // Apply restoreInheritedFields first (so explicit patch fields still win if both sent)
  const restoreSet = new Set(patch.restoreInheritedFields ?? []);
  if (restoreSet.has('brand')) {
    setField('brand', domainConfig.brand);
    markInherited('brand');
  }
  if (restoreSet.has('unit')) {
    setField('unit', domainConfig.unit);
    markInherited('unit');
  }
  if (restoreSet.has('ncm')) {
    setField('ncm', domainConfig.ncm);
    markInherited('ncm');
  }
  if (restoreSet.has('cest')) {
    setField('cest', domainConfig.cest);
    markInherited('cest');
  }
  if (restoreSet.has('origin')) {
    setField('origin', domainConfig.origin);
    markInherited('origin');
  }
  if (restoreSet.has('dimensionsCm')) {
    setField('dimensionsCm', { ...domainConfig.dimensionsCm });
    markInherited('dimensionsCm');
  }
  if (restoreSet.has('netWeightKg')) {
    setField('netWeightKg', domainConfig.defaultWeightKg);
    markInherited('netWeightKg');
  }
  if (restoreSet.has('grossWeightKg')) {
    setField('grossWeightKg', domainConfig.defaultWeightKg);
    markInherited('grossWeightKg');
  }
  if (restoreSet.has('itemsPerBox')) {
    setField('itemsPerBox', domainConfig.itemsPerBox);
    markInherited('itemsPerBox');
  }
  if (restoreSet.has('volumes')) {
    setField('volumes', domainConfig.volumes);
    markInherited('volumes');
  }
  if (restoreSet.has('crossDockingDays')) {
    setField('crossDockingDays', domainConfig.crossDockingDays);
    markInherited('crossDockingDays');
  }
  if (restoreSet.has('freeShipping')) {
    setField('freeShipping', domainConfig.freeShipping);
    markInherited('freeShipping');
  }
  if (restoreSet.has('shortDescription')) {
    setField('shortDescription', domainConfig.shortDescription);
    markInherited('shortDescription');
  }

  // Apply explicit scalar patches
  if (patch.name !== undefined) {
    setField('name', patch.name.trim());
    markOverridden('name');
  }
  if (patch.sku !== undefined && patch.sku.trim() !== current.sku) {
    setField('sku', patch.sku.trim());
    setField('skuOrigin', patch.skuOrigin ?? 'OPERATOR_OVERRIDE');
    markOverridden('sku');
    skusChanged = true;
  }
  if (patch.skuPrefix !== undefined) {
    setField('skuPrefix', normalizeAsciiUpper(patch.skuPrefix));
  }
  if (patch.productFormat !== undefined) {
    setField('productFormat', patch.productFormat);
    if (patch.productFormat === 'V' && next.quantity > 0 && patch.quantity === undefined) {
      setField('quantity', 0);
    }
  }
  if (patch.unit !== undefined) {
    setField('unit', patch.unit.trim());
    markOverridden('unit');
  }
  if (patch.brand !== undefined) {
    setField('brand', patch.brand.trim());
    markOverridden('brand');
  }
  if (patch.price !== undefined) {
    setField('price', patch.price);
    markOverridden('price');
  }
  if (patch.costPrice !== undefined) {
    setField('costPrice', patch.costPrice);
    markOverridden('costPrice');
  }
  if (patch.quantity !== undefined) {
    setField('quantity', patch.quantity);
    markOverridden('quantity');
  }
  if (patch.netWeightKg !== undefined) {
    setField('netWeightKg', patch.netWeightKg);
    markOverridden('netWeightKg');
  }
  if (patch.grossWeightKg !== undefined) {
    setField('grossWeightKg', patch.grossWeightKg);
    markOverridden('grossWeightKg');
  }
  if (patch.dimensionsCm !== undefined) {
    setField('dimensionsCm', patch.dimensionsCm);
    markOverridden('dimensionsCm');
  }
  if (patch.ncm !== undefined) {
    setField('ncm', patch.ncm ? patch.ncm.trim() : null);
    if (patch.ncm) markOverridden('ncm');
  }
  if (patch.cest !== undefined) {
    setField('cest', patch.cest ? patch.cest.trim() : null);
    markOverridden('cest');
  }
  if (patch.origin !== undefined) {
    setField('origin', patch.origin);
    if (patch.origin !== null) markOverridden('origin');
  }
  if (patch.gtin !== undefined) setField('gtin', patch.gtin);
  if (patch.shortDescription !== undefined) {
    setField('shortDescription', patch.shortDescription);
    markOverridden('shortDescription');
  }
  if (patch.complementaryDescription !== undefined)
    setField('complementaryDescription', patch.complementaryDescription);
  if (patch.observations !== undefined) setField('observations', patch.observations);
  if (patch.categoryId !== undefined) setField('categoryId', patch.categoryId);
  if (patch.depositId !== undefined) setField('depositId', patch.depositId);
  if (patch.itemsPerBox !== undefined) {
    setField('itemsPerBox', patch.itemsPerBox);
    markOverridden('itemsPerBox');
  }
  if (patch.volumes !== undefined) {
    setField('volumes', patch.volumes);
    markOverridden('volumes');
  }
  if (patch.crossDockingDays !== undefined) {
    setField('crossDockingDays', patch.crossDockingDays);
    markOverridden('crossDockingDays');
  }
  if (patch.freeShipping !== undefined) {
    setField('freeShipping', patch.freeShipping);
    markOverridden('freeShipping');
  }

  // Apply variations patch
  if (patch.variations !== undefined) {
    const prevById = new Map(current.variations.map((v) => [v.id, v]));
    const nextVariations: VariationDraft[] = patch.variations.map((vIn, idx) => {
      const existing = vIn.id ? prevById.get(vIn.id) : undefined;
      const restoreVar = new Set(vIn.restoreInheritedFields ?? []);
      const vSku = vIn.sku.trim();
      if (!existing || existing.sku !== vSku) {
        skusChanged = true;
      }

      const attributes =
        vIn.attributes && Object.keys(vIn.attributes).length > 0
          ? vIn.attributes
          : { [vIn.attributeName || domainConfig.defaultVariationAttribute]: vIn.attributeValue };

      const resolvedPrice = restoreVar.has('price') ? next.price : vIn.price;
      const resolvedCost = restoreVar.has('costPrice') ? next.costPrice : vIn.costPrice;
      const resolvedNetW = restoreVar.has('netWeightKg')
        ? next.netWeightKg
        : vIn.netWeightKg !== undefined
          ? vIn.netWeightKg
          : existing?.netWeightKg ?? next.netWeightKg;
      const resolvedGrossW = restoreVar.has('grossWeightKg')
        ? next.grossWeightKg
        : vIn.grossWeightKg !== undefined
          ? vIn.grossWeightKg
          : existing?.grossWeightKg ?? next.grossWeightKg;

      const inheritedFields = new Set(existing?.inheritedFields ?? []);
      const overriddenFields = new Set(existing?.overriddenFields ?? []);

      if (restoreVar.has('price') || resolvedPrice === next.price) {
        inheritedFields.add('price');
        overriddenFields.delete('price');
      } else {
        overriddenFields.add('price');
        inheritedFields.delete('price');
      }
      if (restoreVar.has('costPrice') || resolvedCost === next.costPrice) {
        inheritedFields.add('costPrice');
        overriddenFields.delete('costPrice');
      } else {
        overriddenFields.add('costPrice');
        inheritedFields.delete('costPrice');
      }

      const skuSuffix =
        vIn.skuSuffix?.trim() ||
        existing?.skuSuffix ||
        vSku.replace(next.sku, '').trim() ||
        normalizeAsciiUpper(vIn.attributeValue);

      return {
        id: existing?.id ?? vIn.id ?? crypto.randomUUID(),
        sku: vSku,
        skuSuffix,
        skuOrigin:
          vIn.skuOrigin ??
          (existing && existing.sku === vSku ? existing.skuOrigin : 'OPERATOR_OVERRIDE'),
        attributeName: vIn.attributeName || domainConfig.defaultVariationAttribute,
        attributeValue: vIn.attributeValue.trim(),
        attributes,
        blingVariationName: buildBlingVariationName(
          attributes,
          vIn.attributeName || domainConfig.defaultVariationAttribute,
          vIn.attributeValue.trim(),
        ),
        order: vIn.order ?? idx + 1,
        quantity: vIn.quantity,
        price: resolvedPrice,
        costPrice: resolvedCost,
        netWeightKg: resolvedNetW,
        grossWeightKg: resolvedGrossW,
        gtin: vIn.gtin !== undefined ? vIn.gtin : existing?.gtin ?? null,
        cloneParentInfo: vIn.cloneParentInfo ?? existing?.cloneParentInfo ?? true,
        inheritedFields: Array.from(inheritedFields),
        overriddenFields: Array.from(overriddenFields),
        pendingFields: resolvedPrice <= 0 ? ['price'] : [],
        blingProductId: existing?.blingProductId ?? null,
        stockStatus: existing?.stockStatus ?? 'PENDING',
        stockMovementId: existing?.stockMovementId ?? null,
        stockVerifiedQuantity: existing?.stockVerifiedQuantity ?? null,
        stockError: existing?.stockError ?? null,
      };
    });

    if (JSON.stringify(current.variations) !== JSON.stringify(nextVariations)) {
      changes.push({
        field: 'variations',
        oldValue: current.variations.map((v) => ({
          sku: v.sku,
          attributeValue: v.attributeValue,
          price: v.price,
          quantity: v.quantity,
        })),
        newValue: nextVariations.map((v) => ({
          sku: v.sku,
          attributeValue: v.attributeValue,
          price: v.price,
          quantity: v.quantity,
        })),
      });
      next.variations = nextVariations;
    }
  } else if (patch.price !== undefined || patch.costPrice !== undefined) {
    // Propagate parent price/cost updates to variations that still inherit them!
    next.variations = next.variations.map((v) => {
      const updated = { ...v };
      if (patch.price !== undefined && v.inheritedFields.includes('price')) {
        updated.price = next.price;
      }
      if (patch.costPrice !== undefined && v.inheritedFields.includes('costPrice')) {
        updated.costPrice = next.costPrice;
      }
      return updated;
    });
  }

  // Recompute pendingFields + validation
  const pendingFields: string[] = [];
  if (!next.name.trim()) pendingFields.push('name');
  if (!next.sku.trim()) pendingFields.push('sku');
  if (next.price <= 0) pendingFields.push('price');
  if (!next.ncm || !next.ncm.trim()) pendingFields.push('ncm');
  if (next.origin === null || next.origin === undefined) pendingFields.push('origin');
  next.pendingFields = pendingFields;

  const validation = validateProductDraft(next, domainConfig);
  next.validationIssues = validation.issues;
  next.state = validation.hasBlockingIssues ? 'NEEDS_REVIEW' : 'DRAFT_READY';
  next.draftHash = computeDraftHash(next);

  return { nextDraft: next, changes, skusChanged };
}
