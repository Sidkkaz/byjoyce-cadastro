import {
  DEFAULT_BYJOYCE_DOMAIN_CONFIG,
  type PatchDraftRequest,
  type PatchVariationInput,
  type ProductDraft,
  type ProductFormat,
  type SkuOrigin,
  type ValidationIssue,
  type VariationDraft,
} from '@byjoyce/shared';

export type FieldOriginState = 'inherited' | 'overridden' | 'pending' | 'none';

export interface EditableVariation {
  id?: string;
  localKey: string;
  sku: string;
  skuSuffix: string;
  skuOrigin: SkuOrigin;
  attributeName: string;
  attributeValue: string;
  attributes: Record<string, string>;
  order: number;
  quantity: string;
  price: string;
  costPrice: string;
  netWeightKg: string;
  grossWeightKg: string;
  gtin: string;
  cloneParentInfo: boolean;
  inheritedFields: string[];
  overriddenFields: string[];
  pendingFields: string[];
  restoreInheritedFields: string[];
}

export interface EditableDraftForm {
  name: string;
  sku: string;
  skuPrefix: string;
  skuOrigin: SkuOrigin;
  productFormat: ProductFormat;
  unit: string;
  brand: string;
  price: string;
  costPrice: string;
  quantity: string;
  netWeightKg: string;
  grossWeightKg: string;
  widthCm: string;
  heightCm: string;
  depthCm: string;
  ncm: string;
  cest: string;
  origin: string;
  gtin: string;
  shortDescription: string;
  complementaryDescription: string;
  observations: string;
  depositId: string;
  itemsPerBox: string;
  volumes: string;
  crossDockingDays: string;
  freeShipping: boolean;
  restoreInheritedFields: string[];
  variations: EditableVariation[];
}

export function parseDecimalInput(raw: string): number {
  const normalized = raw.trim().replace(',', '.');
  if (!normalized) return Number.NaN;
  return Number(normalized);
}

export function parseOptionalDecimalInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed.replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function parseIntegerInput(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return Number.NaN;
  return Number.parseInt(trimmed, 10);
}

function numToString(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '';
  return String(val);
}

export function normalizeAttributesMap(v: VariationDraft): Record<string, string> {
  if (v.attributes && Object.keys(v.attributes).length > 0) {
    return { ...v.attributes };
  }
  return { [v.attributeName || 'COR']: v.attributeValue || '' };
}

export function formatBlingVariationPreview(
  attributeName: string,
  attributeValue: string,
  attributes: Record<string, string>,
): string {
  const entries = Object.entries(attributes).filter(
    ([k, val]) => k.trim().length > 0 && val.trim().length > 0,
  );
  if (entries.length > 1) {
    return entries.map(([k, val]) => `${k.trim()}:${val.trim()}`).join(';');
  }
  const name = (entries[0]?.[0] ?? attributeName ?? 'COR').trim().toUpperCase();
  const value = (entries[0]?.[1] ?? attributeValue ?? '').trim().toUpperCase();
  return value ? `${name}:${value}` : `${name}:—`;
}

export function draftToEditableForm(draft: ProductDraft): EditableDraftForm {
  return {
    name: draft.name,
    sku: draft.sku,
    skuPrefix: draft.skuPrefix,
    skuOrigin: draft.skuOrigin,
    productFormat: draft.productFormat,
    unit: draft.unit,
    brand: draft.brand,
    price: numToString(draft.price),
    costPrice: numToString(draft.costPrice),
    quantity: numToString(draft.quantity),
    netWeightKg: numToString(draft.netWeightKg),
    grossWeightKg: numToString(draft.grossWeightKg),
    widthCm: numToString(draft.dimensionsCm.width),
    heightCm: numToString(draft.dimensionsCm.height),
    depthCm: numToString(draft.dimensionsCm.depth),
    ncm: draft.ncm ?? '',
    cest: draft.cest ?? '',
    origin: draft.origin === null || draft.origin === undefined ? '' : String(draft.origin),
    gtin: draft.gtin ?? '',
    shortDescription: draft.shortDescription ?? '',
    complementaryDescription: draft.complementaryDescription ?? '',
    observations: draft.observations ?? '',
    depositId: draft.depositId ? String(draft.depositId) : '',
    itemsPerBox: numToString(draft.itemsPerBox),
    volumes: numToString(draft.volumes),
    crossDockingDays: numToString(draft.crossDockingDays),
    freeShipping: draft.freeShipping,
    restoreInheritedFields: [],
    variations: draft.variations.map((v, idx) => ({
      id: v.id,
      localKey: v.id || `var-${idx}`,
      sku: v.sku,
      skuSuffix: v.skuSuffix,
      skuOrigin: v.skuOrigin,
      attributeName: v.attributeName,
      attributeValue: v.attributeValue,
      attributes: normalizeAttributesMap(v),
      order: v.order,
      quantity: numToString(v.quantity),
      price: numToString(v.price),
      costPrice: numToString(v.costPrice),
      netWeightKg: numToString(v.netWeightKg),
      grossWeightKg: numToString(v.grossWeightKg),
      gtin: v.gtin ?? '',
      cloneParentInfo: v.cloneParentInfo,
      inheritedFields: [...(v.inheritedFields ?? [])],
      overriddenFields: [...(v.overriddenFields ?? [])],
      pendingFields: [...(v.pendingFields ?? [])],
      restoreInheritedFields: [],
    })),
  };
}

