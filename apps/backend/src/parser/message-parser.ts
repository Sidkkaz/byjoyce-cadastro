import type { Logger } from 'pino';
import type { EnvConfig } from '../config/env.js';
import {
  detectPromptInjection,
  parseWhatsAppMessageDeterministic,
} from './deterministic.js';
import { parseWhatsAppMessageWithLlm } from './llm.js';
import type { ParsedProductResult } from './types.js';

export class MessageParserService {
  constructor(
    private readonly env: EnvConfig,
    private readonly logger: Logger,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  public hasLlmConfigured(): boolean {
    return Boolean(this.env.OPENAI_API_KEY || this.env.GEMINI_API_KEY);
  }

  public async parse(rawText: string): Promise<ParsedProductResult> {
    const injectionDetected = detectPromptInjection(rawText);
    const deterministic = parseWhatsAppMessageDeterministic(rawText);

    if (
      this.env.PARSER_MODE === 'deterministic_only' ||
      !this.hasLlmConfigured() ||
      (this.env.PARSER_MODE === 'deterministic_first' && deterministic.confidence === 'HIGH')
    ) {
      return deterministic;
    }

    try {
      const llmResult = await parseWhatsAppMessageWithLlm(rawText, this.env, this.fetchFn);
      if (!llmResult) {
        return deterministic;
      }

      // Merge safely: keep prompt-injection warning flag, never invent fiscal values
      const merged: ParsedProductResult = {
        ...llmResult,
        name: llmResult.name ?? deterministic.name,
        skuExplicit: llmResult.skuExplicit ?? deterministic.skuExplicit,
        price: llmResult.price ?? deterministic.price,
        costPrice: llmResult.costPrice ?? deterministic.costPrice,
        quantity: llmResult.quantity ?? deterministic.quantity,
        netWeightKg: llmResult.netWeightKg ?? deterministic.netWeightKg,
        grossWeightKg: llmResult.grossWeightKg ?? deterministic.grossWeightKg,
        ncm: llmResult.ncm ?? deterministic.ncm,
        cest: llmResult.cest ?? deterministic.cest,
        origin: llmResult.origin ?? deterministic.origin,
        variations:
          llmResult.variations.length > 0 ? llmResult.variations : deterministic.variations,
        parserEngine: 'hybrid',
        injectionAttemptDetected: injectionDetected,
        warnings: [...deterministic.warnings, ...llmResult.warnings],
        confidence: injectionDetected ? 'LOW' : llmResult.confidence,
      };
      return merged;
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'LLM parser fallback failed; using deterministic parser result',
      );
      return deterministic;
    }
  }
}
