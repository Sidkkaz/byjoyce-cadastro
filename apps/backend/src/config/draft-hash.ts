import crypto from 'node:crypto';
import type { ProductDraft } from '@byjoyce/shared';

/**
 * Computes a deterministic SHA-256 hash of all publishable fields of a ProductDraft.
 * Used to guarantee that a draft approved by a human operator cannot be silently altered before commit.
 */
export function computeDraftHash(
  draft: Pick<
    ProductDraft,
    | 'name'
    | 'sku'
    | 'skuPrefix'
    | 'productFormat'
    | 'productType'
    | 'situation'
    | 'unit'
    | 'brand'
    | 'price'
    | 'costPrice'
    | 'quantity'
    | 'netWeightKg'
    | 'grossWeightKg'
    | 'dimensionsCm'
    | 'ncm'
    | 'cest'
    | 'origin'
    | 'gtin'
    | 'shortDescription'
    | 'complementaryDescription'
    | 'observations'
    | 'categoryId'
    | 'depositId'
    | 'itemsPerBox'
    | 'volumes'
    | 'crossDockingDays'
    | 'freeShipping'
    | 'condition'
    | 'productionType'
    | 'spedItemType'
    | 'variations'
  >,
): string {
  const canonical = {
    name: draft.name,
    sku: draft.sku,
    skuPrefix: draft.skuPrefix,
    productFormat: draft.productFormat,
    productType: draft.productType,
    situation: draft.situation,
    unit: draft.unit,
    brand: draft.brand,
    price: draft.price,
    costPrice: draft.costPrice,
    quantity: draft.quantity,
    netWeightKg: draft.netWeightKg,
    grossWeightKg: draft.grossWeightKg,
    dimensionsCm: draft.dimensionsCm,
    ncm: draft.ncm ?? null,
    cest: draft.cest ?? null,
    origin: draft.origin ?? null,
    gtin: draft.gtin ?? null,
    shortDescription: draft.shortDescription ?? null,
    complementaryDescription: draft.complementaryDescription ?? null,
    observations: draft.observations ?? null,
    categoryId: draft.categoryId ?? null,
    depositId: draft.depositId ?? null,
    itemsPerBox: draft.itemsPerBox,
    volumes: draft.volumes,
    crossDockingDays: draft.crossDockingDays,
    freeShipping: draft.freeShipping,
    condition: draft.condition,
    productionType: draft.productionType,
    spedItemType: draft.spedItemType,
    variations: [...(draft.variations ?? [])]
      .sort((a, b) => a.order - b.order || a.sku.localeCompare(b.sku))
      .map((v) => ({
        sku: v.sku,
        attributeName: v.attributeName,
        attributeValue: v.attributeValue,
        attributes: v.attributes ?? {},
        blingVariationName: v.blingVariationName,
        order: v.order,
        quantity: v.quantity,
        price: v.price,
        costPrice: v.costPrice,
        netWeightKg: v.netWeightKg,
        grossWeightKg: v.grossWeightKg,
        gtin: v.gtin ?? null,
        cloneParentInfo: v.cloneParentInfo,
      })),
  };

  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}