export function getParentFieldOrigin(
  field: string,
  form: EditableDraftForm,
  draft: ProductDraft,
): FieldOriginState {
  if (draft.pendingFields.includes(field)) {
    if (field === 'ncm' && !form.ncm.trim()) return 'pending';
    if (field === 'origin' && form.origin.trim() === '') return 'pending';
  }
  if (field === 'ncm' && !form.ncm.trim()) return 'pending';
  if (field === 'origin' && form.origin.trim() === '') return 'pending';

  const cfg = DEFAULT_BYJOYCE_DOMAIN_CONFIG;
  const matchesDefault = (): boolean | null => {
    switch (field) {
      case 'brand':
        return form.brand.trim() === cfg.brand;
      case 'unit':
        return form.unit.trim().toUpperCase() === cfg.unit;
      case 'ncm':
        return form.ncm.trim() === cfg.ncm;
      case 'cest':
        return form.cest.trim() === cfg.cest;
      case 'origin':
        return form.origin.trim() === String(cfg.origin);
      case 'netWeightKg':
        return parseOptionalDecimalInput(form.netWeightKg) === cfg.defaultWeightKg;
      case 'grossWeightKg':
        return parseOptionalDecimalInput(form.grossWeightKg) === cfg.defaultWeightKg;
      case 'dimensionsCm':
        return (
          parseDecimalInput(form.widthCm) === cfg.dimensionsCm.width &&
          parseDecimalInput(form.heightCm) === cfg.dimensionsCm.height &&
          parseDecimalInput(form.depthCm) === cfg.dimensionsCm.depth
        );
      case 'itemsPerBox':
        return parseIntegerInput(form.itemsPerBox) === cfg.itemsPerBox;
      case 'volumes':
        return parseIntegerInput(form.volumes) === cfg.volumes;
      case 'crossDockingDays':
        return parseIntegerInput(form.crossDockingDays) === cfg.crossDockingDays;
      case 'freeShipping':
        return form.freeShipping === cfg.freeShipping;
      case 'shortDescription':
        return form.shortDescription === cfg.shortDescription;
      default:
        return null;
    }
  };

  if (form.restoreInheritedFields.includes(field)) {
    return 'inherited';
  }

  const isDefault = matchesDefault();
  if (isDefault === true) {
    return 'inherited';
  }
  if (isDefault === false) {
    return 'overridden';
  }

  if (draft.overriddenFields.includes(field)) return 'overridden';
  if (draft.inheritedFields.includes(field)) return 'inherited';
  return 'none';
}

export function getVariationFieldOrigin(
  field: 'price' | 'costPrice' | 'cloneParentInfo',
  variation: EditableVariation,
  form: EditableDraftForm,
): FieldOriginState {
  if (variation.restoreInheritedFields.includes(field)) {
    return 'inherited';
  }
  if (field === 'price') {
    const vPrice = parseDecimalInput(variation.price);
    const pPrice = parseDecimalInput(form.price);
    if (!Number.isFinite(vPrice) || vPrice <= 0) return 'pending';
    if (Number.isFinite(pPrice) && Math.abs(vPrice - pPrice) < 0.0001) return 'inherited';
    return 'overridden';
  }
  if (field === 'costPrice') {
    const vCost = parseDecimalInput(variation.costPrice);
    const pCost = parseDecimalInput(form.costPrice);
    if (!Number.isFinite(vCost) || vCost < 0) return 'pending';
    if (Number.isFinite(pCost) && Math.abs(vCost - pCost) < 0.0001) return 'inherited';
    return 'overridden';
  }
  if (field === 'cloneParentInfo') {
    return variation.cloneParentInfo === DEFAULT_BYJOYCE_DOMAIN_CONFIG.cloneParentDataOnVariations
      ? 'inherited'
      : 'overridden';
  }
  return 'none';
}

