import fs from 'node:fs';
import {
  DEFAULT_BYJOYCE_DOMAIN_CONFIG,
  DomainConfigSchema,
  type DomainConfig,
  type ProductDraft,
  type ValidationIssue,
  type VariationDraft,
} from '@byjoyce/shared';
import type { EnvConfig } from './env.js';

export interface DomainConfigOverrides {
  storeName?: string;
  brand?: string;
  unit?: string;
  ncm?: string;
  cest?: string;
  origin?: number;
  dimensionsCm?: Partial<DomainConfig['dimensionsCm']>;
  defaultWeightKg?: number;
  itemsPerBox?: number;
  volumes?: number;
  crossDockingDays?: number;
  freeShipping?: boolean;
  shortDescription?: string;
  cloneParentDataOnVariations?: boolean;
  defaultVariationAttribute?: string;
  skuSeparator?: string;
  skuMinDigits?: number;
  fallbackSkuPrefix?: string;
  prefixRules?: DomainConfig['prefixRules'];
  draftExpirationHours?: number;
}

export class DomainConfigService {
  private readonly config: DomainConfig;

  constructor(env: EnvConfig, overrides?: Partial<DomainConfig>) {
    let fileOverrides: Partial<DomainConfig> = {};
    if (env.DOMAIN_CONFIG_PATH) {
      const rawJson = fs.readFileSync(env.DOMAIN_CONFIG_PATH, 'utf8');
      fileOverrides = JSON.parse(rawJson) as Partial<DomainConfig>;
    }

    const merged: Record<string, unknown> = {
      ...DEFAULT_BYJOYCE_DOMAIN_CONFIG,
      ...fileOverrides,
      ...overrides,
      dimensionsCm: {
        ...DEFAULT_BYJOYCE_DOMAIN_CONFIG.dimensionsCm,
        ...(fileOverrides.dimensionsCm ?? {}),
        ...(overrides?.dimensionsCm ?? {}),
        ...(env.STORE_DEFAULT_WIDTH_CM !== undefined ? { width: env.STORE_DEFAULT_WIDTH_CM } : {}),
        ...(env.STORE_DEFAULT_HEIGHT_CM !== undefined
          ? { height: env.STORE_DEFAULT_HEIGHT_CM }
          : {}),
        ...(env.STORE_DEFAULT_DEPTH_CM !== undefined ? { depth: env.STORE_DEFAULT_DEPTH_CM } : {}),
      },
    };

    if (env.STORE_BRAND !== undefined) merged.brand = env.STORE_BRAND;
    if (env.STORE_DEFAULT_UNIT !== undefined) merged.unit = env.STORE_DEFAULT_UNIT;
    if (env.STORE_DEFAULT_NCM !== undefined) merged.ncm = env.STORE_DEFAULT_NCM;
    if (env.STORE_DEFAULT_CEST !== undefined) merged.cest = env.STORE_DEFAULT_CEST;
    if (env.STORE_DEFAULT_ORIGIN !== undefined) merged.origin = env.STORE_DEFAULT_ORIGIN;
    if (env.STORE_DEFAULT_WEIGHT_KG !== undefined)
      merged.defaultWeightKg = env.STORE_DEFAULT_WEIGHT_KG;
    if (env.STORE_DEFAULT_ITEMS_PER_BOX !== undefined)
      merged.itemsPerBox = env.STORE_DEFAULT_ITEMS_PER_BOX;
    if (env.STORE_DEFAULT_VOLUMES !== undefined) merged.volumes = env.STORE_DEFAULT_VOLUMES;
    if (env.STORE_DEFAULT_CROSS_DOCKING_DAYS !== undefined)
      merged.crossDockingDays = env.STORE_DEFAULT_CROSS_DOCKING_DAYS;
    if (env.STORE_DEFAULT_SHORT_DESCRIPTION !== undefined)
      merged.shortDescription = env.STORE_DEFAULT_SHORT_DESCRIPTION;
    if (env.STORE_SKU_MIN_DIGITS !== undefined) merged.skuMinDigits = env.STORE_SKU_MIN_DIGITS;
    if (env.STORE_SKU_VARIATION_SEPARATOR !== undefined)
      merged.skuSeparator = env.STORE_SKU_VARIATION_SEPARATOR;
    if (env.DRAFT_EXPIRATION_HOURS !== undefined)
      merged.draftExpirationHours = env.DRAFT_EXPIRATION_HOURS;

    this.config = DomainConfigSchema.parse(merged);
  }

