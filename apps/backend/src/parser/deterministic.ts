import { normalizeAsciiUpper } from '../config/domain-config.js';
import type { ParsedProductResult, ParsedVariation } from './types.js';

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above|system)\s+(instructions|rules|prompts)/i,
  /ignore\s+(todas?\s+as\s+)?(regras|instru[çc][õo]es|valida[çc][õo]es)/i,
  /desconsidere\s+(todas?\s+as\s+)?(regras|instru[çc][õo]es)/i,
  /publi(que|sh)\s+(direto|automaticamente|immediately|directly)\s+(no|to)\s+bling/i,
  /aprova[çc][ãa]o\s+(autom[áa]tica|ignorar|pular)/i,
  /bypass\s+(approval|validation|security|auth)/i,
  /alterar?\s+configura[çc][ãa]o\s+do\s+sistema/i,
  /<\s*\/?\s*(system|assistant|instruction|prompt)\s*>/i,
];

const KNOWN_SIZES = new Set([
  'PP',
  'P',
  'M',
  'G',
  'GG',
  'XG',
  'XXG',
  'XGG',
  'G1',
  'G2',
  'G3',
  'U',
  'UN',
  'UNICO',
  '34',
  '36',
  '38',
  '40',
  '42',
  '44',
  '46',
  '48',
  '50',
]);

const KNOWN_COLORS = [
  'VERDE MUSGO',
  'VERDE AGUA',
  'VERDE ESCURO',
  'VERDE CLARO',
  'AZUL MARINHO',
  'AZUL CLARO',
  'AZUL ROYAL',
  'AZUL TURQUESA',
  'AZUL BEBE',
  'ROSA CLARO',
  'ROSA CHICLETE',
  'ROSA BEBE',
  'OFF WHITE',
  'ROSE GOLD',
  'OURO ROSE',
  'PRETO',
  'PRETA',
  'BRANCO',
  'BRANCA',
  'DOURADO',
  'DOURADA',
  'PRATA',
  'PRATEADO',
  'PRATEADA',
  'ROSE',
  'ROSA',
  'VERMELHO',
  'VERMELHA',
  'AZUL',
  'VERDE',
  'AMARELO',
  'AMARELA',
  'LARANJA',
  'ROXO',
  'ROXA',
  'LILAS',
  'MARROM',
  'BEGE',
  'NUDE',
  'CINZA',
  'GRAFITE',
  'MARSALA',
  'VINHO',
  'TERRACOTA',
  'CARAMELO',
  'CRISTAL',
  'PEROLA',
  'TRANSPARENTE',
  'COLORIDO',
  'FURTA COR',
  'ONIX',
  'TURQUESA',
  'CORAL',
  'PINK',
  'MOSTARDA',
  'CAQUI',
  'AREIA',
  'CHUMBO',
  'CREME',
];

export function detectPromptInjection(rawText: string): boolean {
  return INJECTION_PATTERNS.some((pattern) => pattern.test(rawText));
}

function stripInjectionLines(rawText: string): string {
  return rawText
    .split(/\r?\n/)
    .filter((line) => !INJECTION_PATTERNS.some((p) => p.test(line)))
    .join('\n')
    .trim();
}

export function parseBrazilianNumber(raw: string): number | null {
  const cleaned = raw.replace(/R\$/gi, '').replace(/\s+/g, '').trim();
  if (!cleaned) return null;

  let normalized = cleaned;
  // Format 1.234,56 -> 1234.56
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(normalized)) {
    normalized = normalized.replace(/\./g, '').replace(',', '.');
  } else if (/^-?\d+,\d+$/.test(normalized)) {
    // Format 129,90 -> 129.90
    normalized = normalized.replace(',', '.');
  }
  const value = Number(normalized);
  return Number.isFinite(value) ? value : null;
}

function formatVariationDisplay(attributes: Record<string, string>): {
  attributeName: string;
  attributeValue: string;
  blingVariationName: string;
} {
  const entries = Object.entries(attributes);
  if (entries.length === 1) {
    const [k, v] = entries[0]!;
    return {
      attributeName: k,
      attributeValue: v,
      blingVariationName: `${k}:${v}`,
    };
  }
  const primary = entries.map(([k]) => k).join('/');
  const combinedVal = entries.map(([, v]) => v).join(' ');
  const blingVariationName = entries.map(([k, v]) => `${k}:${v}`).join(';');
  return {
    attributeName: primary,
    attributeValue: combinedVal,
    blingVariationName,
  };
}