export interface ClientValidationSummary {
  issues: ValidationIssue[];
  blockingIssues: ValidationIssue[];
  warnings: ValidationIssue[];
  duplicateSkus: Set<string>;
  fieldErrors: Map<string, string>;
}

export function validateEditableDraft(
  form: EditableDraftForm,
  serverIssues: ValidationIssue[] = [],
  isDirty = false,
): ClientValidationSummary {
  const issues: ValidationIssue[] = [];
  const fieldErrors = new Map<string, string>();
  const duplicateSkus = new Set<string>();

  const push = (issue: ValidationIssue) => {
    issues.push(issue);
    if (issue.blocking && !fieldErrors.has(issue.field)) {
      fieldErrors.set(issue.field, issue.message);
    }
  };

  if (!form.name.trim()) {
    push({
      code: 'NAME_REQUIRED',
      field: 'name',
      severity: 'ERROR',
      message: 'Nome do produto é obrigatório.',
      blocking: true,
    });
  } else if (form.name.trim().length > 120) {
    push({
      code: 'NAME_TOO_LONG',
      field: 'name',
      severity: 'ERROR',
      message: 'Nome do produto deve ter no máximo 120 caracteres (limite do Bling).',
      blocking: true,
    });
  }

  const parentSku = form.sku.trim();
  if (!parentSku) {
    push({
      code: 'SKU_REQUIRED',
      field: 'sku',
      severity: 'ERROR',
      message: 'SKU do produto-pai é obrigatório.',
      blocking: true,
    });
  }

  if (!form.unit.trim()) {
    push({
      code: 'UNIT_REQUIRED',
      field: 'unit',
      severity: 'ERROR',
      message: 'Unidade é obrigatória.',
      blocking: true,
    });
  }

  if (!form.brand.trim()) {
    push({
      code: 'BRAND_REQUIRED',
      field: 'brand',
      severity: 'ERROR',
      message: 'Marca é obrigatória.',
      blocking: true,
    });
  }

  const price = parseDecimalInput(form.price);
  if (!Number.isFinite(price) || price <= 0) {
    push({
      code: 'INVALID_PRICE',
      field: 'price',
      severity: 'ERROR',
      message: 'Preço de venda deve ser maior que zero.',
      blocking: true,
    });
  }

  const costPrice = parseDecimalInput(form.costPrice);
  if (!Number.isFinite(costPrice) || costPrice < 0) {
    push({
      code: 'INVALID_COST_PRICE',
      field: 'costPrice',
      severity: 'ERROR',
      message: 'Preço de custo inválido (não pode ser negativo).',
      blocking: true,
    });
  } else if (costPrice === 0) {
    push({
      code: 'ZERO_COST_PRICE',
      field: 'costPrice',
      severity: 'WARNING',
      message: 'Preço de custo está zerado (R$ 0,00). Confirme se está correto.',
      blocking: false,
    });
  } else if (Number.isFinite(price) && price > 0 && price <= costPrice) {
    push({
      code: 'PRICE_BELOW_OR_EQUAL_COST',
      field: 'price',
      severity: 'WARNING',
      message: 'Preço de venda é menor ou igual ao preço de custo.',
      blocking: false,
    });
  }

  if (!form.ncm.trim()) {
    push({
      code: 'NCM_REQUIRED',
      field: 'ncm',
      severity: 'ERROR',
      message: 'NCM fiscal é obrigatório antes do envio ao Bling.',
      blocking: true,
    });
  }

  const originVal = form.origin.trim() === '' ? null : parseIntegerInput(form.origin);
  if (originVal === null || !Number.isFinite(originVal) || originVal < 0 || originVal > 8) {
    push({
      code: 'ORIGIN_REQUIRED',
      field: 'origin',
      severity: 'ERROR',
      message: 'Origem fiscal (0 a 8) é obrigatória.',
      blocking: true,
    });
  }

  const netW = parseOptionalDecimalInput(form.netWeightKg);
  const grossW = parseOptionalDecimalInput(form.grossWeightKg);
  if (netW !== null && (!Number.isFinite(netW) || netW < 0)) {
    push({
      code: 'INVALID_NET_WEIGHT',
      field: 'netWeightKg',
      severity: 'ERROR',
      message: 'Peso líquido inválido.',
      blocking: true,
    });
  }
  if (grossW !== null && (!Number.isFinite(grossW) || grossW < 0)) {
    push({
      code: 'INVALID_GROSS_WEIGHT',
      field: 'grossWeightKg',
      severity: 'ERROR',
      message: 'Peso bruto inválido.',
      blocking: true,
    });
  }
  if (netW !== null && grossW !== null && Number.isFinite(netW) && Number.isFinite(grossW)) {
    if (grossW < netW) {
      push({
        code: 'GROSS_WEIGHT_LESS_THAN_NET',
        field: 'grossWeightKg',
        severity: 'WARNING',
        message: 'Peso bruto menor que o peso líquido.',
        blocking: false,
      });
    } else if (netW > 0 && grossW > netW * 3) {
      push({
        code: 'WEIGHT_RATIO_ANOMALY',
        field: 'grossWeightKg',
        severity: 'WARNING',
        message: 'Peso bruto está mais de 3x acima do peso líquido. Verifique digitação.',
        blocking: false,
      });
    }
  }

  const width = parseDecimalInput(form.widthCm);
  const height = parseDecimalInput(form.heightCm);
  const depth = parseDecimalInput(form.depthCm);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0 || !Number.isFinite(depth) || depth <= 0) {
    push({
      code: 'INVALID_DIMENSIONS',
      field: 'dimensionsCm',
      severity: 'ERROR',
      message: 'Dimensões (largura, altura, profundidade) devem ser maiores que zero.',
      blocking: true,
    });
  }

  const parentQty = parseIntegerInput(form.quantity);
  if (form.productFormat === 'S') {
    if (!Number.isFinite(parentQty) || parentQty < 0) {
      push({
        code: 'INVALID_QUANTITY',
        field: 'quantity',
        severity: 'ERROR',
        message: 'Estoque não pode ser negativo.',
        blocking: true,
      });
    }
  } else {
    if (form.variations.length === 0) {
      push({
        code: 'VARIATIONS_REQUIRED',
        field: 'variations',
        severity: 'ERROR',
        message: 'Produto com variações (formato V) exige ao menos 1 variação.',
        blocking: true,
      });
    }
    if (Number.isFinite(parentQty) && parentQty > 0) {
      push({
        code: 'PARENT_STOCK_FORBIDDEN_FOR_VARIATIONS',
        field: 'quantity',
        severity: 'ERROR',
        message: 'No formato com variações, o estoque do produto-pai deve permanecer 0.',
        blocking: true,
      });
    }
  }

  // SKU duplicate detection across parent + all variations
  const skuCounts = new Map<string, number>();
  if (parentSku) {
    const key = parentSku.toUpperCase();
    skuCounts.set(key, (skuCounts.get(key) ?? 0) + 1);
  }
  for (const v of form.variations) {
    const vSku = v.sku.trim().toUpperCase();
    if (vSku) {
      skuCounts.set(vSku, (skuCounts.get(vSku) ?? 0) + 1);
    }
  }
  for (const [skuKey, count] of skuCounts.entries()) {
    if (count > 1) {
      duplicateSkus.add(skuKey);
    }
  }

  if (parentSku && duplicateSkus.has(parentSku.toUpperCase())) {
    push({
      code: 'DUPLICATE_SKU',
      field: 'sku',
      severity: 'ERROR',
      message: `SKU "${parentSku}" está duplicado dentro deste rascunho.`,
      blocking: true,
    });
  }

  form.variations.forEach((v, idx) => {
    const prefix = `variations[${idx}]`;
    const vSku = v.sku.trim();
    if (!vSku) {
      push({
        code: 'VARIATION_SKU_REQUIRED',
        field: `${prefix}.sku`,
        severity: 'ERROR',
        message: `Variação #${idx + 1}: SKU é obrigatório.`,
        blocking: true,
      });
    } else if (duplicateSkus.has(vSku.toUpperCase())) {
      push({
        code: 'DUPLICATE_SKU',
        field: `${prefix}.sku`,
        severity: 'ERROR',
        message: `Variação #${idx + 1}: SKU "${vSku}" está duplicado.`,
        blocking: true,
      });
    }

    const attrEntries = Object.entries(v.attributes).filter(
      ([k, val]) => k.trim().length > 0 && val.trim().length > 0,
    );
    if (attrEntries.length === 0 && !v.attributeValue.trim()) {
      push({
        code: 'VARIATION_ATTR_REQUIRED',
        field: `${prefix}.attributeValue`,
        severity: 'ERROR',
        message: `Variação #${idx + 1}: informe ao menos um atributo (ex.: Cor ou Tamanho).`,
        blocking: true,
      });
    }

    const vPrice = parseDecimalInput(v.price);
    if (!Number.isFinite(vPrice) || vPrice <= 0) {
      push({
        code: 'INVALID_VARIATION_PRICE',
        field: `${prefix}.price`,
        severity: 'ERROR',
        message: `Variação #${idx + 1}: preço de venda deve ser maior que zero.`,
        blocking: true,
      });
    }

    const vCost = parseDecimalInput(v.costPrice);
    if (!Number.isFinite(vCost) || vCost < 0) {
      push({
        code: 'INVALID_VARIATION_COST',
        field: `${prefix}.costPrice`,
        severity: 'ERROR',
        message: `Variação #${idx + 1}: preço de custo inválido.`,
        blocking: true,
      });
    }

    const vQty = parseIntegerInput(v.quantity);
    if (!Number.isFinite(vQty) || vQty < 0) {
      push({
        code: 'INVALID_VARIATION_STOCK',
        field: `${prefix}.quantity`,
        severity: 'ERROR',
        message: `Variação #${idx + 1}: estoque não pode ser negativo.`,
        blocking: true,
      });
    }
  });

  // Merge non-duplicate server issues (e.g. Bling catalog SKU collision, low confidence warnings)
  const localKeys = new Set(issues.map((i) => `${i.code}:${i.field}`));
  for (const sIssue of serverIssues) {
    const key = `${sIssue.code}:${sIssue.field}`;
    if (localKeys.has(key)) continue;
    // If the user has not yet saved, still show non-field-covered server warnings & Bling collision errors
    if (!isDirty || sIssue.code.includes('BLING') || sIssue.code.includes('COLLISION') || !sIssue.blocking) {
      push(sIssue);
    }
  }

  return {
    issues,
    blockingIssues: issues.filter((i) => i.blocking),
    warnings: issues.filter((i) => !i.blocking),
    duplicateSkus,
    fieldErrors,
  };
}

