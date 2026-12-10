import { describe, expect, it } from 'vitest';
import {
  ALLOWED_TRANSITIONS,
  BlingErrorResponseSchema,
  BlingProductCreateRequestSchema,
  BlingProductCreateResponseSchema,
  BlingStockBalancesResponseSchema,
  BlingStockCreateRequestSchema,
  DEFAULT_BYJOYCE_DOMAIN_CONFIG,
  DomainConfigSchema,
  InvalidStateTransitionError,
  OPERATION_STATES,
  ProductDraftSchema,
  WhatsAppIngestRequestSchema,
  assertValidTransition,
  canTransition,
} from './index.js';

describe('@byjoyce/shared state machine', () => {
  it('defines allowed transitions for every operation state', () => {
    for (const state of OPERATION_STATES) {
      expect(Array.isArray(ALLOWED_TRANSITIONS[state])).toBe(true);
    }
  });

  it('allows the happy path RECEIVED -> PARSING -> DRAFT_READY -> APPROVED -> COMMITTING -> PRODUCTS_CREATED -> STOCK_SYNCING -> STOCK_VERIFYING -> COMPLETED', () => {
    const chain = [
      'RECEIVED',
      'PARSING',
      'DRAFT_READY',
      'APPROVED',
      'COMMITTING',
      'PRODUCTS_CREATED',
      'STOCK_SYNCING',
      'STOCK_VERIFYING',
      'COMPLETED',
    ] as const;

    for (let i = 0; i < chain.length - 1; i++) {
      const from = chain[i]!;
      const to = chain[i + 1]!;
      expect(canTransition(from, to)).toBe(true);
      expect(() => assertValidTransition(from, to)).not.toThrow();
    }
  });

  it('blocks skipping human approval (DRAFT_READY -> COMMITTING)', () => {
    expect(canTransition('DRAFT_READY', 'COMMITTING')).toBe(false);
    expect(canTransition('RECEIVED', 'APPROVED')).toBe(false);
    expect(() => assertValidTransition('DRAFT_READY', 'COMMITTING')).toThrow(
      InvalidStateTransitionError,
    );
  });

  it('prevents leaving terminal states COMPLETED and CANCELLED', () => {
    expect(ALLOWED_TRANSITIONS.COMPLETED).toHaveLength(0);
    expect(ALLOWED_TRANSITIONS.CANCELLED).toHaveLength(0);
  });

  it('allows recovery from PARTIAL_SUCCESS and NEEDS_MANUAL_INTERVENTION back to COMMITTING / PRODUCTS_CREATED / STOCK_SYNCING', () => {
    expect(canTransition('PARTIAL_SUCCESS', 'COMMITTING')).toBe(true);
    expect(canTransition('PARTIAL_SUCCESS', 'PRODUCTS_CREATED')).toBe(true);
    expect(canTransition('PARTIAL_SUCCESS', 'FAILED')).toBe(true);
    expect(canTransition('NEEDS_MANUAL_INTERVENTION', 'COMMITTING')).toBe(true);
    expect(canTransition('NEEDS_MANUAL_INTERVENTION', 'PRODUCTS_CREATED')).toBe(true);
  });

  it('allows drafts with missing fiscal fields (ncm=null, origin=null) for NEEDS_REVIEW without inventing values', () => {
    const now = new Date().toISOString();
    const draft = ProductDraftSchema.parse({
      id: 'draft_1',
      operationId: 'op_1',
      version: 1,
      state: 'NEEDS_REVIEW',
      name: 'COLAR TESTE',
      sku: 'CLR-147',
      skuPrefix: 'CLR',
      skuOrigin: 'BLING_AUTO_SEQUENCE',
      productFormat: 'S',
      unit: 'UN',
      brand: 'By joyce',
      price: 99.9,
      costPrice: 40,
      quantity: 2,
      netWeightKg: 0.05,
      grossWeightKg: 0.05,
      dimensionsCm: { width: 11, height: 6, depth: 16, unitCode: 1 },
      ncm: null,
      origin: null,
      confidence: 'MEDIUM',
      parserEngine: 'deterministic',
      pendingFields: ['ncm', 'origin'],
      rawMessageText: 'COLAR TESTE\nVenda 99,90',
      senderJid: '5511999999999@s.whatsapp.net',
      senderName: 'Joyce',
      whatsappMessageId: 'MSG-1',
      createdAt: now,
      updatedAt: now,
    });
    expect(draft.ncm).toBeNull();
    expect(draft.origin).toBeNull();
    expect(draft.pendingFields).toEqual(['ncm', 'origin']);
  });
});

