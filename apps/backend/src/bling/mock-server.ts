import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BlingDeposit } from '@byjoyce/shared';

export interface MockBlingProductRecord {
  id: number;
  parentId: number | null;
  nome: string;
  codigo: string;
  preco: number;
  tipo: 'P' | 'S' | 'N';
  situacao: 'A' | 'I';
  formato: 'S' | 'V' | 'E';
  variacao?: {
    nome: string;
    ordem: number;
    produtoPai: {
      id: number;
      cloneInfo: boolean;
    };
  };
  rawPayload?: Record<string, unknown>;
}

export interface MockBlingRecordedRequest {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  statusCode: number;
  timestamp: string;
}

export interface BlingMockServerOptions {
  clientId?: string;
  clientSecret?: string;
  requireEnableJwtHeader?: boolean;
}

interface StockCell {
  fisico: number;
  reserved: number;
}

function makeFakeJwt(sub: string, seq: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub, seq, iat: Math.floor(Date.now() / 1000), pad: 'x'.repeat(1600) }),
  ).toString('base64url');
  const sig = Buffer.from(`mock-sig-${seq}`).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

/**
 * In-memory local HTTP mock server implementing official Bling API v3 contracts
 * with programmable fault injection for automated unit, integration, and QA tests.
 */
export class BlingMockServer {
  private server: Server | null = null;
  private port = 0;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly requireEnableJwtHeader: boolean;

  private nextProductId = 100_000;
  private nextMovementId = 500_000;
  private tokenSeq = 1;

  private validAccessTokens = new Set<string>();
  private validRefreshTokens = new Set<string>();
  private usedAuthCodes = new Set<string>();

  private readonly products = new Map<number, MockBlingProductRecord>();
  private readonly deposits = new Map<number, BlingDeposit>();
  /** key: `${depositId}:${productId}` */
  private readonly stock = new Map<string, StockCell>();
  private readonly recordedRequests: MockBlingRecordedRequest[] = [];

  // Programmable faults
  private nextUnauthorizedCount = 0;
  private nextRateLimit: { period: 'second' | 'day'; remaining: number } | null = null;
  private timeoutAfterProductWriteMs: number | null = null;
  private timeoutAfterStockWriteMs: number | null = null;
  private partialVariationFailSkus = new Set<string>();
  private failRefreshTerminally = false;
  /** key: normalized SKU or productId string -> { overrideBalance, remainingPosts } */
  private stockDivergenceFaults = new Map<string, { wrongBalance: number; remaining: number }>();
  /** key: `${depositId}:${productId}` -> external balance applied on next balance mutation */
  private externalMovementFaults = new Map<string, number>();

  constructor(options: BlingMockServerOptions = {}) {
    this.clientId = options.clientId ?? 'mock-client-id';
    this.clientSecret = options.clientSecret ?? 'mock-client-secret';
    this.requireEnableJwtHeader = options.requireEnableJwtHeader ?? true;
    this.seedDefaults();
  }

  public get baseUrl(): string {
    return `http://127.0.0.1:${this.port}/Api/v3`;
  }

  public get oauthTokenUrl(): string {
    return `http://127.0.0.1:${this.port}/Api/v3/oauth/token`;
  }

  public get oauthRevokeUrl(): string {
    return `http://127.0.0.1:${this.port}/Api/v3/oauth/revoke`;
  }

  public get oauthAuthorizeUrl(): string {
    return `http://127.0.0.1:${this.port}/Api/v3/oauth/authorize`;
  }