export function buildPatchDraftPayload(
  draft: ProductDraft,
  form: EditableDraftForm,
): PatchDraftRequest {
  const price = parseDecimalInput(form.price);
  const costPrice = parseDecimalInput(form.costPrice);
  const quantity = form.productFormat === 'V' ? 0 : Math.max(0, parseIntegerInput(form.quantity) || 0);
  const netWeightKg = parseOptionalDecimalInput(form.netWeightKg);
  const grossWeightKg = parseOptionalDecimalInput(form.grossWeightKg);
  const origin = form.origin.trim() === '' ? null : parseIntegerInput(form.origin);
  const depositId = form.depositId.trim() === '' ? null : parseIntegerInput(form.depositId);

  const variations: PatchVariationInput[] =
    form.productFormat === 'V'
      ? form.variations.map((v, idx) => {
          const cleanAttrs: Record<string, string> = {};
          for (const [k, val] of Object.entries(v.attributes)) {
            if (k.trim() && val.trim()) {
              cleanAttrs[k.trim()] = val.trim();
            }
          }
          const firstEntry = Object.entries(cleanAttrs)[0];
          const attributeName = firstEntry?.[0] ?? (v.attributeName.trim() || 'COR');
          const attributeValue = firstEntry?.[1] ?? v.attributeValue.trim();

          return {
            id: v.id,
            sku: v.sku.trim(),
            skuSuffix: v.skuSuffix.trim() || undefined,
            skuOrigin: v.skuOrigin,
            attributeName,
            attributeValue,
            attributes: Object.keys(cleanAttrs).length > 0 ? cleanAttrs : { [attributeName]: attributeValue },
            order: idx + 1,
            quantity: Math.max(0, parseIntegerInput(v.quantity) || 0),
            price: Number.isFinite(parseDecimalInput(v.price)) ? parseDecimalInput(v.price) : 0,
            costPrice: Number.isFinite(parseDecimalInput(v.costPrice)) ? parseDecimalInput(v.costPrice) : 0,
            netWeightKg: parseOptionalDecimalInput(v.netWeightKg),
            grossWeightKg: parseOptionalDecimalInput(v.grossWeightKg),
            gtin: v.gtin.trim() || null,
            cloneParentInfo: v.cloneParentInfo,
            restoreInheritedFields:
              v.restoreInheritedFields.length > 0 ? v.restoreInheritedFields : undefined,
          };
        })
      : [];

  return {
    expectedVersion: draft.version,
    name: form.name.trim(),
    sku: form.sku.trim(),
    skuPrefix: form.skuPrefix.trim() || undefined,
    skuOrigin: form.sku.trim() !== draft.sku ? 'OPERATOR_OVERRIDE' : form.skuOrigin,
    productFormat: form.productFormat,
    unit: form.unit.trim(),
    brand: form.brand.trim(),
    price: Number.isFinite(price) ? price : 0,
    costPrice: Number.isFinite(costPrice) ? costPrice : 0,
    quantity,
    netWeightKg: netWeightKg !== null && Number.isFinite(netWeightKg) ? netWeightKg : null,
    grossWeightKg: grossWeightKg !== null && Number.isFinite(grossWeightKg) ? grossWeightKg : null,
    dimensionsCm: {
      width: parseDecimalInput(form.widthCm) || DEFAULT_BYJOYCE_DOMAIN_CONFIG.dimensionsCm.width,
      height: parseDecimalInput(form.heightCm) || DEFAULT_BYJOYCE_DOMAIN_CONFIG.dimensionsCm.height,
      depth: parseDecimalInput(form.depthCm) || DEFAULT_BYJOYCE_DOMAIN_CONFIG.dimensionsCm.depth,
      unitCode: draft.dimensionsCm.unitCode,
    },
    ncm: form.ncm.trim() || null,
    cest: form.cest.trim() || null,
    origin: origin !== null && Number.isFinite(origin) ? origin : null,
    gtin: form.gtin.trim() || null,
    shortDescription: form.shortDescription.trim() || null,
    complementaryDescription: form.complementaryDescription.trim() || null,
    observations: form.observations.trim() || null,
    depositId: depositId !== null && Number.isFinite(depositId) && depositId > 0 ? depositId : null,
    itemsPerBox: Math.max(1, parseIntegerInput(form.itemsPerBox) || 1),
    volumes: Math.max(1, parseIntegerInput(form.volumes) || 1),
    crossDockingDays: Math.max(0, parseIntegerInput(form.crossDockingDays) || 0),
    freeShipping: form.freeShipping,
    restoreInheritedFields:
      form.restoreInheritedFields.length > 0 ? form.restoreInheritedFields : undefined,
    variations,
  };
}