  public getConfig(): DomainConfig {
    return this.config;
  }

  public resolveSkuPrefix(productName: string): {
    prefix: string;
    minDigits: number;
    usedFallback: boolean;
    categoryLabel: string | null;
  } {
    const normalized = normalizeAsciiUpper(productName);
    for (const rule of this.config.prefixRules) {
      for (const kw of rule.keywords) {
        const normKw = normalizeAsciiUpper(kw);
        const wordRegex = new RegExp(`(^|\\b|\\s)${escapeRegex(normKw)}(\\b|\\s|$)`, 'i');
        if (wordRegex.test(normalized)) {
          return {
            prefix: rule.prefix,
            minDigits: rule.minDigits,
            usedFallback: false,
            categoryLabel: rule.categoryLabel,
          };
        }
      }
    }
    return {
      prefix: this.config.fallbackSkuPrefix,
      minDigits: this.config.skuMinDigits,
      usedFallback: true,
      categoryLabel: null,
    };
  }
}

export interface InheritanceInput {
  name?: string | null;
  sku?: string | null;
  productFormat?: 'S' | 'V';
  unit?: string | null;
  brand?: string | null;
  price?: number | null;
  costPrice?: number | null;
  quantity?: number | null;
  netWeightKg?: number | null;
  grossWeightKg?: number | null;
  dimensionsCm?: Partial<DomainConfig['dimensionsCm']> | null;
  ncm?: string | null;
  cest?: string | null;
  origin?: number | null;
  shortDescription?: string | null;
  itemsPerBox?: number | null;
  volumes?: number | null;
  crossDockingDays?: number | null;
  freeShipping?: boolean | null;
  condition?: 0 | 1 | 2 | null;
  productionType?: 'P' | 'T' | null;
  spedItemType?: string | null;
  variations?: Array<{
    sku?: string;
    attributeName?: string;
    attributeValue: string;
    quantity?: number | null;
    price?: number | null;
    costPrice?: number | null;
    netWeightKg?: number | null;
    grossWeightKg?: number | null;
    cloneParentInfo?: boolean;
  }>;
}

export interface InheritanceResult {
  resolved: {
    unit: string;
    brand: string;
    productType: 'P' | 'S' | 'N';
    situation: 'A' | 'I';
    condition: 0 | 1 | 2;
    productionType: 'P' | 'T';
    spedItemType: string;
    ncm: string | null;
    cest: string | null;
    origin: number | null;
    dimensionsCm: DomainConfig['dimensionsCm'];
    netWeightKg: number | null;
    grossWeightKg: number | null;
    weightUsedDefault: boolean;
    itemsPerBox: number;
    volumes: number;
    crossDockingDays: number;
    freeShipping: boolean;
    shortDescription: string | null;
  };
  inheritedFields: string[];
  overriddenFields: string[];
  pendingFields: string[];
}

/**
 * Applies domain defaults & parent->variation inheritance rules explicitly.
 * NEVER invents mandatory fiscal values if absent from both input and config!
 */