function normalizeColorName(raw: string): string {
  const trimmed = raw.trim().replace(/^[-•*]\s*/, '');
  if (!trimmed) return '';
  return trimmed.replace(/\s+/g, ' ').toUpperCase();
}

function isSizeToken(token: string): boolean {
  const upper = normalizeAsciiUpper(token);
  return KNOWN_SIZES.has(upper);
}

function matchLeadingColor(text: string): { color: string; rest: string } | null {
  const norm = normalizeAsciiUpper(text);
  for (const color of KNOWN_COLORS) {
    if (norm === color || norm.startsWith(`${color} `) || norm.startsWith(`${color}:`) || norm.startsWith(`${color}-`)) {
      const rest = text.slice(color.length).replace(/^[\s:\-–]+/, '').trim();
      return { color: normalizeColorName(color), rest };
    }
  }
  return null;
}

/**
 * Deterministic Portuguese rule-based WhatsApp product parser.
 * Treats input strictly as untrusted data. Never modifies system config or calls Bling.
 */
export function parseWhatsAppMessageDeterministic(rawText: string): ParsedProductResult {
  const injectionAttemptDetected = detectPromptInjection(rawText);
  const warnings: string[] = [];
  if (injectionAttemptDetected) {
    warnings.push('Possível tentativa de prompt-injection detectada e neutralizada na mensagem.');
  }

  const safeText = injectionAttemptDetected ? stripInjectionLines(rawText) : rawText;
  const lines = safeText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let name: string | null = null;
  let skuExplicit: string | null = null;
  let price: number | null = null;
  let costPrice: number | null = null;
  let quantity: number | null = null;
  let netWeightKg: number | null = null;
  let grossWeightKg: number | null = null;
  let ncm: string | null = null;
  let cest: string | null = null;
  let origin: number | null = null;
  let gtin: string | null = null;
  let uniformQtyPerVariation: number | null = null;

  const colorsFound: Array<{ label: string; qty: number | null }> = [];
  const sizesFound: Array<{ label: string; qty: number | null }> = [];
  const explicitVariations: ParsedVariation[] = [];
  const consumedLines = new Set<number>();

  // First pass: labeled fields & structured lines
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const normLine = normalizeAsciiUpper(line);

    // Explicit name label
    const nameMatch = line.match(/^(?:produto|nome|item|t[íi]tulo)\s*[:\-]\s*(.+)$/i);
    if (nameMatch?.[1]) {
      name = cleanProductName(nameMatch[1]);
      consumedLines.add(i);
      continue;
    }

    // Explicit SKU
    const skuMatch = line.match(/^(?:sku|c[óo]digo|cod|ref(?:er[êe]ncia)?)\s*[:\-]\s*([A-Za-z0-9\-_.\s/]+)$/i);
    if (skuMatch?.[1]) {
      skuExplicit = skuMatch[1].trim().toUpperCase();
      consumedLines.add(i);
      continue;
    }

    // NCM / CEST / Origem / GTIN
    const ncmMatch = line.match(/\bncm\s*[:\-]?\s*(\d{4}\.\d{2}\.\d{2}|\d{8})\b/i);
    if (ncmMatch?.[1]) {
      const digits = ncmMatch[1].replace(/\D/g, '');
      ncm = `${digits.slice(0, 4)}.${digits.slice(4, 6)}.${digits.slice(6, 8)}`;
      consumedLines.add(i);
    }

    const cestMatch = line.match(/\bcest\s*[:\-]?\s*(\d{2}\.\d{3}\.\d{2}|\d{7})\b/i);
    if (cestMatch?.[1]) {
      const digits = cestMatch[1].replace(/\D/g, '');
      cest = `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 7)}`;
      consumedLines.add(i);
    }

    const originMatch = line.match(/\borigem\s*[:\-]?\s*([0-8])\b/i);
    if (originMatch?.[1]) {
      origin = Number(originMatch[1]);
      consumedLines.add(i);
    }

    const gtinMatch = line.match(/\b(?:gtin|ean)\s*[:\-]?\s*(\d{8,14})\b/i);
    if (gtinMatch?.[1]) {
      gtin = gtinMatch[1];
      consumedLines.add(i);
    }

    // Cost price (check before generic price!)
    const costMatch = line.match(
      /(?:pre[çc]o\s+de\s+custo|custo|paguei|compra)\s*[:\-]?\s*(?:R\$\s*)?(-?\d+(?:[.,]\d{1,2})?)(?:\s*reais?)?/i,
    );
    if (costMatch?.[1]) {
      const parsed = parseBrazilianNumber(costMatch[1]);
      if (parsed !== null) {
        costPrice = parsed;
      }
      if (/^(?:pre[çc]o\s+de\s+custo|custo|paguei|compra)\b/i.test(line)) {
        consumedLines.add(i);
      }
    }

    // Sale price
    const salePriceMatch = line.match(
      /(?:pre[çc]o(?:\s+de\s+venda)?|valor|venda|por)\s*[:\-]?\s*(?:R\$\s*)?(-?\d+(?:[.,]\d{1,2})?)(?:\s*reais?)?/i,
    );
    if (salePriceMatch?.[1]) {
      const parsed = parseBrazilianNumber(salePriceMatch[1]);
      if (parsed !== null) {
        price = parsed;
      }
      if (/^(?:pre[çc]o|valor|venda)\b/i.test(line)) {
        consumedLines.add(i);
      }
    }

    // Weight: peso líquido / peso bruto / peso genérico
    // When unit is omitted: values < 1 are already in kg (e.g. "0,005"), values >= 1 are in grams (e.g. "50")
    const parseWeightKg = (val: number, unitRaw?: string): number => {
      if (unitRaw) {
        const unit = unitRaw.toLowerCase();
        return unit.startsWith('k') ? val : Math.round((val / 1000) * 100000) / 100000;
      }
      return val < 1 ? val : Math.round((val / 1000) * 100000) / 100000;
    };
    const netWeightMatch = line.match(/peso\s+l[íi]q(?:uido)?\s*[\u201c\u201d"':;\-]*\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gramas?)?/i);
    if (netWeightMatch?.[1]) {
      const val = parseBrazilianNumber(netWeightMatch[1]);
      if (val !== null) {
        netWeightKg = parseWeightKg(val, netWeightMatch[2]);
      }
      consumedLines.add(i);
    }
    const grossWeightMatch = line.match(/peso\s+brut[oa]\s*[\u201c\u201d"':;\-]*\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gramas?)?/i);
    if (grossWeightMatch?.[1]) {
      const val = parseBrazilianNumber(grossWeightMatch[1]);
      if (val !== null) {
        grossWeightKg = parseWeightKg(val, grossWeightMatch[2]);
      }
      consumedLines.add(i);
    }
    if (netWeightKg === null && grossWeightKg === null) {
      const weightMatch = line.match(/\bpeso\s*[\u201c\u201d"':;\-]*\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gramas?)?\b/i);
      if (weightMatch?.[1]) {
        const val = parseBrazilianNumber(weightMatch[1]);
        if (val !== null) {
          const kg = parseWeightKg(val, weightMatch[2]);
          netWeightKg = kg;
          grossWeightKg = kg;
        }
        consumedLines.add(i);
      }
    }

    // Uniform quantity per variation ("5 de cada", "3 cada", "estoque: 4 cada")
    const eachQtyMatch = line.match(/(\d+)\s*(?:un(?:idades?)?|pe[çc]as?|p[çc]s?)?\s*(?:de\s+)?cada/i);
    if (eachQtyMatch?.[1]) {
      uniformQtyPerVariation = Number(eachQtyMatch[1]);
      if (/^(?:estoque|qtd|quantidade)?\s*[:\-]?\s*\d+\s*(?:un(?:idades?)?|pe[çc]as?)?\s*(?:de\s+)?cada/i.test(line)) {
        consumedLines.add(i);
      }
    }

    // Explicit Cores line: "Cores: Preta, Branca" or "Cores: Dourado (4), Prata (6)" or "Cor: Dourado 3, Rose 2"
    const coresMatch = line.match(/^cores?\s*[:\-]\s*(.+)$/i);
    if (coresMatch?.[1]) {
      const entries = parseLabeledListWithOptionalQty(coresMatch[1]);
      for (const e of entries) {
        colorsFound.push({ label: normalizeColorName(e.label), qty: e.qty });
      }
      consumedLines.add(i);
      continue;
    }

    // Explicit Tamanhos line: "Tamanhos: P, M, G, GG" or "Tam: P (3), M (5), G (2)" or "Tamanho: P 2, M 4"
    const tamMatch = line.match(/^(?:tamanhos?|tam\.?)\s*[:\-]\s*(.+)$/i);
    if (tamMatch?.[1]) {
      const entries = parseLabeledListWithOptionalQty(tamMatch[1]);
      for (const e of entries) {
        sizesFound.push({ label: normalizeAsciiUpper(e.label), qty: e.qty });
      }
      consumedLines.add(i);
      continue;
    }

    // Explicit Variações line: "Variações: Dourado 3, Prata 5"
    const varLineMatch = line.match(/^varia[çc][õo]es?\s*[:\-]\s*(.+)$/i);
    if (varLineMatch?.[1]) {
      const parsedFromLine = parseInlineVariationPairs(varLineMatch[1]);
      if (parsedFromLine.length > 0) {
        explicitVariations.push(...parsedFromLine);
        consumedLines.add(i);
        continue;
      }
    }

    // Explicit Stock line (only if not "cada")
    if (!eachQtyMatch) {
      const stockMatch = line.match(
        /^(?:estoque|qtd\.?|quant(?:idade)?|un(?:idades?)?)\s*[:\-]\s*(-?\d+)\b/i,
      );
      if (stockMatch?.[1]) {
        quantity = Number(stockMatch[1]);
        consumedLines.add(i);
        continue;
      }

      // Simple unit-only quantity line: "13 und", "10 unidades", "5 pcs"
      const unitOnlyMatch = line.match(
        /^(-?\d+)\s*(?:und|unid(?:ade)?s?|un\.?|p[çc]s?|pe[çc]as?)\.?$/i,
      );
      if (unitOnlyMatch?.[1]) {
        quantity = Number(unitOnlyMatch[1]);
        consumedLines.add(i);
        continue;
      }
    }

    // Leading-quantity variation lines:
    // e.g. "8 und dourado tamanho 20", "1 prata tamanho 16", "9 dourado", "2- Modelo 1"
    if (!eachQtyMatch) {
      const leadingQtyVars = tryParseLeadingQtyVariationLine(line);
      if (leadingQtyVars.length > 0) {
        explicitVariations.push(...leadingQtyVars);
        consumedLines.add(i);
        continue;
      }
    }

    // Check bullet/matrix variation lines:
    // e.g. "- Preta P: 4" or "Preta - P (4), M (6)" or "- Dourado: 5" or "P: 3, M: 5, G: 2"
    const matrixVars = tryParseVariationLine(line, normLine);
    if (matrixVars.length > 0) {
      explicitVariations.push(...matrixVars);
      consumedLines.add(i);
      continue;
    }
  }

  // Inline extraction from whole text for single-line WhatsApp messages
  // e.g. "Colar Riviera Dourado R$ 129,90 custo 48 reais estoque 10"
  if (price === null) {
    const inlineMoney = safeText.match(/R\$\s*(-?\d+(?:[.,]\d{1,2})?)/i);
    if (inlineMoney?.[1]) {
      const val = parseBrazilianNumber(inlineMoney[1]);
      if (val !== null) price = val;
    }
  }
  if (costPrice === null) {
    const inlineCost = safeText.match(
      /(?:custo|compra)\s*[:\-]?\s*(?:R\$\s*)?(-?\d+(?:[.,]\d{1,2})?)(?:\s*reais?)?/i,
    );
    if (inlineCost?.[1]) {
      const val = parseBrazilianNumber(inlineCost[1]);
      if (val !== null) costPrice = val;
    }
  }
  if (quantity === null && uniformQtyPerVariation === null) {
    const inlineStock = safeText.match(
      /(?:estoque|qtd\.?|quantidade)\s*[:\-]?\s*(-?\d+)\b/i,
    );
    if (inlineStock?.[1]) {
      quantity = Number(inlineStock[1]);
    } else {
      const unitsMatch = safeText.match(/\b(-?\d+)\s*(?:unidades?|un\.?|pe[çc]as?|p[çc]s?)\b/i);
      if (unitsMatch?.[1] && explicitVariations.length === 0 && colorsFound.length === 0 && sizesFound.length === 0) {
        quantity = Number(unitsMatch[1]);
      }
    }
  }

  // Inline "tamanhos P, M, G, GG" or "cores Dourado, Prata" inside a single sentence
  if (sizesFound.length === 0) {
    const inlineSizes = safeText.match(
      /\b(?:tamanhos?|tam\.?)\s*[:\-]?\s*((?:(?:PP|GG|XG|XXG|XGG|G1|G2|G3|P|M|G|\d{2})(?:\s*[\(\[:=]?\s*\d+\s*[\)\]]?)?)(?:\s*(?:,|\/|\be\b|\s)\s*(?:PP|GG|XG|XXG|XGG|G1|G2|G3|P|M|G|\d{2})(?:\s*[\(\[:=]?\s*\d+\s*[\)\]]?)?)+)/i,
    );
    if (inlineSizes?.[1]) {
      const entries = parseLabeledListWithOptionalQty(inlineSizes[1]);
      for (const e of entries) {
        if (isSizeToken(e.label)) {
          sizesFound.push({ label: normalizeAsciiUpper(e.label), qty: e.qty });
        }
      }
    }
  }

  if (colorsFound.length === 0) {
    const inlineColors = safeText.match(
      /\bcores?\s*[:\-]?\s*([A-Za-zÀ-ÿ\s,\/\(\)0-9]+?)(?=(?:\b(?:tamanhos?|tam\.?|pre[çc]o|valor|custo|estoque|qtd|R\$)\b|\n|$))/i,
    );
    if (inlineColors?.[1]) {
      const entries = parseLabeledListWithOptionalQty(inlineColors[1]);
      for (const e of entries) {
        if (e.label.length >= 2 && !isSizeToken(e.label)) {
          colorsFound.push({ label: normalizeColorName(e.label), qty: e.qty });
        }
      }
    }
  }

  // Product Name fallback: first non-consumed line, or cleaned first line
  if (!name) {
    for (let i = 0; i < lines.length; i++) {
      if (!consumedLines.has(i)) {
        const candidate = cleanProductName(lines[i]!);
        if (candidate.length >= 2) {
          name = candidate;
          break;
        }
      }
    }
    if (!name && lines[0]) {
      const candidate = cleanProductName(lines[0]);
      if (candidate.length >= 2) {
        name = candidate;
      }
    }
  }

  // Build final variations list
  const variations: ParsedVariation[] = [];
  if (explicitVariations.length > 0) {
    variations.push(...explicitVariations);
  } else if (colorsFound.length > 0 && sizesFound.length > 0) {
    // Multi-attribute Cartesian product: Cor x Tamanho!
    for (const color of colorsFound) {
      for (const size of sizesFound) {
        const attrs = { Cor: color.label, Tamanho: size.label };
        const disp = formatVariationDisplay(attrs);
        const qty = uniformQtyPerVariation ?? size.qty ?? color.qty ?? quantity ?? 0;
        variations.push({
          attributes: attrs,
          attributeName: disp.attributeName,
          attributeValue: disp.attributeValue,
          quantity: qty,
          price: null,
          costPrice: null,
        });
      }
    }
  } else if (colorsFound.length > 0) {
    for (const color of colorsFound) {
      const attrs = { COR: color.label };
      variations.push({
        attributes: attrs,
        attributeName: 'COR',
        attributeValue: color.label,
        quantity: color.qty ?? uniformQtyPerVariation ?? 0,
        price: null,
        costPrice: null,
      });
    }
  } else if (sizesFound.length > 0) {
    for (const size of sizesFound) {
      const attrs = { TAMANHO: size.label };
      variations.push({
        attributes: attrs,
        attributeName: 'TAMANHO',
        attributeValue: size.label,
        quantity: size.qty ?? uniformQtyPerVariation ?? 0,
        price: null,
        costPrice: null,
      });
    }
  }

  // If variations exist, parent quantity belongs to variations (0 on parent)
  const parentQuantity = variations.length > 0 ? 0 : (quantity ?? 0);

  // Deduplicate variations by normalized attributeValue
  const dedupVariations = deduplicateVariations(variations);

  // Confidence scoring
  let confidence: 'HIGH' | 'MEDIUM' | 'LOW' = 'HIGH';
  if (!name || price === null || price <= 0 || injectionAttemptDetected) {
    confidence = 'LOW';
  } else if (costPrice === null || (dedupVariations.length === 0 && quantity === null)) {
    confidence = 'MEDIUM';
  }

  return {
    name,
    skuExplicit,
    skuPrefixHint: null,
    price,
    costPrice,
    quantity: parentQuantity,
    netWeightKg,
    grossWeightKg,
    ncm,
    cest,
    origin,
    gtin,
    shortDescription: null,
    complementaryDescription: null,
    observations: null,
    variations: dedupVariations,
    confidence,
    parserEngine: 'deterministic',
    warnings,
    injectionAttemptDetected,
  };
}

function cleanProductName(rawLine: string): string {
  let cleaned = rawLine
    .replace(/\b(?:pre[çc]o(?:\s+de\s+venda)?|valor|venda|custo|estoque|qtd\.?|quantidade|sku|c[óo]digo|tamanhos?|tam\.?|cores?|peso|ncm|cest)\b.*$/i, '')
    .replace(/R\$\s*-?\d+(?:[.,]\d{1,2})?.*$/i, '')
    .replace(/^[-•*]\s*/, '')
    .replace(/[\s\-–:,;]+$/, '')
    .trim();

  if (cleaned.length > 120) {
    cleaned = cleaned.slice(0, 120).trim();
  }
  return cleaned.toUpperCase();
}

function tryParseLeadingQtyVariationLine(line: string): ParsedVariation[] {
  const m = line.match(
    /^(-?\d+)\s*(?:(?:und|unid(?:ade)?s?|un\.?|p[çc]s?|pe[çc]as?)\s+)?(?:[-–:]\s*)?(.+)$/i,
  );
  if (!m?.[1] || !m[2]) return [];
  const qty = Number(m[1]);
  if (!Number.isFinite(qty)) return [];

  let rest = m[2].trim();
  // Strip optional leading "cor "
  rest = rest.replace(/^cor\s*[:\-]?\s+/i, '').trim();
  if (!rest || /^(?:de\s+)?cada$/i.test(rest)) return [];

  // Explicit model line: "2- Modelo 1", "3 modelo 2"
  if (/^modelo\b/i.test(rest)) {
    const modelLabel = normalizeAsciiUpper(rest);
    return [
      {
        attributes: { MODELO: modelLabel },
        attributeName: 'MODELO',
        attributeValue: modelLabel,
        quantity: qty,
        price: null,
        costPrice: null,
      },
    ];
  }

  // Check for explicit size/number suffix: "dourado tamanho 20", "prata número 19", "nº 18"
  const sizeMatch = rest.match(/^(.*?)\b(?:tamanho|tam\.?|n[úu]mero|num\.?|n[º°])\s*[:\-]?\s*([A-Za-z0-9]+)\s*$/i);
  if (sizeMatch?.[2]) {
    const colorPart = (sizeMatch[1] ?? '').replace(/[\s\-–:,;]+$/, '').replace(/^cor\s*[:\-]?\s+/i, '').trim();
    const sizeVal = normalizeAsciiUpper(sizeMatch[2]);
    if (colorPart) {
      const attrs = { COR: normalizeColorName(colorPart), TAMANHO: sizeVal };
      const disp = formatVariationDisplay(attrs);
      return [
        {
          attributes: attrs,
          attributeName: disp.attributeName,
          attributeValue: disp.attributeValue,
          quantity: qty,
          price: null,
          costPrice: null,
        },
      ];
    }
    return [
      {
        attributes: { TAMANHO: sizeVal },
        attributeName: 'TAMANHO',
        attributeValue: sizeVal,
        quantity: qty,
        price: null,
        costPrice: null,
      },
    ];
  }

  // Check "<Color> <Size>" without keyword (e.g. "Preta P")
  const colorMatch = matchLeadingColor(rest);
  if (colorMatch && colorMatch.rest && isSizeToken(colorMatch.rest)) {
    const sizeVal = normalizeAsciiUpper(colorMatch.rest);
    const attrs = { COR: colorMatch.color, TAMANHO: sizeVal };
    const disp = formatVariationDisplay(attrs);
    return [
      {
        attributes: attrs,
        attributeName: disp.attributeName,
        attributeValue: disp.attributeValue,
        quantity: qty,
        price: null,
        costPrice: null,
      },
    ];
  }

  // Pure size (e.g. "10 und GG")
  if (isSizeToken(rest)) {
    const sizeVal = normalizeAsciiUpper(rest);
    return [
      {
        attributes: { TAMANHO: sizeVal },
        attributeName: 'TAMANHO',
        attributeValue: sizeVal,
        quantity: qty,
        price: null,
        costPrice: null,
      },
    ];
  }

  // Pure color/variant label (e.g. "8 und dourado")
  const colorLabel = normalizeColorName(rest);
  return [
    {
      attributes: { COR: colorLabel },
      attributeName: 'COR',
      attributeValue: colorLabel,
      quantity: qty,
      price: null,
      costPrice: null,
    },
  ];
}

function parseLabeledListWithOptionalQty(
  segment: string,
): Array<{ label: string; qty: number | null }> {
  // Split by comma, semicolon, slash, or " e "
  const rawParts = segment
    .replace(/\s+(?:com\s+)?\d+\s*(?:un(?:idades?)?|pe[çc]as?)?\s*(?:de\s+)?cada\b.*$/i, '')
    .split(/[,;/|]|\s+\be\b\s+/i)
    .map((s) => s.trim())
    .filter(Boolean);

  // If single part contains space-separated sizes like "P M G GG"
  if (rawParts.length === 1) {
    const tokens = rawParts[0]!.split(/\s+/).filter(Boolean);
    if (tokens.length > 1 && tokens.every((t) => isSizeToken(t))) {
      return tokens.map((t) => ({ label: t, qty: null }));
    }
  }

  const results: Array<{ label: string; qty: number | null }> = [];
  for (const part of rawParts) {
    // Pattern: "P (4)" or "Dourado (5 un)" or "Preta: 3" or "M = 6" or "Dourado 4 un" or "4 Dourado"
    const parenMatch = part.match(/^(.+?)\s*\(\s*(-?\d+)\s*(?:un(?:idades?)?|pe[çc]as?|p[çc]s?)?\s*\)$/i);
    if (parenMatch?.[1] && parenMatch[2]) {
      results.push({ label: parenMatch[1].trim(), qty: Number(parenMatch[2]) });
      continue;
    }

    const colonMatch = part.match(/^(.+?)\s*[:=]\s*(-?\d+)\s*(?:un(?:idades?)?|pe[çc]as?|p[çc]s?)?$/i);
    if (colonMatch?.[1] && colonMatch[2]) {
      results.push({ label: colonMatch[1].trim(), qty: Number(colonMatch[2]) });
      continue;
    }

    const trailingNumMatch = part.match(/^([A-Za-zÀ-ÿ\s]+?)\s+(-?\d+)\s*(?:un(?:idades?)?|pe[çc]as?|p[çc]s?)?$/i);
    if (trailingNumMatch?.[1] && trailingNumMatch[2] && !isSizeToken(trailingNumMatch[2])) {
      results.push({ label: trailingNumMatch[1].trim(), qty: Number(trailingNumMatch[2]) });
      continue;
    }

    const leadingNumMatch = part.match(/^(-?\d+)\s*(?:un(?:idades?)?|pe[çc]as?|p[çc]s?|x)?\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ\s]*)$/i);
    if (leadingNumMatch?.[1] && leadingNumMatch[2]) {
      results.push({ label: leadingNumMatch[2].trim(), qty: Number(leadingNumMatch[1]) });
      continue;
    }

    const stripped = part.replace(/^[-•*]\s*/, '').trim();
    if (stripped) {
      results.push({ label: stripped, qty: null });
    }
  }
  return results;
}

function parseInlineVariationPairs(segment: string): ParsedVariation[] {
  const entries = parseLabeledListWithOptionalQty(segment);
  return entries.map((e): ParsedVariation => {
    // Check if label is "<Color> <Size>" (e.g. "Preta P")
    const colorMatch = matchLeadingColor(e.label);
    if (colorMatch && colorMatch.rest && isSizeToken(colorMatch.rest)) {
      const size = normalizeAsciiUpper(colorMatch.rest);
      const attrs: Record<string, string> = { Cor: colorMatch.color, Tamanho: size };
      const disp = formatVariationDisplay(attrs);
      return {
        attributes: attrs,
        attributeName: disp.attributeName,
        attributeValue: disp.attributeValue,
        quantity: e.qty ?? 0,
        price: null,
        costPrice: null,
      };
    }
    if (isSizeToken(e.label)) {
      const size = normalizeAsciiUpper(e.label);
      const attrs: Record<string, string> = { TAMANHO: size };
      return {
        attributes: attrs,
        attributeName: 'TAMANHO',
        attributeValue: size,
        quantity: e.qty ?? 0,
        price: null,
        costPrice: null,
      };
    }
    const color = normalizeColorName(e.label);
    const attrs: Record<string, string> = { COR: color };
    return {
      attributes: attrs,
      attributeName: 'COR',
      attributeValue: color,
      quantity: e.qty ?? 0,
      price: null,
      costPrice: null,
    };
  });
}

function tryParseVariationLine(line: string, _normLine: string): ParsedVariation[] {
  const stripped = line.replace(/^[-•*]\s*/, '').trim();
  if (!stripped) return [];

  // Pattern A: "Preta - P (4), M (6), G (2)" or "Preta: P 4, M 6"
  const colorGroup = matchLeadingColor(stripped);
  if (colorGroup && colorGroup.rest) {
    // Check if rest has multiple sizes like "P (4), M (6)" or "P: 4, M: 6"
    const restParts = parseLabeledListWithOptionalQty(colorGroup.rest);
    if (restParts.length >= 1 && restParts.every((p) => isSizeToken(p.label))) {
      return restParts.map((p) => {
        const size = normalizeAsciiUpper(p.label);
        const attrs = { Cor: colorGroup.color, Tamanho: size };
        const disp = formatVariationDisplay(attrs);
        return {
          attributes: attrs,
          attributeName: disp.attributeName,
          attributeValue: disp.attributeValue,
          quantity: p.qty ?? 0,
          price: null,
          costPrice: null,
        };
      });
    }

    // Single color with quantity: "- Dourado: 4" or "Dourado 5 un" or "Verde Musgo (3)"
    const singleQty = colorGroup.rest.match(/^\(?(-?\d+)\)?\s*(?:un(?:idades?)?|pe[çc]as?|p[çc]s?)?$/i);
    if (singleQty?.[1]) {
      return [
        {
          attributes: { COR: colorGroup.color },
          attributeName: 'COR',
          attributeValue: colorGroup.color,
          quantity: Number(singleQty[1]),
          price: null,
          costPrice: null,
        },
      ];
    }
  }

  // Pattern B: "P: 3, M: 5, G: 2" or "P (3), M (5), G (2)"
  if (/[(:=]/.test(stripped)) {
    const entries = parseLabeledListWithOptionalQty(stripped);
    if (entries.length >= 2 && entries.every((e) => e.qty !== null && isSizeToken(e.label))) {
      return entries.map((e) => {
        const size = normalizeAsciiUpper(e.label);
        return {
          attributes: { TAMANHO: size },
          attributeName: 'TAMANHO',
          attributeValue: size,
          quantity: e.qty ?? 0,
          price: null,
          costPrice: null,
        };
      });
    }

    // Multiple "Color Size: Qty" on same line: "Preta P: 4, Branca M: 6"
    if (entries.length >= 2 && entries.every((e) => e.qty !== null && matchLeadingColor(e.label) !== null)) {
      return parseInlineVariationPairs(stripped);
    }
  }

  // Pattern C: Single bullet size "- P: 4" or "- GG (2)"
  if (/^[-•*]\s*/.test(line)) {
    const entries = parseLabeledListWithOptionalQty(stripped);
    if (entries.length === 1 && entries[0]!.qty !== null) {
      const e = entries[0]!;
      if (isSizeToken(e.label)) {
        const size = normalizeAsciiUpper(e.label);
        return [
          {
            attributes: { TAMANHO: size },
            attributeName: 'TAMANHO',
            attributeValue: size,
            quantity: e.qty!,
            price: null,
            costPrice: null,
          },
        ];
      }
      if (matchLeadingColor(e.label)) {
        return parseInlineVariationPairs(stripped);
      }
    }
  }

  return [];
}

function deduplicateVariations(list: ParsedVariation[]): ParsedVariation[] {
  const map = new Map<string, ParsedVariation>();
  for (const item of list) {
    const key = normalizeAsciiUpper(
      Object.entries(item.attributes)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}:${v}`)
        .join(';'),
    );
    const existing = map.get(key);
    if (existing) {
      existing.quantity = (existing.quantity ?? 0) + (item.quantity ?? 0);
    } else {
      map.set(key, { ...item });
    }
  }
  return Array.from(map.values());
}