export function countChangedFields(draft: ProductDraft, form: EditableDraftForm): number {
  const baseline = draftToEditableForm(draft);
  let changes = 0;

  const scalarKeys: Array<keyof Omit<EditableDraftForm, 'variations' | 'restoreInheritedFields'>> = [
    'name',
    'sku',
    'skuPrefix',
    'productFormat',
    'unit',
    'brand',
    'price',
    'costPrice',
    'quantity',
    'netWeightKg',
    'grossWeightKg',
    'widthCm',
    'heightCm',
    'depthCm',
    'ncm',
    'cest',
    'origin',
    'gtin',
    'shortDescription',
    'complementaryDescription',
    'observations',
    'depositId',
    'itemsPerBox',
    'volumes',
    'crossDockingDays',
    'freeShipping',
  ];

  for (const key of scalarKeys) {
    if (baseline[key] !== form[key]) {
      changes += 1;
    }
  }

  if (baseline.variations.length !== form.variations.length) {
    changes += Math.abs(baseline.variations.length - form.variations.length);
  }

  const minLen = Math.min(baseline.variations.length, form.variations.length);
  for (let i = 0; i < minLen; i++) {
    const a = baseline.variations[i]!;
    const b = form.variations[i]!;
    if (
      a.sku !== b.sku ||
      a.attributeName !== b.attributeName ||
      a.attributeValue !== b.attributeValue ||
      JSON.stringify(a.attributes) !== JSON.stringify(b.attributes) ||
      a.price !== b.price ||
      a.costPrice !== b.costPrice ||
      a.quantity !== b.quantity ||
      a.cloneParentInfo !== b.cloneParentInfo
    ) {
      changes += 1;
    }
  }

  return changes;
}