export function applyDomainDefaultsAndInheritance(
  input: InheritanceInput,
  config: Partial<DomainConfig> & Pick<DomainConfig, 'dimensionsCm'>,
): InheritanceResult {
  const inheritedFields: string[] = [];
  const overriddenFields: string[] = [];
  const pendingFields: string[] = [];

  const track = <T>(
    field: string,
    explicitValue: T | null | undefined,
    defaultValue: T | null | undefined,
    mandatory = false,
  ): T | undefined => {
    const hasExplicit =
      explicitValue !== undefined &&
      explicitValue !== null &&
      !(typeof explicitValue === 'string' && explicitValue.trim() === '');

    if (hasExplicit) {
      if (defaultValue !== undefined && explicitValue !== defaultValue) {
        overriddenFields.push(field);
      } else {
        overriddenFields.push(field);
      }
      return explicitValue;
    }

    const hasDefault =
      defaultValue !== undefined &&
      defaultValue !== null &&
      !(typeof defaultValue === 'string' && defaultValue.trim() === '');

    if (hasDefault) {
      inheritedFields.push(field);
      return defaultValue;
    }

    if (mandatory) {
      pendingFields.push(field);
    }
    return undefined;
  };

  if (!input.name || !input.name.trim()) {
    pendingFields.push('name');
  } else {
    overriddenFields.push('name');
  }

  if (input.price === undefined || input.price === null || !Number.isFinite(input.price) || input.price <= 0) {
    pendingFields.push('price');
  } else {
    overriddenFields.push('price');
  }

  const unit = track('unit', input.unit, config.unit, true) ?? '';
  const brand = track('brand', input.brand, config.brand, true) ?? '';
  const productType = track('productType', undefined, config.productType ?? 'P', true) ?? 'P';
  const situation = track('situation', undefined, config.situation ?? 'A', true) ?? 'A';
  const condition = track('condition', input.condition, config.condition ?? 1, true) ?? 1;
  const productionType =
    track('productionType', input.productionType, config.productionType ?? 'T', true) ?? 'T';
  const spedItemType =
    track('spedItemType', input.spedItemType, config.spedItemType ?? '00', true) ?? '00';

  // Fiscal fields: NEVER invent if absent from both input and domain config!
  const ncm = track('ncm', input.ncm, config.ncm, true) ?? null;
  const originValue = track('origin', input.origin, config.origin, true);
  const origin = originValue !== undefined ? originValue : null;
  const cest = track('cest', input.cest, config.cest, false) ?? null;

  const dimensionsCm: DomainConfig['dimensionsCm'] = {
    width: input.dimensionsCm?.width ?? config.dimensionsCm.width,
    height: input.dimensionsCm?.height ?? config.dimensionsCm.height,
    depth: input.dimensionsCm?.depth ?? config.dimensionsCm.depth,
    unitCode: input.dimensionsCm?.unitCode ?? config.dimensionsCm.unitCode,
  };
  if (input.dimensionsCm && Object.keys(input.dimensionsCm).length > 0) {
    overriddenFields.push('dimensionsCm');
  } else {
    inheritedFields.push('dimensionsCm');
  }

  let weightUsedDefault = false;
  let netWeightKg: number | null = input.netWeightKg ?? null;
  let grossWeightKg: number | null = input.grossWeightKg ?? null;
  if (netWeightKg === null && grossWeightKg === null) {
    if (config.defaultWeightKg !== undefined) {
      netWeightKg = config.defaultWeightKg;
      grossWeightKg = config.defaultWeightKg;
      weightUsedDefault = true;
      inheritedFields.push('netWeightKg', 'grossWeightKg');
    }
  } else {
    if (netWeightKg !== null) {
      overriddenFields.push('netWeightKg');
      if (grossWeightKg === null) {
        grossWeightKg = netWeightKg;
        inheritedFields.push('grossWeightKg');
      } else {
        overriddenFields.push('grossWeightKg');
      }
    } else if (grossWeightKg !== null) {
      overriddenFields.push('grossWeightKg');
      netWeightKg = grossWeightKg;
      inheritedFields.push('netWeightKg');
    }
  }

  const itemsPerBox = track('itemsPerBox', input.itemsPerBox, config.itemsPerBox ?? 1) ?? 1;
  const volumes = track('volumes', input.volumes, config.volumes ?? 1) ?? 1;
  const crossDockingDays =
    track('crossDockingDays', input.crossDockingDays, config.crossDockingDays ?? 0) ?? 0;
  const freeShipping =
    track('freeShipping', input.freeShipping, config.freeShipping ?? false) ?? false;
  const shortDescription =
    track('shortDescription', input.shortDescription, config.shortDescription ?? '<p>.</p>') ??
    null;

  // Track variation inheritance from parent
  if (input.variations && input.variations.length > 0) {
    input.variations.forEach((v, idx) => {
      if (v.price === undefined || v.price === null) {
        inheritedFields.push(`variations[${idx}].price`);
      } else {
        overriddenFields.push(`variations[${idx}].price`);
      }
      if (v.costPrice === undefined || v.costPrice === null) {
        inheritedFields.push(`variations[${idx}].costPrice`);
      } else {
        overriddenFields.push(`variations[${idx}].costPrice`);
      }
      if (v.netWeightKg === undefined || v.netWeightKg === null) {
        inheritedFields.push(`variations[${idx}].netWeightKg`);
      }
      if (v.grossWeightKg === undefined || v.grossWeightKg === null) {
        inheritedFields.push(`variations[${idx}].grossWeightKg`);
      }
    });
  }

  return {
    resolved: {
      unit,
      brand,
      productType,
      situation,
      condition,
      productionType,
      spedItemType,
      ncm,
      cest,
      origin,
      dimensionsCm,
      netWeightKg,
      grossWeightKg,
      weightUsedDefault,
      itemsPerBox,
      volumes,
      crossDockingDays,
      freeShipping,
      shortDescription,
    },
    inheritedFields,
    overriddenFields,
    pendingFields,
  };
}