  public async start(): Promise<void> {
    if (this.server) return;
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address() as AddressInfo;
        this.port = addr.port;
        resolve();
      });
    });
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  // --------------------------------------------------------------------------
  // Seeding & Fault Injection Controls
  // --------------------------------------------------------------------------

  public seedDefaults(): void {
    this.deposits.clear();
    this.deposits.set(14886872001, {
      id: 14886872001,
      descricao: 'Depósito Principal Byjoyce',
      situacao: 1,
      padrao: true,
      desconsiderarSaldo: false,
    });
    this.deposits.set(14886872002, {
      id: 14886872002,
      descricao: 'Depósito Secundário',
      situacao: 1,
      padrao: false,
      desconsiderarSaldo: false,
    });
    this.deposits.set(14886872003, {
      id: 14886872003,
      descricao: 'Depósito Inativo',
      situacao: 0,
      padrao: false,
      desconsiderarSaldo: true,
    });
  }

  public issueSeededTokens(): { accessToken: string; refreshToken: string } {
    const accessToken = makeFakeJwt('seeded', this.tokenSeq++);
    const refreshToken = `mock-refresh-${this.tokenSeq++}`;
    this.validAccessTokens.add(accessToken);
    this.validRefreshTokens.add(refreshToken);
    return { accessToken, refreshToken };
  }

  public seedDeposit(deposit: BlingDeposit): void {
    this.deposits.set(deposit.id, deposit);
  }

  public seedProduct(input: {
    id?: number;
    parentId?: number | null;
    nome: string;
    codigo: string;
    preco?: number;
    tipo?: 'P' | 'S' | 'N';
    situacao?: 'A' | 'I';
    formato?: 'S' | 'V' | 'E';
    variacaoNome?: string;
    ordem?: number;
  }): MockBlingProductRecord {
    const id = input.id ?? this.nextProductId++;
    const record: MockBlingProductRecord = {
      id,
      parentId: input.parentId ?? null,
      nome: input.nome,
      codigo: input.codigo,
      preco: input.preco ?? 99.9,
      tipo: input.tipo ?? 'P',
      situacao: input.situacao ?? 'A',
      formato: input.formato ?? 'S',
      ...(input.parentId
        ? {
            variacao: {
              nome: input.variacaoNome ?? 'COR:PADRAO',
              ordem: input.ordem ?? 1,
              produtoPai: { id: input.parentId, cloneInfo: true },
            },
          }
        : {}),
    };
    this.products.set(id, record);
    return record;
  }

  public seedManualSkuCollision(sku: string, nome = 'Produto Manual Existente'): MockBlingProductRecord {
    return this.seedProduct({ nome, codigo: sku, formato: 'S' });
  }

  public setStockBalance(productId: number, depositId: number, fisico: number, reserved = 0): void {
    this.stock.set(`${depositId}:${productId}`, { fisico, reserved });
  }

  public expireAllAccessTokens(): void {
    this.validAccessTokens.clear();
  }

  public injectNextUnauthorized(count = 1): void {
    this.nextUnauthorizedCount = count;
  }

  public injectFailRefreshTerminally(fail = true): void {
    this.failRefreshTerminally = fail;
  }

  public injectRateLimit(period: 'second' | 'day', count = 1): void {
    this.nextRateLimit = { period, remaining: count };
  }

  public injectTimeoutAfterProductWrite(delayMs: number | null): void {
    this.timeoutAfterProductWriteMs = delayMs;
  }

  public injectTimeoutAfterStockWrite(delayMs: number | null): void {
    this.timeoutAfterStockWriteMs = delayMs;
  }

  public injectPartialVariationFailure(skusToSkipOnce: string[]): void {
    this.partialVariationFailSkus = new Set(skusToSkipOnce.map((s) => s.trim().toUpperCase()));
  }

  public injectStockDivergence(skuOrProductId: string | number, wrongBalance: number, times = 1): void {
    const key = typeof skuOrProductId === 'number'
      ? String(skuOrProductId)
      : skuOrProductId.trim().toUpperCase();
    this.stockDivergenceFaults.set(key, { wrongBalance, remaining: times });
  }

  public injectConcurrentReservation(productId: number, depositId: number, reservedQty: number): void {
    const key = `${depositId}:${productId}`;
    const cell = this.stock.get(key) ?? { fisico: 0, reserved: 0 };
    this.stock.set(key, { fisico: cell.fisico, reserved: reservedQty });
  }

  public injectExternalMovement(productId: number, depositId: number, externalBalance: number): void {
    this.externalMovementFaults.set(`${depositId}:${productId}`, externalBalance);
  }

  public resetFaults(): void {
    this.nextUnauthorizedCount = 0;
    this.nextRateLimit = null;
    this.timeoutAfterProductWriteMs = null;
    this.timeoutAfterStockWriteMs = null;
    this.partialVariationFailSkus.clear();
    this.failRefreshTerminally = false;
    this.stockDivergenceFaults.clear();
    this.externalMovementFaults.clear();
  }

  public resetAll(): void {
    this.products.clear();
    this.stock.clear();
    this.recordedRequests.length = 0;
    this.usedAuthCodes.clear();
    this.validAccessTokens.clear();
    this.validRefreshTokens.clear();
    this.resetFaults();
    this.seedDefaults();
  }

  public getAllProducts(): MockBlingProductRecord[] {
    return Array.from(this.products.values());
  }

  public getRecordedRequests(): MockBlingRecordedRequest[] {
    return [...this.recordedRequests];
  }

  // --------------------------------------------------------------------------
  // HTTP Router
  // --------------------------------------------------------------------------

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const fullUrl = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
    const path = fullUrl.pathname;
    const rawBody = await this.readBody(req);
    let parsedBody: unknown = rawBody;
    const contentType = String(req.headers['content-type'] ?? '');
    if (contentType.includes('application/json') && rawBody.trim().length > 0) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        this.sendJson(res, req, path, fullUrl.search, rawBody, 400, {
          error: {
            type: 'INVALID_REQUEST_BODY',
            message: 'JSON inválido',
            description: 'O corpo da requisição não é um JSON válido.',
          },
        });
        return;
      }
    }

    // OAuth endpoints
    if (method === 'POST' && path === '/Api/v3/oauth/token') {
      this.handleOAuthToken(req, res, path, fullUrl.search, rawBody);
      return;
    }
    if (method === 'POST' && path === '/Api/v3/oauth/revoke') {
      this.handleOAuthRevoke(req, res, path, fullUrl.search, rawBody);
      return;
    }

    // Check Bearer Auth + enable-jwt header on all API v3 resource routes
    if (!this.authenticateApiRequest(req, res, path, fullUrl.search, parsedBody)) {
      return;
    }

    // Programmable 429 rate-limit fault
    if (this.nextRateLimit && this.nextRateLimit.remaining > 0) {
      this.nextRateLimit.remaining -= 1;
      const period = this.nextRateLimit.period;
      this.sendJson(res, req, path, fullUrl.search, parsedBody, 429, {
        error: {
          type: 'TOO_MANY_REQUESTS',
          message: 'Limite de requisições atingido.',
          description:
            period === 'second'
              ? 'O limite de requisições por segundo foi atingido, tente novamente mais tarde.'
              : 'O limite de requisições por dia foi atingido, tente novamente amanhã.',
          limit: period === 'second' ? 3 : 120000,
          period,
        },
      });
      return;
    }

    // Route dispatch
    if (method === 'GET' && path === '/Api/v3/produtos') {
      this.handleListProducts(req, res, fullUrl, parsedBody);
      return;
    }
    if (method === 'POST' && path === '/Api/v3/produtos') {
      await this.handleCreateProduct(req, res, fullUrl, parsedBody as Record<string, unknown>);
      return;
    }

    const varMatch = path.match(/^\/Api\/v3\/produtos\/variacoes\/(\d+)$/);
    if (method === 'GET' && varMatch) {
      this.handleGetProductWithVariations(req, res, fullUrl, Number(varMatch[1]), parsedBody);
      return;
    }

    const prodMatch = path.match(/^\/Api\/v3\/produtos\/(\d+)$/);
    if (prodMatch) {
      const productId = Number(prodMatch[1]);
      if (method === 'GET') {
        this.handleGetProduct(req, res, fullUrl, productId, parsedBody);
        return;
      }
      if (method === 'PUT') {
        this.handleUpdateProduct(
          req,
          res,
          fullUrl,
          productId,
          parsedBody as Record<string, unknown>,
        );
        return;
      }
    }

    if (method === 'GET' && path === '/Api/v3/depositos') {
      this.handleListDeposits(req, res, fullUrl, parsedBody);
      return;
    }

    if (method === 'POST' && path === '/Api/v3/estoques') {
      await this.handlePostStock(req, res, fullUrl, parsedBody as Record<string, unknown>);
      return;
    }

    const stockPutMatch = path.match(/^\/Api\/v3\/estoques\/(\d+)$/);
    if (method === 'PUT' && stockPutMatch) {
      this.handlePutStock(req, res, fullUrl, parsedBody as Record<string, unknown>);
      return;
    }

    if (method === 'GET' && path === '/Api/v3/estoques/saldos') {
      this.handleGetStockBalances(req, res, fullUrl, null, parsedBody);
      return;
    }

    const stockDepMatch = path.match(/^\/Api\/v3\/estoques\/saldos\/(\d+)$/);
    if (method === 'GET' && stockDepMatch) {
      this.handleGetStockBalances(req, res, fullUrl, Number(stockDepMatch[1]), parsedBody);
      return;
    }

    this.sendJson(res, req, path, fullUrl.search, parsedBody, 404, {
      error: {
        type: 'RESOURCE_NOT_FOUND',
        message: 'Recurso não encontrado',
        description: `Endpoint ${method} ${path} não existe no mock Bling v3.`,
      },
    });
  }

  private handleOAuthToken(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    query: string,
    rawBody: string,
  ): void {
    const expectedBasic = `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`;
    if (req.headers.authorization !== expectedBasic) {
      this.sendJson(res, req, path, query, '[REDACTED_OAUTH]', 401, {
        error: {
          type: 'invalid_client',
          message: 'invalid_client',
          description: 'The client credentials are invalid',
        },
      });
      return;
    }

    const params = new URLSearchParams(rawBody);
    const grantType = params.get('grant_type');
    const enableJwt = req.headers['enable-jwt'] === '1';

    if (grantType === 'authorization_code') {
      const code = params.get('code') ?? '';
      if (!code || code === 'expired') {
        this.sendJson(res, req, path, query, '[REDACTED_OAUTH]', 400, {
          error: {
            type: 'invalid_grant',
            message: 'invalid_grant',
            description: 'The authorization code has expired',
          },
        });
        return;
      }
      if (this.usedAuthCodes.has(code)) {
        this.validAccessTokens.clear();
        this.validRefreshTokens.clear();
        this.sendJson(res, req, path, query, '[REDACTED_OAUTH]', 400, {
          error: {
            type: 'VALIDATION_ERROR',
            message: 'Invalid authorization code',
            description:
              'This authorization code has already been used, for security reasons the user has been revoked.',
          },
        });
        return;
      }
      this.usedAuthCodes.add(code);
    } else if (grantType === 'refresh_token') {
      const refreshToken = params.get('refresh_token') ?? '';
      if (this.failRefreshTerminally || !this.validRefreshTokens.has(refreshToken)) {
        this.sendJson(res, req, path, query, '[REDACTED_OAUTH]', 400, {
          error: {
            type: 'invalid_grant',
            message: 'invalid_grant',
            description: 'Invalid refresh token',
          },
        });
        return;
      }
      // Rotate refresh token
      this.validRefreshTokens.delete(refreshToken);
    } else {
      this.sendJson(res, req, path, query, '[REDACTED_OAUTH]', 400, {
        error: {
          type: 'invalid_request',
          message: 'invalid_request',
          description: 'Unsupported grant_type',
        },
      });
      return;
    }

    const accessToken = enableJwt
      ? makeFakeJwt('bling-user', this.tokenSeq++)
      : `opaque-${this.tokenSeq++}`;
    const newRefreshToken = `mock-refresh-${this.tokenSeq++}`;
    this.validAccessTokens.add(accessToken);
    this.validRefreshTokens.add(newRefreshToken);

    this.sendJson(res, req, path, query, '[REDACTED_OAUTH]', 200, {
      access_token: accessToken,
      expires_in: 21600,
      token_type: 'Bearer',
      scope: '98309 318257570 5862218180',
      refresh_token: newRefreshToken,
    });
  }

  private handleOAuthRevoke(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    query: string,
    rawBody: string,
  ): void {
    const params = new URLSearchParams(rawBody);
    const token = params.get('token') ?? '';
    this.validAccessTokens.delete(token);
    this.validRefreshTokens.delete(token);
    this.sendJson(res, req, path, query, '[REDACTED_OAUTH]', 200, { ok: true });
  }

  private authenticateApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    query: string,
    parsedBody: unknown,
  ): boolean {
    if (this.nextUnauthorizedCount > 0) {
      this.nextUnauthorizedCount -= 1;
      this.sendJson(res, req, path, query, parsedBody, 401, {
        error: {
          type: 'invalid_token',
          message: 'invalid_token',
          description: 'The access token provided has expired',
        },
      });
      return false;
    }

    const authHeader = String(req.headers.authorization ?? '');
    if (!authHeader.startsWith('Bearer ')) {
      this.sendJson(res, req, path, query, parsedBody, 401, {
        error: {
          type: 'invalid_token',
          message: 'invalid_token',
          description: 'The access token provided is invalid',
        },
      });
      return false;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!this.validAccessTokens.has(token)) {
      this.sendJson(res, req, path, query, parsedBody, 401, {
        error: {
          type: 'invalid_token',
          message: 'invalid_token',
          description: 'The access token provided has expired',
        },
      });
      return false;
    }

    if (this.requireEnableJwtHeader && req.headers['enable-jwt'] !== '1') {
      this.sendJson(res, req, path, query, parsedBody, 400, {
        error: {
          type: 'BAD_REQUEST',
          message: 'Missing enable-jwt header',
          description: 'Header enable-jwt: 1 is required for JWT requests.',
        },
      });
      return false;
    }

    return true;
  }

  private handleListProducts(
    req: IncomingMessage,
    res: ServerResponse,
    fullUrl: URL,
    parsedBody: unknown,
  ): void {
    const pagina = Math.max(1, Number(fullUrl.searchParams.get('pagina') ?? '1'));
    const limite = Math.max(1, Math.min(100, Number(fullUrl.searchParams.get('limite') ?? '100')));
    const criterio = Number(fullUrl.searchParams.get('criterio') ?? '1');
    const tipo = fullUrl.searchParams.get('tipo') ?? 'T';
    const codigos = fullUrl.searchParams.getAll('codigos[]').map((c) => c.trim().toUpperCase());

    let items = Array.from(this.products.values());

    if (criterio === 2) {
      items = items.filter((p) => p.situacao === 'A');
    } else if (criterio === 3) {
      items = items.filter((p) => p.situacao === 'I');
    }

    if (tipo === 'V') {
      items = items.filter((p) => p.parentId !== null);
    } else if (tipo === 'C') {
      items = items.filter((p) => p.formato === 'V');
    } else if (tipo === 'PS') {
      items = items.filter((p) => p.formato === 'S' && p.parentId === null);
    } else if (tipo === 'P') {
      items = items.filter((p) => p.tipo === 'P');
    }

    if (codigos.length > 0) {
      const targetSet = new Set(codigos);
      items = items.filter((p) => targetSet.has(p.codigo.trim().toUpperCase()));
    }

    const start = (pagina - 1) * limite;
    const pageItems = items.slice(start, start + limite).map((p) => ({
      id: p.id,
      ...(p.parentId !== null ? { idProdutoPai: p.parentId } : {}),
      nome: p.nome,
      codigo: p.codigo,
      preco: p.preco,
      tipo: p.tipo,
      situacao: p.situacao,
      formato: p.formato,
      estoque: { saldoVirtualTotal: this.computeTotalVirtualStock(p.id) },
    }));

    this.sendJson(res, req, fullUrl.pathname, fullUrl.search, parsedBody, 200, {
      data: pageItems,
    });
  }

  private async handleCreateProduct(
    req: IncomingMessage,
    res: ServerResponse,
    fullUrl: URL,
    body: Record<string, unknown>,
  ): Promise<void> {
    const nome = typeof body.nome === 'string' ? body.nome.trim() : '';
    const codigo = typeof body.codigo === 'string' ? body.codigo.trim() : '';
    const formato = (body.formato as 'S' | 'V' | 'E') ?? 'S';
    const tipo = (body.tipo as 'P' | 'S' | 'N') ?? 'P';
    const situacao = (body.situacao as 'A' | 'I') ?? 'A';
    const preco = typeof body.preco === 'number' ? body.preco : 0;

    if (!nome) {
      this.sendJson(res, req, fullUrl.pathname, fullUrl.search, body, 400, {
        error: {
          type: 'MISSING_REQUIRED_FIELD_ERROR',
          message: 'Campo obrigatório ausente',
          description: 'O campo nome é obrigatório.',
          fields: [{ code: 1, msg: 'O campo nome é obrigatório.', element: 'nome' }],
        },
      });
      return;
    }

    // Check SKU collisions (parent + variations)
    const incomingSkus: string[] = [];
    if (codigo) incomingSkus.push(codigo.toUpperCase());
    const variacoes = Array.isArray(body.variacoes)
      ? (body.variacoes as Array<Record<string, unknown>>)
      : [];
    for (const v of variacoes) {
      const vSku = typeof v.codigo === 'string' ? v.codigo.trim().toUpperCase() : '';
      if (vSku) incomingSkus.push(vSku);
    }

    for (const existing of this.products.values()) {
      if (incomingSkus.includes(existing.codigo.trim().toUpperCase())) {
        this.sendJson(res, req, fullUrl.pathname, fullUrl.search, body, 400, {
          error: {
            type: 'VALIDATION_ERROR',
            message: 'Não foi possível salvar o produto',
            description: `O código (SKU) ${existing.codigo} já existe no cadastro.`,
            fields: [
              {
                code: 12,
                msg: `Código ${existing.codigo} já cadastrado.`,
                element: 'codigo',
              },
            ],
          },
        });
        return;
      }
    }

    // Persist parent
    const parentId = this.nextProductId++;
    this.products.set(parentId, {
      id: parentId,
      parentId: null,
      nome,
      codigo,
      preco,
      tipo,
      situacao,
      formato,
      rawPayload: body,
    });

    // Persist variations (honoring any programmed partial-variation failure fault)
    const savedVariations: Array<{ id: number; warnings?: string[] }> = [];
    const warnings: string[] = [];
    for (let i = 0; i < variacoes.length; i += 1) {
      const v = variacoes[i]!;
      const vSku = typeof v.codigo === 'string' ? v.codigo.trim() : '';
      if (this.partialVariationFailSkus.has(vSku.toUpperCase())) {
        // Consume fault once so a subsequent resume/PUT succeeds cleanly
        this.partialVariationFailSkus.delete(vSku.toUpperCase());
        warnings.push(`Falha parcial simulada ao criar variação ${vSku}.`);
        continue;
      }
      const varId = this.nextProductId++;
      const vMeta = (v.variacao as Record<string, unknown> | undefined) ?? {};
      const vParentMeta = (vMeta.produtoPai as Record<string, unknown> | undefined) ?? {};
      this.products.set(varId, {
        id: varId,
        parentId,
        nome: typeof v.nome === 'string' ? v.nome : `${nome} V${i + 1}`,
        codigo: vSku,
        preco: typeof v.preco === 'number' ? v.preco : preco,
        tipo: (v.tipo as 'P' | 'S' | 'N') ?? tipo,
        situacao: (v.situacao as 'A' | 'I') ?? situacao,
        formato: 'S',
        variacao: {
          nome: typeof vMeta.nome === 'string' ? vMeta.nome : `VAR:${i + 1}`,
          ordem: typeof vMeta.ordem === 'number' ? vMeta.ordem : i + 1,
          produtoPai: {
            id: parentId,
            cloneInfo: Boolean(vParentMeta.cloneInfo ?? true),
          },
        },
      });
      savedVariations.push({ id: varId });
    }

    // Programmable timeout-after-write fault (writes committed BEFORE delay!)
    if (this.timeoutAfterProductWriteMs !== null) {
      const delay = this.timeoutAfterProductWriteMs;
      this.timeoutAfterProductWriteMs = null;
      this.recordedRequests.push({
        method: 'POST',
        path: fullUrl.pathname,
        query: fullUrl.search,
        headers: { ...req.headers, authorization: '[REDACTED]' },
        body,
        statusCode: 201,
        timestamp: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, delay));
      if (res.destroyed || res.writableEnded) return;
      const json = JSON.stringify({
        data: {
          id: parentId,
          ...(savedVariations.length > 0 ? { variations: { saved: savedVariations } } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        },
      });
      res.writeHead(201, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(json),
      });
      res.end(json);
      return;
    }

    this.sendJson(res, req, fullUrl.pathname, fullUrl.search, body, 201, {
      data: {
        id: parentId,
        ...(savedVariations.length > 0 ? { variations: { saved: savedVariations } } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    });
  }

  private handleUpdateProduct(
    req: IncomingMessage,
    res: ServerResponse,
    fullUrl: URL,
    productId: number,
    body: Record<string, unknown>,
  ): void {
    const existing = this.products.get(productId);
    if (!existing) {
      this.sendJson(res, req, fullUrl.pathname, fullUrl.search, body, 404, {
        error: {
          type: 'RESOURCE_NOT_FOUND',
          message: 'Produto não encontrado',
          description: `Produto ${productId} não existe.`,
        },
      });
      return;
    }

    const variacoes = Array.isArray(body.variacoes)
      ? (body.variacoes as Array<Record<string, unknown>>)
      : [];
    const saved: Array<{ id: number }> = [];
    const updated: Array<{ id: number }> = [];

    for (let i = 0; i < variacoes.length; i += 1) {
      const v = variacoes[i]!;
      const vId = typeof v.id === 'number' ? v.id : null;
      const vSku = typeof v.codigo === 'string' ? v.codigo.trim() : '';
      const vMeta = (v.variacao as Record<string, unknown> | undefined) ?? {};
      const vParentMeta = (vMeta.produtoPai as Record<string, unknown> | undefined) ?? {};

      if (vId !== null && this.products.has(vId)) {
        const cur = this.products.get(vId)!;
        this.products.set(vId, {
          ...cur,
          nome: typeof v.nome === 'string' ? v.nome : cur.nome,
          codigo: vSku || cur.codigo,
          preco: typeof v.preco === 'number' ? v.preco : cur.preco,
        });
        updated.push({ id: vId });
      } else {
        const newVarId = this.nextProductId++;
        this.products.set(newVarId, {
          id: newVarId,
          parentId: productId,
          nome: typeof v.nome === 'string' ? v.nome : `${existing.nome} V${i + 1}`,
          codigo: vSku,
          preco: typeof v.preco === 'number' ? v.preco : existing.preco,
          tipo: (v.tipo as 'P' | 'S' | 'N') ?? existing.tipo,
          situacao: (v.situacao as 'A' | 'I') ?? existing.situacao,
          formato: 'S',
          variacao: {
            nome: typeof vMeta.nome === 'string' ? vMeta.nome : `VAR:${i + 1}`,
            ordem: typeof vMeta.ordem === 'number' ? vMeta.ordem : i + 1,
            produtoPai: {
              id: productId,
              cloneInfo: Boolean(vParentMeta.cloneInfo ?? true),
            },
          },
        });
        saved.push({ id: newVarId });
      }
    }

    this.sendJson(res, req, fullUrl.pathname, fullUrl.search, body, 200, {
      data: {
        id: productId,
        variations: { saved, updated },
        warnings: [],
      },
    });
  }

  private handleGetProduct(
    req: IncomingMessage,
    res: ServerResponse,
    fullUrl: URL,
    productId: number,
    parsedBody: unknown,
  ): void {
    const product = this.products.get(productId);
    if (!product) {
      this.sendJson(res, req, fullUrl.pathname, fullUrl.search, parsedBody, 404, {
        error: {
          type: 'RESOURCE_NOT_FOUND',
          message: 'Produto não encontrado',
          description: `Produto ${productId} não encontrado.`,
        },
      });
      return;
    }
    this.sendJson(res, req, fullUrl.pathname, fullUrl.search, parsedBody, 200, {
      data: {
        id: product.id,
        nome: product.nome,
        codigo: product.codigo,
        preco: product.preco,
        tipo: product.tipo,
        situacao: product.situacao,
        formato: product.formato,
      },
    });
  }

  private handleGetProductWithVariations(
    req: IncomingMessage,
    res: ServerResponse,
    fullUrl: URL,
    parentId: number,
    parsedBody: unknown,
  ): void {
    const parent = this.products.get(parentId);
    if (!parent) {
      this.sendJson(res, req, fullUrl.pathname, fullUrl.search, parsedBody, 404, {
        error: {
          type: 'RESOURCE_NOT_FOUND',
          message: 'Produto pai não encontrado',
          description: `Produto ${parentId} não encontrado.`,
        },
      });
      return;
    }

    const children = Array.from(this.products.values())
      .filter((p) => p.parentId === parentId)
      .map((c) => ({
        id: c.id,
        nome: c.nome,
        codigo: c.codigo,
        preco: c.preco,
        tipo: c.tipo,
        situacao: c.situacao,
        formato: c.formato,
        variacao: c.variacao,
      }));

    this.sendJson(res, req, fullUrl.pathname, fullUrl.search, parsedBody, 200, {
      data: {
        id: parent.id,
        nome: parent.nome,
        codigo: parent.codigo,
        preco: parent.preco,
        tipo: parent.tipo,
        situacao: parent.situacao,
        formato: parent.formato,
        variacoes: children,
      },
    });
  }

  private handleListDeposits(
    req: IncomingMessage,
    res: ServerResponse,
    fullUrl: URL,
    parsedBody: unknown,
  ): void {
    const situacaoParam = fullUrl.searchParams.get('situacao');
    let list = Array.from(this.deposits.values());
    if (situacaoParam !== null) {
      const target = Number(situacaoParam);
      list = list.filter((d) => d.situacao === target);
    }
    this.sendJson(res, req, fullUrl.pathname, fullUrl.search, parsedBody, 200, {
      data: list,
    });
  }

  private async handlePostStock(
    req: IncomingMessage,
    res: ServerResponse,
    fullUrl: URL,
    body: Record<string, unknown>,
  ): Promise<void> {
    const produto = body.produto as { id?: number; codigo?: string } | undefined;
    const deposito = body.deposito as { id?: number } | undefined;
    const operacao = body.operacao as 'B' | 'E' | 'S' | undefined;
    const quantidade = typeof body.quantidade === 'number' ? body.quantidade : NaN;

    if (!produto?.id || !deposito?.id || !operacao || Number.isNaN(quantidade)) {
      this.sendJson(res, req, fullUrl.pathname, fullUrl.search, body, 400, {
        error: {
          type: 'MISSING_REQUIRED_FIELD_ERROR',
          message: 'Dados obrigatórios de estoque ausentes',
          description: 'Informe produto.id, deposito.id, operacao e quantidade.',
        },
      });
      return;
    }

    if (!this.deposits.has(deposito.id)) {
      this.sendJson(res, req, fullUrl.pathname, fullUrl.search, body, 400, {
        error: {
          type: 'VALIDATION_ERROR',
          message: 'Depósito inválido',
          description: `Depósito ${deposito.id} não encontrado.`,
        },
      });
      return;
    }

    const key = `${deposito.id}:${produto.id}`;
    const cell = this.stock.get(key) ?? { fisico: 0, reserved: 0 };
    const prodRecord = this.products.get(produto.id);
    const prodSkuUpper = (prodRecord?.codigo ?? produto.codigo ?? '').trim().toUpperCase();

    // Check programmed divergence fault
    const faultById = this.stockDivergenceFaults.get(String(produto.id));
    const faultBySku = prodSkuUpper ? this.stockDivergenceFaults.get(prodSkuUpper) : undefined;
    const fault = faultById ?? faultBySku;

    if (fault && fault.remaining > 0) {
      fault.remaining -= 1;
      this.stock.set(key, { fisico: fault.wrongBalance, reserved: cell.reserved });
    } else if (this.externalMovementFaults.has(key)) {
      const extBalance = this.externalMovementFaults.get(key)!;
      this.stock.set(key, { fisico: extBalance, reserved: cell.reserved });
    } else if (operacao === 'B') {
      this.stock.set(key, { fisico: quantidade, reserved: cell.reserved });
    } else if (operacao === 'E') {
      this.stock.set(key, { fisico: cell.fisico + quantidade, reserved: cell.reserved });
    } else if (operacao === 'S') {
      this.stock.set(key, { fisico: cell.fisico - quantidade, reserved: cell.reserved });
    }

    const movementId = this.nextMovementId++;

    if (this.timeoutAfterStockWriteMs !== null) {
      const delay = this.timeoutAfterStockWriteMs;
      this.timeoutAfterStockWriteMs = null;
      this.recordedRequests.push({
        method: 'POST',
        path: fullUrl.pathname,
        query: fullUrl.search,
        headers: { ...req.headers, authorization: '[REDACTED]' },
        body,
        statusCode: 201,
        timestamp: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, delay));
      if (res.destroyed || res.writableEnded) return;
      const json = JSON.stringify({ data: { id: movementId } });
      res.writeHead(201, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(json),
      });
      res.end(json);
      return;
    }

    this.sendJson(res, req, fullUrl.pathname, fullUrl.search, body, 201, {
      data: { id: movementId },
    });
  }

  private handlePutStock(
    req: IncomingMessage,
    res: ServerResponse,
    fullUrl: URL,
    body: Record<string, unknown>,
  ): void {
    // Bling PUT /estoques/{id} NEVER changes quantity — only preco, precoCusto, observacoes
    if ('quantidade' in body || 'operacao' in body) {
      this.sendJson(res, req, fullUrl.pathname, fullUrl.search, body, 400, {
        error: {
          type: 'VALIDATION_ERROR',
          message: 'Não é permitido alterar quantidade via PUT /estoques',
          description: 'PUT /estoques/{idEstoque} aceita somente preco, precoCusto e observacoes.',
        },
      });
      return;
    }
    this.recordedRequests.push({
      method: 'PUT',
      path: fullUrl.pathname,
      query: fullUrl.search,
      headers: { ...req.headers, authorization: '[REDACTED]' },
      body,
      statusCode: 204,
      timestamp: new Date().toISOString(),
    });
    res.writeHead(204);
    res.end();
  }

  private handleGetStockBalances(
    req: IncomingMessage,
    res: ServerResponse,
    fullUrl: URL,
    depositId: number | null,
    parsedBody: unknown,
  ): void {
    const idParams = fullUrl.searchParams.getAll('idsProdutos[]').map((v) => Number(v));
    if (idParams.length === 0) {
      this.sendJson(res, req, fullUrl.pathname, fullUrl.search, parsedBody, 400, {
        error: {
          type: 'MISSING_REQUIRED_FIELD_ERROR',
          message: 'Parâmetro obrigatório idsProdutos[] ausente',
          description: 'Informe ao menos um ID de produto.',
        },
      });
      return;
    }

    if (depositId !== null && !this.deposits.has(depositId)) {
      this.sendJson(res, req, fullUrl.pathname, fullUrl.search, parsedBody, 404, {
        error: {
          type: 'RESOURCE_NOT_FOUND',
          message: 'Depósito não encontrado',
          description: `Depósito ${depositId} não encontrado.`,
        },
      });
      return;
    }

    const data = idParams.map((productId) => {
      const prod = this.products.get(productId);
      if (depositId !== null) {
        const cell = this.stock.get(`${depositId}:${productId}`) ?? { fisico: 0, reserved: 0 };
        return {
          produto: { id: productId, codigo: prod?.codigo ?? null },
          saldoFisicoTotal: cell.fisico,
          saldoVirtualTotal: cell.fisico - cell.reserved,
        };
      }

      const depositos = Array.from(this.deposits.values()).map((d) => {
        const cell = this.stock.get(`${d.id}:${productId}`) ?? { fisico: 0, reserved: 0 };
        return {
          id: d.id,
          saldoFisico: cell.fisico,
          saldoVirtual: cell.fisico - cell.reserved,
        };
      });
      const saldoFisicoTotal = depositos.reduce((sum, d) => sum + d.saldoFisico, 0);
      const saldoVirtualTotal = depositos.reduce((sum, d) => sum + d.saldoVirtual, 0);
      return {
        produto: { id: productId, codigo: prod?.codigo ?? null },
        saldoFisicoTotal,
        saldoVirtualTotal,
        depositos,
      };
    });

    this.sendJson(res, req, fullUrl.pathname, fullUrl.search, parsedBody, 200, { data });
  }

  private computeTotalVirtualStock(productId: number): number {
    let total = 0;
    for (const d of this.deposits.values()) {
      const cell = this.stock.get(`${d.id}:${productId}`);
      if (cell) total += cell.fisico - cell.reserved;
    }
    return total;
  }

  private sendJson(
    res: ServerResponse,
    req: IncomingMessage,
    path: string,
    query: string,
    body: unknown,
    statusCode: number,
    payload: unknown,
  ): void {
    this.recordedRequests.push({
      method: (req.method ?? 'GET').toUpperCase(),
      path,
      query,
      headers: {
        ...req.headers,
        authorization: req.headers.authorization ? '[REDACTED]' : undefined,
      },
      body,
      statusCode,
      timestamp: new Date().toISOString(),
    });
    const json = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(json),
    });
    res.end(json);
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }
}
