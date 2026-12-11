import { z } from 'zod';

export const SkuPrefixRuleSchema = z.object({
  prefix: z.string().min(2).max(12).regex(/^[A-Z0-9]+$/, 'Prefix must be uppercase alphanumeric'),
  categoryLabel: z.string().min(1),
  keywords: z.array(z.string().min(1)).min(1),
  minDigits: z.number().int().min(2).max(6).default(3),
  minLastNumber: z.number().int().min(0).optional(),
});
export type SkuPrefixRule = z.infer<typeof SkuPrefixRuleSchema>;

export const DimensionsCmSchema = z.object({
  width: z.number().positive(),
  height: z.number().positive(),
  depth: z.number().positive(),
  /**
   * Bling API v3 dimensoes.unidadeMedida:
   * 0 = Metro, 1 = Centímetro, 2 = Milímetro
   */
  unitCode: z.union([z.literal(0), z.literal(1), z.literal(2)]).default(1),
});
export type DimensionsCm = z.infer<typeof DimensionsCmSchema>;

export const DomainConfigSchema = z.object({
  storeName: z.string().min(1),
  brand: z.string().min(1),
  unit: z.string().min(1).max(6),
  situation: z.enum(['A', 'I']).default('A'),
  productType: z.enum(['P', 'S', 'N']).default('P'),
  /**
   * Bling API v3 condicao: 0 = Não especificado, 1 = Novo, 2 = Usado
   */
  condition: z.union([z.literal(0), z.literal(1), z.literal(2)]).default(1),
  /**
   * Bling API v3 producao: 'P' = Própria, 'T' = Terceiros
   */
  productionType: z.enum(['P', 'T']).default('T'),
  /**
   * Bling SPED item type: '00' = Mercadoria para Revenda
   */
  spedItemType: z.string().default('00'),
  ncm: z.string().regex(/^\d{4}\.\d{2}\.\d{2}$/, 'NCM must match NNNN.NN.NN'),
  cest: z.string().regex(/^\d{2}\.\d{3}\.\d{2}$/, 'CEST must match NN.NNN.NN'),
  origin: z.number().int().min(0).max(8).default(0),
  dimensionsCm: DimensionsCmSchema,
  defaultWeightKg: z.number().positive(),
  itemsPerBox: z.number().int().positive().default(1),
  volumes: z.number().int().positive().default(1),
  crossDockingDays: z.number().int().min(0).default(0),
  freeShipping: z.boolean().default(false),
  shortDescription: z.string().default('<p>.</p>'),
  cloneParentDataOnVariations: z.boolean().default(true),
  defaultVariationAttribute: z.string().min(1).default('COR'),
  skuSeparator: z.string().max(3).default(' '),
  skuMinDigits: z.number().int().min(2).max(6).default(3),
  fallbackSkuPrefix: z.string().min(2).max(12).default('PRD'),
  prefixRules: z.array(SkuPrefixRuleSchema).min(1),
  draftExpirationHours: z.number().int().positive().default(48),
});
export type DomainConfig = z.infer<typeof DomainConfigSchema>;

/**
 * Default domain configuration extracted from `Cadastro Lote 1.xlsx` (By joyce catalog)
 * and the existing n8n workflow. Every value can be overridden via environment/config.
 */
export const DEFAULT_BYJOYCE_DOMAIN_CONFIG: DomainConfig = {
  storeName: 'By joyce',
  brand: 'By joyce',
  unit: 'UN',
  situation: 'A',
  productType: 'P',
  condition: 1,
  productionType: 'T',
  spedItemType: '00',
  ncm: '7117.90.00',
  cest: '28.058.00',
  origin: 0,
  dimensionsCm: {
    width: 11,
    height: 6,
    depth: 16,
    unitCode: 1,
  },
  defaultWeightKg: 0.05,
  itemsPerBox: 1,
  volumes: 1,
  crossDockingDays: 0,
  freeShipping: false,
  shortDescription: '<p>.</p>',
  cloneParentDataOnVariations: true,
  defaultVariationAttribute: 'COR',
  skuSeparator: ' ',
  skuMinDigits: 3,
  fallbackSkuPrefix: 'PRD',
  prefixRules: [
    { prefix: 'RLG', categoryLabel: 'Relógio', keywords: ['RELOGIO', 'RIVIERA'], minDigits: 3, minLastNumber: 29 },
    { prefix: 'CJT', categoryLabel: 'Conjunto', keywords: ['CONJUNTO', 'KIT'], minDigits: 3, minLastNumber: 159 },
    { prefix: 'CLR', categoryLabel: 'Colar', keywords: ['COLAR', 'CHOKER', 'GARGANTILHA'], minDigits: 3, minLastNumber: 149 },
    { prefix: 'PLS', categoryLabel: 'Pulseira', keywords: ['PULSEIRA'], minDigits: 3 },
    { prefix: 'BRT', categoryLabel: 'Bracelete', keywords: ['BRACELETE'], minDigits: 3, minLastNumber: 85 },
    { prefix: 'BRN', categoryLabel: 'Brinco', keywords: ['BRINCO', 'ARGOLA'], minDigits: 3, minLastNumber: 276 },
    { prefix: 'ANEL', categoryLabel: 'Anel', keywords: ['ANEL', 'ALIANCA'], minDigits: 3, minLastNumber: 90 },
    { prefix: 'TRN', categoryLabel: 'Tornozeleira', keywords: ['TORNOZELEIRA'], minDigits: 3 },
  ],
  draftExpirationHours: 48,
};