describe('@byjoyce/shared domain config & contracts', () => {
  it('validates DEFAULT_BYJOYCE_DOMAIN_CONFIG cleanly', () => {
    const parsed = DomainConfigSchema.parse(DEFAULT_BYJOYCE_DOMAIN_CONFIG);
    expect(parsed.brand).toBe('By joyce');
    expect(parsed.ncm).toBe('7117.90.00');
    expect(parsed.cest).toBe('28.058.00');
    expect(parsed.dimensionsCm).toEqual({ width: 11, height: 6, depth: 16, unitCode: 1 });
  });

  it('validates WhatsAppIngestRequestSchema', () => {
    const parsed = WhatsAppIngestRequestSchema.parse({
      event: 'messages.upsert',
      instance: 'byjoyce',
      messageId: 'BAE51234',
      remoteJid: '5511999999999@s.whatsapp.net',
      senderName: 'Joyce',
      messageType: 'imageMessage',
      messageTimestamp: 1733840000,
      rawText: 'COLAR ORGANICO\nCusto: 40\nVenda: 99,90\n2 und Dourado\n1 und Prata',
      media: [{ source: 'whatsapp', mimetype: 'image/jpeg' }],
    });
    expect(parsed.media).toHaveLength(1);
  });

  it('validates verified Bling v3 product, stock, balance, and error DTOs', () => {
    const productReq = BlingProductCreateRequestSchema.parse({
      nome: 'COLAR ORGANICO FOSCO MULTIPLAS',
      codigo: 'CLR-147',
      preco: 129.9,
      tipo: 'P',
      situacao: 'A',
      formato: 'V',
      unidade: 'UN',
      marca: 'By joyce',
      tipoProducao: 'T',
      condicao: 1,
      freteGratis: false,
      pesoLiquido: 0.05,
      pesoBruto: 0.05,
      volumes: 1,
      itensPorCaixa: 1,
      dimensoes: { largura: 11, altura: 6, profundidade: 16, unidadeMedida: 1 },
      tributacao: { origem: 0, ncm: '7117.90.00', cest: '28.058.00', spedTipoItem: '00' },
      estoque: { crossdocking: 0 },
      variacoes: [
        {
          nome: 'COLAR ORGANICO FOSCO MULTIPLAS - DOURADO',
          codigo: 'CLR-147 D',
          preco: 129.9,
          tipo: 'P',
          situacao: 'A',
          formato: 'S',
          variacao: {
            nome: 'COR:DOURADO',
            ordem: 1,
            produtoPai: { cloneInfo: true },
          },
        },
      ],
    });
    expect(productReq.variacoes).toHaveLength(1);

    const createResp = BlingProductCreateResponseSchema.parse({
      data: { id: 160001, variations: { saved: [{ id: 160002 }] } },
    });
    expect(createResp.data.variations?.saved?.[0]?.id).toBe(160002);

    const stockReq = BlingStockCreateRequestSchema.parse({
      produto: { id: 160002, codigo: 'CLR-147 D' },
      deposito: { id: 14886872341 },
      operacao: 'B',
      quantidade: 3,
      preco: 129.9,
      custo: 64,
      observacoes: 'Byjoyce op=op_123 corr=corr_456',
    });
    expect(stockReq.operacao).toBe('B');

    const balances = BlingStockBalancesResponseSchema.parse({
      data: [
        {
          produto: { id: 160002, codigo: 'CLR-147 D' },
          saldoFisicoTotal: 3,
          saldoVirtualTotal: 3,
        },
      ],
    });
    expect(balances.data[0]?.saldoFisicoTotal).toBe(3);

    const rateLimitErr = BlingErrorResponseSchema.parse({
      error: {
        type: 'TOO_MANY_REQUESTS',
        message: 'Limite de requisicoes excedido',
        description: 'Aguarde antes de tentar novamente',
        limit: 3,
        period: 'second',
      },
    });
    expect(rateLimitErr.error.period).toBe('second');
  });
});
