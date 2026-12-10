import { DEFAULT_BYJOYCE_DOMAIN_CONFIG, type ProductDraft } from '@byjoyce/shared';
import { describe, expect, it } from 'vitest';
import {
  buildPatchDraftPayload,
  countChangedFields,
  draftToEditableForm,
  getParentFieldOrigin,
  getVariationFieldOrigin,
  validateEditableDraft,
} from './validation';

function makeSampleDraft(overrides: Partial<ProductDraft> = {}): ProductDraft {
  const now = new Date().toISOString();
  return {
    id: 'draft-1',
    operationId: 'op-1',
    version: 1,
    state: 'DRAFT_READY',
    name: 'Colar Elo Dourado',
    sku: 'CLR-147',
    skuPrefix: 'CLR',
    skuOrigin: 'BLING_AUTO_SEQUENCE',
    productFormat: 'V',
    productType: 'P',
    situation: 'A',
    unit: DEFAULT_BYJOYCE_DOMAIN_CONFIG.unit,
    brand: DEFAULT_BYJOYCE_DOMAIN_CONFIG.brand,
    price: 129.9,
    costPrice: 48,
    quantity: 0,
    netWeightKg: 0.05,
    grossWeightKg: 0.05,
    dimensionsCm: { ...DEFAULT_BYJOYCE_DOMAIN_CONFIG.dimensionsCm },
    ncm: DEFAULT_BYJOYCE_DOMAIN_CONFIG.ncm,
    cest: DEFAULT_BYJOYCE_DOMAIN_CONFIG.cest,
    origin: DEFAULT_BYJOYCE_DOMAIN_CONFIG.origin,
    gtin: null,
    shortDescription: '<p>.</p>',
    complementaryDescription: null,
    observations: null,
    categoryId: null,
    depositId: null,
    itemsPerBox: 1,
    volumes: 1,
    crossDockingDays: 0,
    freeShipping: false,
    condition: 1,
    productionType: 'T',
    spedItemType: '00',
    media: [],
    variations: [
      {
        id: 'var-1',
        sku: 'CLR-147 D',
        skuSuffix: 'D',
        skuOrigin: 'BLING_AUTO_SEQUENCE',
        attributeName: 'COR',
        attributeValue: 'DOURADO',
        attributes: { COR: 'DOURADO' },
        blingVariationName: 'COR:DOURADO',
        order: 1,
        quantity: 5,
        price: 129.9,
        costPrice: 48,
        netWeightKg: null,
        grossWeightKg: null,
        gtin: null,
        cloneParentInfo: true,
        inheritedFields: ['price', 'costPrice', 'cloneParentInfo'],
        overriddenFields: [],
        pendingFields: [],
        blingProductId: null,
        stockStatus: 'PENDING',
        stockMovementId: null,
        stockVerifiedQuantity: null,
        stockError: null,
      },
      {
        id: 'var-2',
        sku: 'CLR-147 P',
        skuSuffix: 'P',
        skuOrigin: 'BLING_AUTO_SEQUENCE',
        attributeName: 'COR',
        attributeValue: 'PRATA',
        attributes: { COR: 'PRATA' },
        blingVariationName: 'COR:PRATA',
        order: 2,
        quantity: 3,
        price: 139.9,
        costPrice: 48,
        netWeightKg: null,
        grossWeightKg: null,
        gtin: null,
        cloneParentInfo: true,
        inheritedFields: ['costPrice', 'cloneParentInfo'],
        overriddenFields: ['price'],
        pendingFields: [],
        blingProductId: null,
        stockStatus: 'PENDING',
        stockMovementId: null,
        stockVerifiedQuantity: null,
        stockError: null,
      },
    ],
    confidence: 'HIGH',
    parserEngine: 'deterministic',
    inheritedFields: ['brand', 'unit', 'ncm', 'cest', 'origin'],
    overriddenFields: [],
    pendingFields: [],
    validationIssues: [],
    draftHash: 'abc123',
    rawMessageText: 'Colar Elo Dourado 129,90 custo 48 dourado 5 prata 3',
    senderJid: '5511999999999@s.whatsapp.net',
    senderName: 'Joyce',
    whatsappMessageId: 'wamid-1',
    blingParentProductId: null,
    simpleStockStatus: 'PENDING',
    simpleStockMovementId: null,
    simpleStockVerifiedQuantity: null,
    simpleStockError: null,
    approvedBy: null,
    approvedAt: null,
    expiresAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('draft validation & inheritance helpers', () => {
  it('validates a clean draft with zero blocking issues and detects inherited vs overridden fields', () => {
    const draft = makeSampleDraft();
    const form = draftToEditableForm(draft);

    const summary = validateEditableDraft(form, draft.validationIssues, false);
    expect(summary.blockingIssues).toHaveLength(0);
    expect(summary.duplicateSkus.size).toBe(0);

    expect(getParentFieldOrigin('ncm', form, draft)).toBe('inherited');
    expect(getVariationFieldOrigin('price', form.variations[0]!, form)).toBe('inherited');
    expect(getVariationFieldOrigin('price', form.variations[1]!, form)).toBe('overridden');
    expect(countChangedFields(draft, form)).toBe(0);
  });

  it('blocks duplicate SKUs, missing NCM/origin, invalid prices, and negative stock', () => {
    const draft = makeSampleDraft({ ncm: null, origin: null });
    const form = draftToEditableForm(draft);
    form.price = '0';
    form.variations[1]!.sku = 'CLR-147 D';
    form.variations[0]!.quantity = '-2';

    const summary = validateEditableDraft(form, [], true);
    const codes = summary.blockingIssues.map((i) => i.code);
    expect(codes).toContain('NCM_REQUIRED');
    expect(codes).toContain('ORIGIN_REQUIRED');
    expect(codes).toContain('INVALID_PRICE');
    expect(codes).toContain('DUPLICATE_SKU');
    expect(codes).toContain('INVALID_VARIATION_STOCK');
    expect(summary.duplicateSkus.has('CLR-147 D')).toBe(true);
  });

  it('builds a schema-valid PatchDraftRequest enforcing quantity=0 for variation products', () => {
    const draft = makeSampleDraft();
    const form = draftToEditableForm(draft);
    form.name = 'Colar Elo Dourado Premium';
    form.brand = 'Outra Marca';

    expect(getParentFieldOrigin('brand', form, draft)).toBe('overridden');
    expect(countChangedFields(draft, form)).toBe(2);

    const payload = buildPatchDraftPayload(draft, form);
    expect(payload.expectedVersion).toBe(1);
    expect(payload.quantity).toBe(0);
    expect(payload.name).toBe('Colar Elo Dourado Premium');
    expect(payload.variations).toHaveLength(2);
    expect(payload.variations?.[0]?.attributes).toEqual({ COR: 'DOURADO' });
  });
});
