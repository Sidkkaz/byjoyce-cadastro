import { z } from 'zod';
import { ConfidenceLevelSchema, ParserEngineSchema } from '@byjoyce/shared';

export const ParsedVariationSchema = z.object({
  attributes: z.record(z.string(), z.string()).default({}),
  attributeName: z.string().min(1).default('COR'),
  attributeValue: z.string().min(1),
  quantity: z.number().int().min(0).nullable().default(null),
  price: z.number().nonnegative().nullable().default(null),
  costPrice: z.number().nonnegative().nullable().default(null),
  skuSuffix: z.string().optional(),
});
export type ParsedVariation = z.infer<typeof ParsedVariationSchema>;

export const ParsedProductResultSchema = z.object({
  name: z.string().max(120).nullable().default(null),
  skuExplicit: z.string().max(60).nullable().default(null),
  skuPrefixHint: z.string().max(12).nullable().default(null),
  price: z.number().nullable().default(null),
  costPrice: z.number().nullable().default(null),
  quantity: z.number().int().nullable().default(null),
  netWeightKg: z.number().nonnegative().nullable().default(null),
  grossWeightKg: z.number().nonnegative().nullable().default(null),
  ncm: z.string().nullable().default(null),
  cest: z.string().nullable().default(null),
  origin: z.number().int().min(0).max(8).nullable().default(null),
  gtin: z.string().max(20).nullable().default(null),
  shortDescription: z.string().nullable().default(null),
  complementaryDescription: z.string().nullable().default(null),
  observations: z.string().nullable().default(null),
  variations: z.array(ParsedVariationSchema).default([]),
  confidence: ConfidenceLevelSchema,
  parserEngine: ParserEngineSchema,
  warnings: z.array(z.string()).default([]),
  injectionAttemptDetected: z.boolean().default(false),
});
export type ParsedProductResult = z.infer<typeof ParsedProductResultSchema>;