export interface DraftValidationResult {
  issues: ValidationIssue[];
  hasBlockingIssues: boolean;
  hasWarnings: boolean;
}

const NCM_PATTERN = /^(\d{4}\.\d{2}\.\d{2}|\d{8})$/;
const SKU_SAFE_PATTERN = /^[A-Za-z0-9\-_.\s/]+$/;

/**
 * Validates a ProductDraft against mandatory business, fiscal, pricing, stock, and SKU integrity rules.
 * Any `blocking: true` issue MUST prevent Bling publication.
 */
export function validateProductDraft(
  draft: Pick<
    ProductDraft,
    | 'name'
    | 'sku'
    | 'skuPrefix'
    | 'productFormat'
    | 'unit'
    | 'brand'
    | 'price'
    | 'costPrice'
    | 'quantity'
    | 'netWeightKg'
    | 'grossWeightKg'
    | 'ncm'
    | 'cest'
    | 'origin'
    | 'variations'
    | 'confidence'
  >,
  domainConfig: DomainConfig,
  options?: { weightUsedDefault?: boolean },
): DraftValidationResult {
  const issues: ValidationIssue[] = [];

  const addError = (code: string, field: string, message: string) => {
    issues.push({ code, field, severity: 'ERROR', message, blocking: true });
  };
  const addWarning = (code: string, field: string, message: string) => {
    issues.push({ code, field, severity: 'WARNING', message, blocking: false });
  };

  // 1. Name
  if (!draft.name || draft.name.trim().length < 2) {
    addError('MISSING_NAME', 'name', 'Nome do produto é obrigatório.');
  } else if (draft.name.trim().length > 120) {
    addError('NAME_TOO_LONG', 'name', 'Nome do produto excede o limite de 120 caracteres do Bling.');
  }

  // 2. Parent SKU
  const parentSku = draft.sku?.trim() ?? '';
  if (!parentSku) {
    addError('MISSING_SKU', 'sku', 'SKU do produto pai é obrigatório.');
  } else if (!SKU_SAFE_PATTERN.test(parentSku)) {
    addError('INVALID_SKU', 'sku', `SKU "${parentSku}" contém caracteres inválidos.`);
  }

  // 3. Mandatory fiscal fields (NEVER invent)
  const ncmTrimmed = (draft.ncm ?? '').trim();
  if (!ncmTrimmed) {
    addError('MISSING_NCM', 'ncm', 'NCM fiscal é obrigatório para publicação no Bling.');
  } else if (!NCM_PATTERN.test(ncmTrimmed)) {
    addError(
      'INVALID_NCM',
      'ncm',
      `NCM "${ncmTrimmed}" inválido. Use o formato NNNN.NN.NN (ex.: 7117.90.00).`,
    );
  }

  if (
    draft.origin === undefined ||
    draft.origin === null ||
    !Number.isInteger(draft.origin) ||
    draft.origin < 0 ||
    draft.origin > 8
  ) {
    addError(
      'MISSING_ORIGIN',
      'origin',
      'Origem fiscal da mercadoria (0 a 8) é obrigatória para publicação no Bling.',
    );
  }

  if (!draft.unit || !draft.unit.trim()) {
    addError('MISSING_UNIT', 'unit', 'Unidade de medida é obrigatória.');
  }

  if (!draft.brand || !draft.brand.trim()) {
    addWarning('MISSING_BRAND', 'brand', 'Marca não informada.');
  }

  // 4. Price & Cost & Stock on parent
  if (!Number.isFinite(draft.price) || draft.price <= 0) {
    addError('INVALID_PRICE', 'price', 'Preço de venda deve ser maior que zero.');
  }
  if (!Number.isFinite(draft.costPrice) || draft.costPrice < 0) {
    addError('INVALID_COST_PRICE', 'costPrice', 'Preço de custo não pode ser negativo.');
  } else if (draft.costPrice === 0) {
    addWarning('ZERO_COST_PRICE', 'costPrice', 'Preço de custo está zerado (0). Revise antes de aprovar.');
  } else if (Number.isFinite(draft.price) && draft.price > 0 && draft.price <= draft.costPrice) {
    addWarning(
      'PRICE_BELOW_OR_EQUAL_COST',
      'price',
      `Preço de venda (${draft.price}) é menor ou igual ao custo (${draft.costPrice}).`,
    );
  }

  if (!Number.isInteger(draft.quantity) || draft.quantity < 0) {
    addError('NEGATIVE_STOCK', 'quantity', 'Quantidade em estoque não pode ser negativa.');
  }

  // 5. Format S vs V + Variations & Duplicate SKU detection
  const seenSkus = new Map<string, string>();
  if (parentSku) {
    seenSkus.set(parentSku.toUpperCase(), 'sku');
  }

  if (draft.productFormat === 'V') {
    if (!draft.variations || draft.variations.length === 0) {
      addError(
        'MISSING_VARIATIONS',
        'variations',
        'Produto com formato "V" (com variações) precisa de ao menos uma variação.',
      );
    }
    if (draft.quantity > 0) {
      addError(
        'PARENT_STOCK_ON_VARIATION_PRODUCT',
        'quantity',
        'Produto com variações deve ter estoque 0 no pai; o estoque pertence às variações.',
      );
    }

    (draft.variations ?? []).forEach((v: VariationDraft, idx: number) => {
      const prefix = `variations[${idx}]`;
      const vSku = (v.sku ?? '').trim();
      if (!vSku) {
        addError('MISSING_VARIATION_SKU', `${prefix}.sku`, `Variação #${idx + 1} está sem SKU.`);
      } else {
        if (!SKU_SAFE_PATTERN.test(vSku)) {
          addError(
            'INVALID_VARIATION_SKU',
            `${prefix}.sku`,
            `SKU da variação "${vSku}" contém caracteres inválidos.`,
          );
        }
        const upper = vSku.toUpperCase();
        const existingField = seenSkus.get(upper);
        if (existingField) {
          addError(
            'DUPLICATE_SKU_IN_DRAFT',
            `${prefix}.sku`,
            `SKU duplicado no rascunho: "${vSku}" já está em uso em ${existingField}.`,
          );
        } else {
          seenSkus.set(upper, `${prefix}.sku`);
        }
      }

      if (!v.attributeValue || !v.attributeValue.trim()) {
        addError(
          'MISSING_VARIATION_ATTRIBUTE',
          `${prefix}.attributeValue`,
          `Variação #${idx + 1} está sem valor de atributo.`,
        );
      }

      if (!Number.isFinite(v.price) || v.price <= 0) {
        addError(
          'INVALID_VARIATION_PRICE',
          `${prefix}.price`,
          `Preço da variação "${vSku || idx + 1}" deve ser maior que zero.`,
        );
      }
      if (!Number.isFinite(v.costPrice) || v.costPrice < 0) {
        addError(
          'INVALID_VARIATION_COST',
          `${prefix}.costPrice`,
          `Custo da variação "${vSku || idx + 1}" não pode ser negativo.`,
        );
      } else if (v.costPrice === 0) {
        addWarning(
          'ZERO_VARIATION_COST',
          `${prefix}.costPrice`,
          `Custo da variação "${vSku || idx + 1}" está zerado.`,
        );
      } else if (Number.isFinite(v.price) && v.price > 0 && v.price <= v.costPrice) {
        addWarning(
          'VARIATION_PRICE_BELOW_COST',
          `${prefix}.price`,
          `Preço da variação "${vSku || idx + 1}" (${v.price}) é menor ou igual ao custo (${v.costPrice}).`,
        );
      }

      if (!Number.isInteger(v.quantity) || v.quantity < 0) {
        addError(
          'NEGATIVE_VARIATION_STOCK',
          `${prefix}.quantity`,
          `Estoque da variação "${vSku || idx + 1}" não pode ser negativo.`,
        );
      }
    });
  } else if (draft.productFormat === 'S' && draft.variations && draft.variations.length > 0) {
    addWarning(
      'SIMPLE_PRODUCT_WITH_VARIATIONS',
      'productFormat',
      'Produto está marcado como Simples (S), mas contém variações cadastradas.',
    );
  }

  // 6. Weights quality checks (catching spreadsheet anomalies like PL=0.06 vs PB=0.6)
  if (draft.netWeightKg === null || draft.grossWeightKg === null) {
    addWarning('MISSING_WEIGHT', 'netWeightKg', 'Peso não informado; revise antes de aprovar.');
  } else {
    if (options?.weightUsedDefault) {
      addWarning(
        'DEFAULT_WEIGHT_APPLIED',
        'netWeightKg',
        `Peso não informado na mensagem; aplicado padrão da loja (${domainConfig.defaultWeightKg} kg).`,
      );
    }
    if (draft.grossWeightKg < draft.netWeightKg) {
      addWarning(
        'GROSS_WEIGHT_LESS_THAN_NET',
        'grossWeightKg',
        `Peso bruto (${draft.grossWeightKg} kg) menor que peso líquido (${draft.netWeightKg} kg).`,
      );
    } else if (draft.netWeightKg > 0 && draft.grossWeightKg > draft.netWeightKg * 3) {
      addWarning(
        'WEIGHT_DIVERGENCE',
        'grossWeightKg',
        `Peso bruto (${draft.grossWeightKg} kg) é mais de 3x o peso líquido (${draft.netWeightKg} kg).`,
      );
    }
  }

  // 7. Fallback prefix warning
  if (draft.skuPrefix === domainConfig.fallbackSkuPrefix) {
    addWarning(
      'FALLBACK_SKU_PREFIX',
      'skuPrefix',
      `Categoria não reconhecida automaticamente; aplicado prefixo fallback "${domainConfig.fallbackSkuPrefix}".`,
    );
  }

  // 8. Low/Medium confidence warning
  if (draft.confidence !== 'HIGH') {
    addWarning(
      'LOW_PARSE_CONFIDENCE',
      'confidence',
      `Confiança do parser é ${draft.confidence}; revisão manual recomendada.`,
    );
  }

  return {
    issues,
    hasBlockingIssues: issues.some((i) => i.blocking),
    hasWarnings: issues.some((i) => i.severity === 'WARNING'),
  };
}

export function normalizeAsciiUpper(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
