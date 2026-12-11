import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import {
  ApproveDraftRequestSchema,
  CancelDraftRequestSchema,
  canTransition,
  CSRF_HEADER,
  EDITABLE_STATES,
  IDEMPOTENCY_HEADER,
  INGEST_HEADERS,
  ListDraftsQuerySchema,
  ListOperationsQuerySchema,
  LoginRequestSchema,
  PatchDraftRequestSchema,
  RecalculateSkuRequestSchema,
  RetryOperationRequestSchema,
  StockAdjustRequestSchema,
  WhatsAppIngestRequestSchema,
  type ApiErrorBody,
  type DomainConfig,
  type OperationRecord,
  type ProductDraft,
  type ReadyResponse,
} from '@byjoyce/shared';
import { AuditService, createLogger, MetricsCollector } from '../audit/index.js';
import {
  BlingApiError,
  BlingCatalogService,
  BlingHttpClient,
  BlingOAuthService,
  BlingProductService,
  BlingRateLimiter,
  BlingStockService,
  type BlingConfig,
  type BlingFetchFn,
  type BlingRateLimiterOptions,
} from '../bling/index.js';
import {
  computeDraftHash,
  DomainConfigService,
  loadEnvConfig,
  validateProductDraft,
  type EnvConfig,
} from '../config/index.js';
import { MessageParserService } from '../parser/index.js';
import { PublishSagaService, SagaHttpError } from '../saga/index.js';
import {
  CSRF_COOKIE_NAME,
  OperatorAuthService,
  SESSION_COOKIE_NAME,
  validateIngestSender,
  verifyWebhookHmac,
  type AuthenticatedSession,
} from '../security/index.js';
import { SkuSequenceService } from '../sku/index.js';
import {
  createOperationalStore,
  createStorageRepositories,
  openSqliteDatabase,
  OptimisticLockConflictError,
  type OperationalStore,
  type SqliteDatabaseHandle,
  type StorageRepositories,
} from '../storage/index.js';
import { applyDraftPatch, buildDraftFromParsedMessage } from './draft-builder.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface BuildAppOptions {
  env?: Record<string, string | number | boolean | string[] | undefined>;
  domainConfigOverrides?: Partial<DomainConfig>;
  operationalStore?: OperationalStore;
  fetchFn?: BlingFetchFn;
  blingRateLimiterOptions?: Partial<BlingRateLimiterOptions>;
  disableRateLimit?: boolean;
}

export interface AppServices {
  env: EnvConfig;
  domainConfigService: DomainConfigService;
  sqlite: SqliteDatabaseHandle;
  repos: StorageRepositories;
  operationalStore: OperationalStore;
  auditService: AuditService;
  metrics: MetricsCollector;
  authService: OperatorAuthService;
  parserService: MessageParserService;
  blingOAuth: BlingOAuthService;
  blingClient: BlingHttpClient;
  blingCatalog: BlingCatalogService;
  blingProducts: BlingProductService;
  blingStock: BlingStockService;
  skuService: SkuSequenceService;
  publishSaga: PublishSagaService;
}

export interface BuiltApp {
  app: FastifyInstance;
  services: AppServices;
  close(): Promise<void>;
}

declare module 'fastify' {
  interface FastifyRequest {
    correlationId: string;
    rawBodyString?: string;
    operatorSession?: AuthenticatedSession;
  }
}

function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  correlationId: string,
  retryable = false,
  details?: unknown,
): FastifyReply {
  const body: ApiErrorBody = {
    error: {
      code,
      message,
      correlationId,
      retryable,
      ...(details !== undefined ? { details } : {}),
    },
  };
  return reply.code(statusCode).send(body);
}

function getHeaderString(req: FastifyRequest, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0];
  return typeof val === 'string' ? val : undefined;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function resolveWebDistDir(env: EnvConfig): string | null {
  const candidates = [
    env.WEB_DIST_DIR ? path.resolve(env.WEB_DIST_DIR) : null,
    path.resolve(__dirname, '../../../web/dist'),
    path.resolve(process.cwd(), '../web/dist'),
    path.resolve(process.cwd(), 'apps/web/dist'),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return null;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<BuiltApp> {
  const env = loadEnvConfig(options.env ?? process.env);
  const logger = createLogger(env.LOG_LEVEL);
  const domainConfigService = new DomainConfigService(env, options.domainConfigOverrides);
  const domainConfig = domainConfigService.getConfig();

  // 1. Durable SQLite WAL + Operational Store (Redis or InMemory)
  const sqlite = openSqliteDatabase(env.SQLITE_DB_PATH);
  const repos = createStorageRepositories(sqlite.db);
  const operationalStore = options.operationalStore ?? (await createOperationalStore(env));
  const ownsOperationalStore = !options.operationalStore;

  // 2. Audit, Metrics, Auth & Parser
  const auditService = new AuditService(repos.auditEvents, logger);
  const metrics = new MetricsCollector();
  const authService = new OperatorAuthService(env, repos.operatorSessions);
  const parserService = new MessageParserService(env, logger);

  // 3. Bling API v3 Services wired into SQLite + OperationalStore + AuditService
  const blingConfig: BlingConfig = {
    apiBaseUrl: env.BLING_API_BASE_URL,
    oauthAuthorizeUrl: env.BLING_OAUTH_AUTHORIZE_URL,
    oauthTokenUrl: env.BLING_OAUTH_TOKEN_URL,
    oauthRevokeUrl: env.BLING_OAUTH_REVOKE_URL,
    clientId: env.BLING_CLIENT_ID || 'byjoyce-client',
    clientSecret: env.BLING_CLIENT_SECRET || 'byjoyce-secret',
    redirectUri: env.BLING_REDIRECT_URI,
    encryptionKeyHex: env.ENCRYPTION_KEY,
    enableJwt: env.BLING_ENABLE_JWT,
    timeoutMs: env.BLING_TIMEOUT_MS,
    rateLimitPerSecond: env.BLING_RATE_LIMIT_PER_SECOND,
    maxRequestsPerDay: 115_000,
    proactiveRefreshBufferSeconds: 600,
    defaultDepositId: env.BLING_DEFAULT_DEPOSIT_ID ?? null,
    maxStockCorrectionAttempts: 2,
    accountKey: 'default',
  };

  const blingRateLimiter = new BlingRateLimiter({
    requestsPerSecond: blingConfig.rateLimitPerSecond,
    maxRequestsPerDay: blingConfig.maxRequestsPerDay,
    store: operationalStore,
    ...options.blingRateLimiterOptions,
  });

  const blingAuditLogger = auditService.asBlingAuditLogger();

  const blingOAuth = new BlingOAuthService({
    config: blingConfig,
    tokenStore: repos.blingTokens,
    lockProvider: operationalStore,
    rateLimiter: blingRateLimiter,
    auditLogger: blingAuditLogger,
    fetchFn: options.fetchFn,
  });

  const blingClient = new BlingHttpClient({
    config: blingConfig,
    oauthService: blingOAuth,
    rateLimiter: blingRateLimiter,
    fetchFn: options.fetchFn,
    onHttpExchange: (ev) => {
      logger.info(
        {
          blingHttp: {
            method: ev.method,
            path: ev.path,
            status: ev.status,
            durationMs: ev.durationMs,
            attempt: ev.attempt,
            ok: ev.ok,
            errorType: ev.errorType,
          },
          correlationId: ev.correlationId,
          operationId: ev.operationId,
          draftId: ev.draftId,
        },
        `Bling HTTP ${ev.method} ${ev.path} -> ${ev.status}`,
      );
    },
  });

  const blingCatalog = new BlingCatalogService({
    client: blingClient,
    config: blingConfig,
    auditLogger: blingAuditLogger,
  });

  const blingProducts = new BlingProductService({
    client: blingClient,
    catalog: blingCatalog,
    auditLogger: blingAuditLogger,
  });

  const blingStock = new BlingStockService({
    client: blingClient,
    config: blingConfig,
    auditLogger: blingAuditLogger,
  });

  // 4. SKU Sequence & Publish Saga Services
  const skuService = new SkuSequenceService(
    blingCatalog,
    repos.skuReservations,
    operationalStore,
    auditService,
    domainConfig,
    {
      catalogCacheTtlSeconds: env.BLING_CATALOG_CACHE_TTL_SECONDS,
      reservationTtlHours: domainConfig.draftExpirationHours,
    },
  );

  const publishSaga = new PublishSagaService({
    repos,
    operationalStore,
    auditService,
    metrics,
    domainConfig,
    skuService,
    blingOAuth,
    blingCatalog,
    blingProducts,
    blingStock,
    defaultDepositId: blingConfig.defaultDepositId,
  });

  // 5. Fastify Server Setup
  const app = Fastify({
    logger: false,
    bodyLimit: 2 * 1024 * 1024, // 2 MiB
    trustProxy: true,
  });

  // Preserve exact rawBodyString for HMAC-SHA256 verification on JSON payloads
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (req, body, done) => {
      const raw = typeof body === 'string' ? body : body.toString('utf8');
      req.rawBodyString = raw;
      if (!raw.trim()) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(raw));
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  await app.register(fastifyCookie);
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: false,
  });
  await app.register(fastifyCors, {
    origin: env.WEB_ORIGIN === '*' ? true : env.WEB_ORIGIN.split(',').map((s) => s.trim()),
    credentials: true,
  });

  if (!options.disableRateLimit) {
    await app.register(fastifyRateLimit, {
      max: env.NODE_ENV === 'test' ? 1000 : 120,
      timeWindow: '1 minute',
    });
  }

  // Correlation ID hook on every request
  app.addHook('onRequest', async (req, reply) => {
    const incoming = getHeaderString(req, INGEST_HEADERS.CORRELATION_ID);
    req.correlationId = incoming && incoming.trim() ? incoming.trim() : crypto.randomUUID();
    reply.header(INGEST_HEADERS.CORRELATION_ID, req.correlationId);
  });

  // Centralized error handler -> ApiErrorBodySchema
  app.setErrorHandler((err: unknown, req, reply) => {
    const correlationId = req.correlationId ?? crypto.randomUUID();

    if (err instanceof SagaHttpError) {
      return sendError(
        reply,
        err.statusCode,
        err.code,
        err.message,
        correlationId,
        err.retryable,
        err.details,
      );
    }

    if (err instanceof OptimisticLockConflictError) {
      return sendError(
        reply,
        409,
        'DRAFT_VERSION_CONFLICT',
        err.message,
        correlationId,
        false,
        { expectedVersion: err.expectedVersion, currentVersion: err.currentVersion },
      );
    }

    if (err instanceof ZodError) {
      return sendError(
        reply,
        400,
        'VALIDATION_ERROR',
        'Payload inválido.',
        correlationId,
        false,
        err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }

    if (err instanceof BlingApiError) {
      const status =
        err.httpStatus === 401
          ? 401
          : err.httpStatus === 403
            ? 403
            : err.httpStatus === 429
              ? 429
              : err.httpStatus >= 400 && err.httpStatus < 500
                ? err.httpStatus
                : 502;
      return sendError(
        reply,
        status,
        `BLING_${err.blingType}`,
        err.message,
        correlationId,
        err.retryable,
        { category: err.category, fields: err.fields },
      );
    }

    const fastifyErr = err as { statusCode?: number; code?: string; message?: string };
    if (fastifyErr?.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return sendError(
        reply,
        fastifyErr.statusCode,
        fastifyErr.code ?? 'BAD_REQUEST',
        fastifyErr.message ?? 'Requisição inválida.',
        correlationId,
      );
    }

    logger.error(
      {
        correlationId,
        err: err instanceof Error ? { name: err.name, message: err.message } : String(err),
      },
      'Unhandled backend error',
    );
    return sendError(
      reply,
      500,
      'INTERNAL_SERVER_ERROR',
      'Erro interno inesperado no servidor.',
      correlationId,
      true,
    );
  });

  // Auth & CSRF guards for protected operator routes
  const requireOperator = async (req: FastifyRequest, reply: FastifyReply) => {
    const rawCookie = req.cookies[SESSION_COOKIE_NAME];
    const session = authService.verifySessionCookie(rawCookie);
    if (!session) {
      metrics.inc('authErrors');
      return sendError(
        reply,
        401,
        'UNAUTHORIZED',
        'Sessão do operador ausente ou expirada.',
        req.correlationId,
      );
    }
    req.operatorSession = session;

    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const csrfHeader = getHeaderString(req, CSRF_HEADER);
      const csrfCookie = req.cookies[CSRF_COOKIE_NAME];
      const validCsrf = authService.verifyCsrf({
        session,
        csrfCookie,
        csrfHeader,
      });
      if (!validCsrf) {
        metrics.inc('authErrors');
        return sendError(
          reply,
          403,
          'INVALID_CSRF_TOKEN',
          'Token CSRF ausente ou inválido.',
          req.correlationId,
        );
      }
    }
  };

  const isProd = env.NODE_ENV === 'production';

  // ===========================================================================
  // 1. Health & Readiness
  // ===========================================================================

  app.get('/api/v1/health', async () => {
    return {
      status: 'ok' as const,
      service: 'byjoyce-backend',
      version: '1.0.0',
      uptimeSeconds: Math.round(process.uptime() * 100) / 100,
      timestamp: new Date().toISOString(),
    };
  });

  app.get('/api/v1/ready', async (_req, reply) => {
    const sqliteCheck = sqlite.ping();
    const redisCheck = await operationalStore.ping();
    const oauthStatus = await blingOAuth.getStatus();
    const blingCheck = {
      ok: oauthStatus.connected && oauthStatus.connectionState === 'CONNECTED',
      detail: oauthStatus.connectionState,
    };

    const criticalOk = sqliteCheck.ok && redisCheck.ok;
    const status: ReadyResponse['status'] = !criticalOk
      ? 'not_ready'
      : blingCheck.ok
        ? 'ready'
        : 'degraded';

    const payload: ReadyResponse = {
      status,
      checks: {
        sqlite: sqliteCheck,
        redis: redisCheck,
        blingOAuth: blingCheck,
      },
      timestamp: new Date().toISOString(),
    };

    return reply.code(criticalOk ? 200 : 503).send(payload);
  });

  // ===========================================================================
  // 2. WhatsApp Signed Ingest (n8n -> Backend)
  // ===========================================================================

  app.post('/api/v1/ingest/whatsapp', async (req, reply) => {
    const startTime = performance.now();
    const rawBody = req.rawBodyString ?? JSON.stringify(req.body ?? {});

    // 2.1 HMAC-SHA256 + timestamp + nonce replay check
    const hmacCheck = await verifyWebhookHmac({
      timestampHeader: getHeaderString(req, INGEST_HEADERS.TIMESTAMP),
      nonceHeader: getHeaderString(req, INGEST_HEADERS.NONCE),
      signatureHeader: getHeaderString(req, INGEST_HEADERS.SIGNATURE),
      rawBody,
      secret: env.INGEST_HMAC_SECRET,
      toleranceSeconds: env.INGEST_HMAC_TOLERANCE_SECONDS,
      operationalStore,
      dedupRepo: repos.ingestDedup,
    });

    if (!hmacCheck.ok) {
      metrics.inc('messagesRejected');
      metrics.inc('authErrors');
      auditService.record({
        correlationId: req.correlationId,
        eventType: 'INGEST_REJECTED_AUTH',
        actorType: 'n8n',
        actorId: 'webhook-ingest',
        summary: `Ingestão rejeitada por falha HMAC: ${hmacCheck.code}`,
        metadata: { code: hmacCheck.code },
      });
      return sendError(reply, 401, hmacCheck.code, hmacCheck.message, req.correlationId);
    }

    // 2.2 Validate request body DTO
    const rawObj = (req.body ?? {}) as Record<string, unknown>;
    const fromMeFlag = rawObj.fromMe === true;
    const ingest = WhatsAppIngestRequestSchema.parse(req.body);

    // 2.3 Sender, instance, group, broadcast, fromMe allowlist check
    const senderCheck = validateIngestSender({
      event: ingest.event,
      instance: ingest.instance,
      remoteJid: ingest.remoteJid,
      fromMe: fromMeFlag,
      allowedInstance: env.EVOLUTION_ALLOWED_INSTANCE,
      allowedSenders: env.WHATSAPP_ALLOWED_SENDERS,
    });

    if (!senderCheck.ok) {
      metrics.inc('messagesRejected');
      auditService.record({
        correlationId: req.correlationId,
        eventType: 'INGEST_REJECTED_SENDER',
        actorType: 'whatsapp',
        actorId: ingest.remoteJid,
        summary: `Mensagem rejeitada pela allowlist: ${senderCheck.reason}`,
        metadata: {
          code: senderCheck.code,
          instance: ingest.instance,
          remoteJid: ingest.remoteJid,
          messageId: ingest.messageId,
        },
      });
      return sendError(reply, 403, senderCheck.code, senderCheck.reason, req.correlationId);
    }

    // 2.4 Idempotent deduplication by messageId AND idempotencyKey
    const idempotencyKey =
      getHeaderString(req, IDEMPOTENCY_HEADER)?.trim() ||
      ingest.idempotencyKey?.trim() ||
      `whatsapp:${ingest.instance}:${ingest.messageId}`;

    const existingDedup =
      repos.ingestDedup.getByMessageId(ingest.messageId) ??
      repos.ingestDedup.getByIdempotencyKey(idempotencyKey);

    if (existingDedup) {
      const existingOp = repos.operations.getById(existingDedup.operationId);
      auditService.record({
        correlationId: req.correlationId,
        operationId: existingDedup.operationId,
        draftId: existingDedup.draftId,
        eventType: 'INGEST_DUPLICATE_IGNORED',
        actorType: 'n8n',
        actorId: ingest.remoteJid,
        summary: `Mensagem duplicada ignorada com segurança (messageId=${ingest.messageId})`,
        metadata: {
          messageId: ingest.messageId,
          idempotencyKey,
          isSafeRetry: hmacCheck.isSafeRetry,
        },
      });
      return reply.code(200).send({
        ok: true,
        deduplicated: true,
        operationId: existingDedup.operationId,
        draftId: existingDedup.draftId,
        state: existingOp?.state ?? 'DRAFT_READY',
        correlationId: req.correlationId,
      });
    }

    // 2.5 Create Operation (RECEIVED) + persist dedup record atomically
    const nowIso = new Date().toISOString();
    const operationId = crypto.randomUUID();
    const draftId = crypto.randomUUID();

    const opRecord: OperationRecord = {
      id: operationId,
      correlationId: req.correlationId,
      idempotencyKey,
      sourceChannel: 'whatsapp',
      sourceMessageId: ingest.messageId,
      state: 'RECEIVED',
      draftId: null,
      blingParentProductId: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      retryCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    repos.operations.create(opRecord);
    repos.ingestDedup.record({
      messageId: ingest.messageId,
      idempotencyKey,
      instance: ingest.instance,
      operationId,
      draftId: null,
      payloadHash: hmacCheck.payloadHash,
      createdAt: nowIso,
    });

    metrics.inc('messagesReceived');
    auditService.record({
      correlationId: req.correlationId,
      operationId,
      eventType: 'INGEST_RECEIVED',
      actorType: 'whatsapp',
      actorId: ingest.remoteJid,
      previousState: null,
      nextState: 'RECEIVED',
      summary: `Mensagem WhatsApp recebida de ${ingest.senderName || ingest.remoteJid}`,
      metadata: {
        instance: ingest.instance,
        messageId: ingest.messageId,
        messageType: ingest.messageType,
        mediaCount: ingest.media.length,
        n8nExecutionId: ingest.n8nExecutionId ?? null,
      },
    });

    // 2.6 Transition RECEIVED -> PARSING and extract structured data
    repos.operations.transitionState(operationId, 'PARSING', {
      reason: 'Iniciando parsing estruturado da mensagem WhatsApp',
    });
    auditService.record({
      correlationId: req.correlationId,
      operationId,
      eventType: 'PARSE_STARTED',
      actorType: 'system',
      actorId: 'message-parser',
      previousState: 'RECEIVED',
      nextState: 'PARSING',
      summary: 'Iniciando parsing estruturado da mensagem',
    });

    const parsed = await parserService.parse(ingest.rawText);

    auditService.record({
      correlationId: req.correlationId,
      operationId,
      eventType: 'PARSE_COMPLETED',
      actorType: 'system',
      actorId: `parser:${parsed.parserEngine}`,
      summary: `Parsing concluído (confiança=${parsed.confidence}, variações=${parsed.variations.length})`,
      metadata: {
        parserEngine: parsed.parserEngine,
        confidence: parsed.confidence,
        name: parsed.name,
        price: parsed.price,
        costPrice: parsed.costPrice,
        variationCount: parsed.variations.length,
        injectionAttemptDetected: parsed.injectionAttemptDetected,
      },
    });

    // 2.7 Resolve SKU prefix & allocate unique reserved SKUs ONCE per draft
    const prefixInfo = domainConfigService.resolveSkuPrefix(parsed.name || ingest.rawText);
    const allocatedSkus = await skuService.allocateForDraft({
      draftId,
      operationId,
      correlationId: req.correlationId,
      prefix: parsed.skuPrefixHint || prefixInfo.prefix,
      minDigits: prefixInfo.minDigits,
      explicitParentSku: parsed.skuExplicit,
      variations: parsed.variations.map((v) => ({
        attributeValue: v.attributeValue,
        attributes: v.attributes,
        skuSuffix: v.skuSuffix,
      })),
    });

    // 2.8 Build & validate ProductDraft (NEVER publishes to Bling!)
    const draft = buildDraftFromParsedMessage({
      draftId,
      operationId,
      ingest,
      parsed,
      allocatedSkus,
      domainConfigService,
      defaultDepositId: blingConfig.defaultDepositId,
    });

    repos.drafts.create(draft, 'system');
    repos.operations.linkDraft(operationId, draft.id);
    repos.ingestDedup.updateDraftId(ingest.messageId, draft.id);

    repos.operations.transitionState(operationId, draft.state, {
      reason: `Rascunho criado no estado ${draft.state}`,
    });

    metrics.inc('draftsCreated');
    auditService.record({
      correlationId: req.correlationId,
      operationId,
      draftId: draft.id,
      eventType: 'DRAFT_CREATED',
      actorType: 'system',
      actorId: 'ingest-pipeline',
      previousState: 'PARSING',
      nextState: draft.state,
      summary: `Rascunho ${draft.sku} ("${draft.name}") criado para revisão humana`,
      metadata: {
        sku: draft.sku,
        productFormat: draft.productFormat,
        variationCount: draft.variations.length,
        inheritedFields: draft.inheritedFields,
        overriddenFields: draft.overriddenFields,
        pendingFields: draft.pendingFields,
        blockingIssueCount: draft.validationIssues.filter((i) => i.blocking).length,
        warningIssueCount: draft.validationIssues.filter((i) => i.severity === 'WARNING').length,
      },
    });

    metrics.observeDuration(performance.now() - startTime);

    return reply.code(200).send({
      ok: true,
      deduplicated: false,
      operationId,
      draftId: draft.id,
      state: draft.state,
      correlationId: req.correlationId,
    });
  });

  // ===========================================================================
  // 3. Operator Auth
  // ===========================================================================

  app.post('/api/v1/auth/login', async (req, reply) => {
    const body = LoginRequestSchema.parse(req.body);
    const result = authService.login(body.username, body.password);
    if (!result) {
      metrics.inc('authErrors');
      return sendError(
        reply,
        401,
        'INVALID_CREDENTIALS',
        'Usuário ou senha inválidos.',
        req.correlationId,
      );
    }

    const maxAgeSeconds = env.OPERATOR_SESSION_TTL_HOURS * 3600;
    reply.setCookie(SESSION_COOKIE_NAME, result.rawSessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      path: '/',
      maxAge: maxAgeSeconds,
    });
    reply.setCookie(CSRF_COOKIE_NAME, result.session.csrfToken, {
      httpOnly: false,
      sameSite: 'lax',
      secure: isProd,
      path: '/',
      maxAge: maxAgeSeconds,
    });

    return reply.code(200).send({
      ok: true,
      user: result.session.user,
      csrfToken: result.session.csrfToken,
      expiresAt: result.session.expiresAt,
    });
  });

  app.post('/api/v1/auth/logout', { preHandler: requireOperator }, async (req, reply) => {
    authService.logout(req.cookies[SESSION_COOKIE_NAME]);
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    reply.clearCookie(CSRF_COOKIE_NAME, { path: '/' });
    return reply.code(200).send({ ok: true });
  });

  app.get('/api/v1/auth/me', { preHandler: requireOperator }, async (req, reply) => {
    const session = req.operatorSession!;
    return reply.code(200).send({
      ok: true,
      user: session.user,
      csrfToken: session.csrfToken,
      expiresAt: session.expiresAt,
    });
  });

  // ===========================================================================
  // 4. Drafts API
  // ===========================================================================

  app.get('/api/v1/drafts', { preHandler: requireOperator }, async (req, reply) => {
    const query = ListDraftsQuerySchema.parse(req.query);
    const { items, total } = repos.drafts.list(query);
    return reply.code(200).send({
      items,
      total,
      page: query.page,
      pageSize: query.pageSize,
    });
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/drafts/:id',
    { preHandler: requireOperator },
    async (req, reply) => {
      const draft = repos.drafts.getById(req.params.id);
      if (!draft) {
        return sendError(
          reply,
          404,
          'DRAFT_NOT_FOUND',
          `Rascunho ${req.params.id} não encontrado.`,
          req.correlationId,
        );
      }
      return reply.code(200).send(draft);
    },
  );

  app.patch<{ Params: { id: string } }>(
    '/api/v1/drafts/:id',
    { preHandler: requireOperator },
    async (req, reply) => {
      const patch = PatchDraftRequestSchema.parse(req.body);
      const current = repos.drafts.getById(req.params.id);
      if (!current) {
        return sendError(
          reply,
          404,
          'DRAFT_NOT_FOUND',
          `Rascunho ${req.params.id} não encontrado.`,
          req.correlationId,
        );
      }

      if (!EDITABLE_STATES.has(current.state)) {
        return sendError(
          reply,
          409,
          'DRAFT_NOT_EDITABLE',
          `Rascunho está em estado "${current.state}" e bloqueado para edição.`,
          req.correlationId,
          false,
          { state: current.state },
        );
      }

      if (current.version !== patch.expectedVersion) {
        return sendError(
          reply,
          409,
          'DRAFT_VERSION_CONFLICT',
          `Conflito de versão: esperado ${patch.expectedVersion}, atual ${current.version}.`,
          req.correlationId,
          false,
          { expectedVersion: patch.expectedVersion, currentVersion: current.version },
        );
      }

      const { nextDraft, changes, skusChanged } = applyDraftPatch({
        current,
        patch,
        domainConfig,
      });

      // Only touch SKU reservations if operator explicitly changed SKUs (normal edits NEVER regenerate SKUs!)
      if (skusChanged) {
        const allSkus = [nextDraft.sku, ...nextDraft.variations.map((v) => v.sku)].filter(Boolean);
        const uniqueLower = new Set(allSkus.map((s) => s.trim().toUpperCase()));
        if (uniqueLower.size === allSkus.length) {
          try {
            await skuService.reserveExplicitSkusForDraft({
              draftId: current.id,
              operationId: current.operationId,
              prefix: nextDraft.skuPrefix,
              skus: allSkus,
            });
          } catch (err) {
            return sendError(
              reply,
              409,
              'SKU_ALREADY_RESERVED',
              err instanceof Error ? err.message : 'SKU já reservado por outro rascunho.',
              req.correlationId,
            );
          }
        }
      }

      const actorId = req.operatorSession!.user.username;
      const saved = repos.drafts.updateWithOptimisticLock({
        draftId: current.id,
        expectedVersion: patch.expectedVersion,
        nextDraft,
        actorId,
        changes,
      });

      if (saved.state !== current.state) {
        repos.operations.transitionState(current.operationId, saved.state, {
          reason: `Rascunho editado por ${actorId}`,
        });
      }

      auditService.record({
        correlationId: req.correlationId,
        operationId: current.operationId,
        draftId: current.id,
        eventType: 'DRAFT_EDITED',
        actorType: 'operator',
        actorId,
        previousState: current.state,
        nextState: saved.state,
        summary: `Rascunho ${saved.sku} editado por ${actorId} (${changes.length} campo(s) alterado(s))`,
        metadata: {
          version: saved.version,
          changes,
          blockingIssueCount: saved.validationIssues.filter((i) => i.blocking).length,
        },
      });

      return reply.code(200).send(saved);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/drafts/:id/validate',
    { preHandler: requireOperator },
    async (req, reply) => {
      const draft = repos.drafts.getById(req.params.id);
      if (!draft) {
        return sendError(
          reply,
          404,
          'DRAFT_NOT_FOUND',
          `Rascunho ${req.params.id} não encontrado.`,
          req.correlationId,
        );
      }

      const validation = validateProductDraft(draft, domainConfig);
      const draftHash = computeDraftHash(draft);
      const updatedDraft: ProductDraft = {
        ...draft,
        validationIssues: validation.issues,
        draftHash,
      };
      const saved = repos.drafts.saveExecutionState(updatedDraft);

      return reply.code(200).send({
        ok: true,
        draftId: saved.id,
        version: saved.version,
        draftHash,
        valid: !validation.hasBlockingIssues,
        blockingIssues: validation.issues.filter((i) => i.blocking),
        warnings: validation.issues.filter((i) => i.severity === 'WARNING'),
        pendingFields: saved.pendingFields,
        draft: saved,
      });
    },
  );

  app.post(
    '/api/v1/drafts/reparse-errored',
    { preHandler: requireOperator },
    async (req, reply) => {
      const actorId = req.operatorSession!.user.username;
      const allDrafts = repos.drafts.list({ page: 1, pageSize: 100 });
      const candidates = allDrafts.items.filter((summary) => {
        if (!EDITABLE_STATES.has(summary.state)) return false;
        const expectedPrefix = domainConfigService.resolveSkuPrefix(summary.name).prefix;
        const rule = domainConfigService
          .getConfig()
          .prefixRules.find((r) => r.prefix === expectedPrefix);
        const skuNumMatch = summary.sku.match(/(\d+)$/);
        const skuNum = skuNumMatch?.[1] ? Number.parseInt(skuNumMatch[1], 10) : null;
        const outdatedPrefix = !summary.sku.toUpperCase().startsWith(`${expectedPrefix}-`);
        const belowFloor =
          rule?.minLastNumber !== undefined && skuNum !== null && skuNum <= rule.minLastNumber;

        return (
          summary.state === 'NEEDS_REVIEW' ||
          summary.totalQuantity === 0 ||
          summary.blockingIssueCount > 0 ||
          summary.warningIssueCount > 0 ||
          outdatedPrefix ||
          belowFloor
        );
      });

      const results: Array<{
        id: string;
        oldSku: string;
        sku: string;
        name: string;
        state: string;
        variationCount: number;
        totalQuantity: number;
      }> = [];

      let firstScan = true;
      for (const summary of candidates) {
        const current = repos.drafts.getById(summary.id);
        if (!current || !EDITABLE_STATES.has(current.state) || !current.rawMessageText.trim()) {
          continue;
        }

        const parsed = await parserService.parse(current.rawMessageText);
        const prefixInfo = domainConfigService.resolveSkuPrefix(
          parsed.name || current.rawMessageText,
        );
        const allocatedSkus = await skuService.allocateForDraft({
          draftId: current.id,
          operationId: current.operationId,
          correlationId: req.correlationId,
          prefix: parsed.skuPrefixHint || prefixInfo.prefix,
          minDigits: prefixInfo.minDigits,
          explicitParentSku: parsed.skuExplicit,
          forceCatalogRescan: firstScan,
          variations: parsed.variations.map((v) => ({
            attributeValue: v.attributeValue,
            attributes: v.attributes,
            skuSuffix: v.skuSuffix,
          })),
        });
        firstScan = false;

        const rebuilt = buildDraftFromParsedMessage({
          draftId: current.id,
          operationId: current.operationId,
          ingest: {
            event: 'messages.upsert',
            instance: 'reparse',
            messageId: current.whatsappMessageId ?? current.id,
            remoteJid: current.senderJid ?? 'operator@local',
            senderName: current.senderName ?? undefined,
            messageType: 'text',
            messageTimestamp: Math.floor(Date.now() / 1000),
            rawText: current.rawMessageText,
            media: current.media,
          },
          parsed,
          allocatedSkus,
          domainConfigService,
          defaultDepositId: current.depositId,
        });

        const nextDraft: ProductDraft = {
          ...rebuilt,
          depositId: current.depositId,
          categoryId: current.categoryId,
          createdAt: current.createdAt,
        };

        const saved = repos.drafts.updateWithOptimisticLock({
          draftId: current.id,
          expectedVersion: current.version,
          nextDraft,
          actorId,
          changes: [{ field: 'reparse', oldValue: current.sku, newValue: nextDraft.sku }],
        });

        if (saved.state !== current.state) {
          repos.operations.transitionState(current.operationId, saved.state, {
            reason: `Rascunho reprocessado por ${actorId}`,
          });
        }

        auditService.record({
          correlationId: req.correlationId,
          operationId: current.operationId,
          draftId: current.id,
          eventType: 'DRAFT_EDITED',
          actorType: 'operator',
          actorId,
          previousState: current.state,
          nextState: saved.state,
          summary: `Rascunho reprocessado (${saved.sku}, ${saved.variations.length} variações, estoque ${saved.productFormat === 'V' ? saved.variations.reduce((a, v) => a + v.quantity, 0) : saved.quantity})`,
        });

        const totalQty =
          saved.productFormat === 'V'
            ? saved.variations.reduce((a, v) => a + v.quantity, 0)
            : saved.quantity;
        results.push({
          id: saved.id,
          oldSku: current.sku,
          sku: saved.sku,
          name: saved.name,
          state: saved.state,
          variationCount: saved.variations.length,
          totalQuantity: totalQty,
        });
      }

      return reply.code(200).send({
        ok: true,
        reparsedCount: results.length,
        items: results,
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/drafts/:id/recalculate-sku',
    { preHandler: requireOperator },
    async (req, reply) => {
      const current = repos.drafts.getById(req.params.id);
      if (!current) {
        return sendError(
          reply,
          404,
          'DRAFT_NOT_FOUND',
          `Rascunho ${req.params.id} não encontrado.`,
          req.correlationId,
        );
      }

      if (!EDITABLE_STATES.has(current.state)) {
        return sendError(
          reply,
          409,
          'DRAFT_NOT_EDITABLE',
          `Rascunho em estado "${current.state}" não permite recálculo de SKU.`,
          req.correlationId,
        );
      }

      const bodyInput =
        req.body && Object.keys(req.body as object).length > 0
          ? RecalculateSkuRequestSchema.parse(req.body)
          : { expectedVersion: current.version, prefix: undefined, forceCatalogRescan: true };

      if (bodyInput.expectedVersion !== current.version) {
        return sendError(
          reply,
          409,
          'DRAFT_VERSION_CONFLICT',
          `Conflito de versão: esperado ${bodyInput.expectedVersion}, atual ${current.version}.`,
          req.correlationId,
        );
      }

      const targetPrefix =
        bodyInput.prefix ??
        (current.skuPrefix || domainConfigService.resolveSkuPrefix(current.name).prefix);

      const allocated = await skuService.allocateForDraft({
        draftId: current.id,
        operationId: current.operationId,
        correlationId: req.correlationId,
        prefix: targetPrefix,
        forceCatalogRescan: bodyInput.forceCatalogRescan,
        variations: current.variations.map((v) => ({
          attributeValue: v.attributeValue,
          attributes: v.attributes,
          skuSuffix: v.skuSuffix,
        })),
      });

      const nextVariations = current.variations.map((v, idx) => {
        const alloc = allocated.variationSkus[idx];
        return {
          ...v,
          sku: alloc ? alloc.sku : `${allocated.parentSku}${domainConfig.skuSeparator}${v.skuSuffix}`,
          skuSuffix: alloc ? alloc.skuSuffix : v.skuSuffix,
          skuOrigin: 'BLING_AUTO_SEQUENCE' as const,
        };
      });

      const candidate: ProductDraft = {
        ...current,
        sku: allocated.parentSku,
        skuPrefix: allocated.prefix,
        skuOrigin: 'BLING_AUTO_SEQUENCE',
        variations: nextVariations,
      };
      const validation = validateProductDraft(candidate, domainConfig);
      candidate.validationIssues = validation.issues;
      candidate.state = validation.hasBlockingIssues ? 'NEEDS_REVIEW' : 'DRAFT_READY';

      const actorId = req.operatorSession!.user.username;
      const saved = repos.drafts.updateWithOptimisticLock({
        draftId: current.id,
        expectedVersion: bodyInput.expectedVersion,
        nextDraft: candidate,
        actorId,
        changes: [{ field: 'sku', oldValue: current.sku, newValue: allocated.parentSku }],
      });

      if (saved.state !== current.state) {
        repos.operations.transitionState(current.operationId, saved.state, {
          reason: `SKUs recalculados por ${actorId}`,
        });
      }

      auditService.record({
        correlationId: req.correlationId,
        operationId: current.operationId,
        draftId: current.id,
        eventType: 'SKU_RECALCULATED',
        actorType: 'operator',
        actorId,
        previousState: current.state,
        nextState: saved.state,
        summary: `SKU recalculado de ${current.sku} para ${saved.sku}`,
        metadata: {
          oldSku: current.sku,
          newSku: saved.sku,
          variationSkus: saved.variations.map((v) => v.sku),
        },
      });

      return reply.code(200).send(saved);
    },
  );

  const approveHandler = async (
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const body = ApproveDraftRequestSchema.parse(req.body);
    const result = await publishSaga.approveAndPublish({
      draftId: req.params.id,
      expectedVersion: body.expectedVersion,
      expectedDraftHash: body.expectedDraftHash,
      depositId: body.depositId,
      notes: body.notes,
      actorId: req.operatorSession!.user.username,
      correlationId: req.correlationId,
    });
    return reply.code(200).send(result);
  };

  app.post<{ Params: { id: string } }>(
    '/api/v1/drafts/:id/approve',
    { preHandler: requireOperator },
    approveHandler,
  );
  app.post<{ Params: { id: string } }>(
    '/api/v1/drafts/:id/approve-and-send',
    { preHandler: requireOperator },
    approveHandler,
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/drafts/:id/cancel',
    { preHandler: requireOperator },
    async (req, reply) => {
      const body =
        req.body && Object.keys(req.body as object).length > 0
          ? CancelDraftRequestSchema.parse(req.body)
          : {};
      const current = repos.drafts.getById(req.params.id);
      if (!current) {
        return sendError(
          reply,
          404,
          'DRAFT_NOT_FOUND',
          `Rascunho ${req.params.id} não encontrado.`,
          req.correlationId,
        );
      }

      if (!canTransition(current.state, 'CANCELLED')) {
        return sendError(
          reply,
          409,
          'DRAFT_CANNOT_CANCEL',
          `Rascunho em estado "${current.state}" não pode ser cancelado.`,
          req.correlationId,
        );
      }

      if (body.expectedVersion !== undefined && body.expectedVersion !== current.version) {
        return sendError(
          reply,
          409,
          'DRAFT_VERSION_CONFLICT',
          `Conflito de versão: esperado ${body.expectedVersion}, atual ${current.version}.`,
          req.correlationId,
        );
      }

      const actorId = req.operatorSession!.user.username;
      // Safely releases ONLY temporary RESERVED SKUs — never committed ones!
      await skuService.releaseForDraft({
        draftId: current.id,
        operationId: current.operationId,
        correlationId: req.correlationId,
        actorId,
      });

      repos.operations.transitionState(current.operationId, 'CANCELLED', {
        reason: body.reason ?? `Cancelado por ${actorId}`,
      });
      const cancelled = repos.drafts.saveExecutionState({
        ...current,
        state: 'CANCELLED',
      });

      auditService.record({
        correlationId: req.correlationId,
        operationId: current.operationId,
        draftId: current.id,
        eventType: 'DRAFT_CANCELLED',
        actorType: 'operator',
        actorId,
        previousState: current.state,
        nextState: 'CANCELLED',
        summary: `Rascunho ${current.sku} cancelado por ${actorId}`,
        metadata: { reason: body.reason ?? null },
      });

      return reply.code(200).send(cancelled);
    },
  );

  // ===========================================================================
  // 5. Operations, Recovery & Audit API
  // ===========================================================================

  app.get('/api/v1/operations', { preHandler: requireOperator }, async (req, reply) => {
    const query = ListOperationsQuerySchema.parse(req.query);
    const { items, total } = repos.operations.list(query);
    return reply.code(200).send({
      items,
      total,
      page: query.page,
      pageSize: query.pageSize,
    });
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/operations/:id',
    { preHandler: requireOperator },
    async (req, reply) => {
      const operation = repos.operations.getById(req.params.id);
      if (!operation) {
        return sendError(
          reply,
          404,
          'OPERATION_NOT_FOUND',
          `Operação ${req.params.id} não encontrada.`,
          req.correlationId,
        );
      }
      const draft = repos.drafts.getByOperationId(operation.id);
      const stockReport = repos.operations.getStockReport(operation.id);
      const auditEvents = auditService.listByOperation(operation.id);

      return reply.code(200).send({
        operation,
        draft,
        stockReport,
        auditEvents,
      });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/operations/:id/audit',
    { preHandler: requireOperator },
    async (req, reply) => {
      const operation = repos.operations.getById(req.params.id);
      if (!operation) {
        return sendError(
          reply,
          404,
          'OPERATION_NOT_FOUND',
          `Operação ${req.params.id} não encontrada.`,
          req.correlationId,
        );
      }
      return reply.code(200).send({
        operationId: operation.id,
        items: auditService.listByOperation(operation.id),
      });
    },
  );

  const resumeHandler = async (
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const body =
      req.body && Object.keys(req.body as object).length > 0
        ? RetryOperationRequestSchema.parse(req.body)
        : {};
    const result = await publishSaga.resumeOperation({
      operationId: req.params.id,
      actorId: req.operatorSession!.user.username,
      correlationId: req.correlationId,
      reason: body.reason,
    });
    return reply.code(200).send(result);
  };

  app.post<{ Params: { id: string } }>(
    '/api/v1/operations/:id/retry',
    { preHandler: requireOperator },
    resumeHandler,
  );
  app.post<{ Params: { id: string } }>(
    '/api/v1/operations/:id/resume',
    { preHandler: requireOperator },
    resumeHandler,
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/operations/:id/reconcile',
    { preHandler: requireOperator },
    async (req, reply) => {
      const result = await publishSaga.reconcileOperation({
        operationId: req.params.id,
        actorId: req.operatorSession!.user.username,
        correlationId: req.correlationId,
      });
      return reply.code(200).send(result);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { depositId?: string } }>(
    '/api/v1/operations/:id/stock-check',
    { preHandler: requireOperator },
    async (req, reply) => {
      const depositId = req.query.depositId ? Number(req.query.depositId) : undefined;
      if (depositId !== undefined && (!Number.isInteger(depositId) || depositId <= 0)) {
        return sendError(
          reply,
          400,
          'INVALID_DEPOSIT_ID',
          'depositId deve ser um inteiro positivo.',
          req.correlationId,
        );
      }
      const result = await publishSaga.checkOperationStock({
        operationId: req.params.id,
        actorId: req.operatorSession!.user.username,
        correlationId: req.correlationId,
        depositId,
      });
      return reply.code(200).send(result);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/operations/:id/stock-adjust',
    { preHandler: requireOperator },
    async (req, reply) => {
      const body = StockAdjustRequestSchema.parse(req.body);
      const result = await publishSaga.adjustOperationStock({
        operationId: req.params.id,
        actorId: req.operatorSession!.user.username,
        correlationId: req.correlationId,
        depositId: body.depositId,
        items: body.items,
      });
      return reply.code(200).send(result);
    },
  );

  app.get('/api/v1/metrics', { preHandler: requireOperator }, async (_req, reply) => {
    return reply.code(200).send(metrics.snapshot());
  });

  app.get('/api/v1/catalog/parent-skus', { preHandler: requireOperator }, async (req, reply) => {
    const scan = await blingCatalog.listAllCatalogSkus(
      { correlationId: req.correlationId },
      { inspectVariationParents: false },
    );

    const items = scan.entries
      .filter((entry) => !entry.isVariation && entry.parentId === null)
      .map((entry) => ({
        id: entry.id,
        sku: entry.sku,
        name: entry.name,
        formato: entry.format,
        tipo: entry.type,
        situacao: entry.situation,
      }))
      .sort((a, b) => a.sku.localeCompare(b.sku, 'pt-BR', { numeric: true }));

    const prefixMap = new Map<
      string,
      { count: number; highestNumber: number | null; highestSku: string | null }
    >();

    for (const item of items) {
      const match = item.sku.trim().toUpperCase().match(/^([A-ZÀ-ÿ]+)[-_ ]?(\d+)$/i);
      const numericOnly = /^\d+$/.test(item.sku.trim());
      const prefix = match?.[1] ? match[1] : numericOnly ? 'NUMERIC' : 'OTHER';
      const num = match?.[2]
        ? Number.parseInt(match[2], 10)
        : numericOnly
          ? Number.parseInt(item.sku.trim(), 10)
          : null;

      const cur = prefixMap.get(prefix) ?? {
        count: 0,
        highestNumber: null,
        highestSku: null,
      };
      cur.count += 1;
      if (num !== null && (cur.highestNumber === null || num > cur.highestNumber)) {
        cur.highestNumber = num;
        cur.highestSku = item.sku;
      }
      prefixMap.set(prefix, cur);
    }

    const byPrefix = Array.from(prefixMap.entries())
      .map(([prefix, info]) => ({
        prefix,
        count: info.count,
        highestNumber: info.highestNumber,
        highestSku: info.highestSku,
      }))
      .sort((a, b) => b.count - a.count || a.prefix.localeCompare(b.prefix));

    return reply.code(200).send({
      scannedAt: scan.scannedAt,
      pagesFetched: scan.pagesFetched,
      totalParents: items.length,
      byPrefix,
      items,
    });
  });

  // ===========================================================================
  // 6. Bling OAuth2 & Deposits API
  // ===========================================================================

  app.get('/api/v1/oauth/bling/status', { preHandler: requireOperator }, async (_req, reply) => {
    const status = await blingOAuth.getStatus();
    return reply.code(200).send(status);
  });

  app.get('/api/v1/oauth/bling/authorize', { preHandler: requireOperator }, async (req, reply) => {
    const authData = await blingOAuth.buildAuthorizeUrl({
      actorId: req.operatorSession!.user.username,
      correlationId: req.correlationId,
    });
    return reply.code(200).send(authData);
  });

  const handleBlingOAuthCallback = async (
    query: { code?: string; state?: string; error?: string; error_description?: string },
    correlationId: string,
    reqLog: FastifyRequest['log'],
    reply: FastifyReply,
  ) => {
    const firstOrigin = env.WEB_ORIGIN.split(',')[0]?.trim().replace(/\/+$/, '');
    const webOrigin =
      firstOrigin && firstOrigin !== '*'
        ? firstOrigin
        : env.APP_BASE_URL.replace(/\/+$/, '');
    try {
      await blingOAuth.handleCallback(
        {
          code: query.code,
          state: query.state,
          error: query.error,
          errorDescription: query.error_description,
        },
        { correlationId },
      );
      return reply.redirect(`${webOrigin}/?oauth=connected`);
    } catch (err) {
      metrics.inc('authErrors');
      const reason = err instanceof BlingApiError ? err.blingType : 'oauth_callback_failed';
      reqLog.error({ err, correlationId, reason }, 'Bling OAuth callback failed');
      return reply.redirect(`${webOrigin}/?oauth=error&reason=${encodeURIComponent(reason)}`);
    }
  };

  app.get<{
    Querystring: { code?: string; state?: string; error?: string; error_description?: string };
  }>('/api/v1/oauth/bling/callback', async (req, reply) => {
    return handleBlingOAuthCallback(req.query, req.correlationId, req.log, reply);
  });

  app.get<{
    Querystring: { code?: string; state?: string; error?: string; error_description?: string };
  }>('/oauth/callback', async (req, reply) => {
    return handleBlingOAuthCallback(req.query, req.correlationId, req.log, reply);
  });

  app.get<{
    Querystring: { code?: string; state?: string; error?: string; error_description?: string };
  }>('/callback', async (req, reply) => {
    return handleBlingOAuthCallback(req.query, req.correlationId, req.log, reply);
  });

  app.post('/api/v1/oauth/bling/disconnect', { preHandler: requireOperator }, async (req, reply) => {
    await blingOAuth.revoke({}, { correlationId: req.correlationId });
    return reply.code(200).send({ ok: true });
  });

  app.get('/api/v1/deposits', { preHandler: requireOperator }, async (req, reply) => {
    const res = await blingCatalog.listDeposits({ correlationId: req.correlationId });
    return reply.code(200).send({
      items: res.deposits,
      defaultDepositId: res.defaultDeposit?.id ?? null,
    });
  });

  // ===========================================================================
  // 7. Static Frontend Serving (when apps/web/dist is built)
  // ===========================================================================

  const webDistDir = resolveWebDistDir(env);
  if (webDistDir) {
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api/')) {
        return sendError(
          reply,
          404,
          'ROUTE_NOT_FOUND',
          `Rota ${req.method} ${req.url} não encontrada.`,
          req.correlationId,
        );
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return reply.code(404).send();
      }

      const parsedUrl = new URL(req.url, 'http://localhost');
      const urlPath = parsedUrl.pathname || '/';
      const cbState = parsedUrl.searchParams.get('state') ?? undefined;
      const cbCode = parsedUrl.searchParams.get('code') ?? undefined;
      const cbError = parsedUrl.searchParams.get('error') ?? undefined;
      const cbErrorDesc = parsedUrl.searchParams.get('error_description') ?? undefined;
      if (urlPath === '/' && cbState && (cbCode || cbError)) {
        return handleBlingOAuthCallback(
          { code: cbCode, state: cbState, error: cbError, error_description: cbErrorDesc },
          req.correlationId,
          req.log,
          reply,
        );
      }

      const safeRelPath = path.normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, '');
      let targetFile = path.join(webDistDir, safeRelPath === '/' ? 'index.html' : safeRelPath);

      const resolvedTarget = path.resolve(targetFile);
      if (
        (resolvedTarget !== webDistDir && !resolvedTarget.startsWith(webDistDir + path.sep)) ||
        !fs.existsSync(resolvedTarget) ||
        fs.statSync(resolvedTarget).isDirectory()
      ) {
        targetFile = path.join(webDistDir, 'index.html');
      } else {
        targetFile = resolvedTarget;
      }

      const ext = path.extname(targetFile).toLowerCase();
      const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
      return reply.type(mime).send(fs.readFileSync(targetFile));
    });
  } else {
    app.setNotFoundHandler((req, reply) => {
      return sendError(
        reply,
        404,
        'ROUTE_NOT_FOUND',
        `Rota ${req.method} ${req.url} não encontrada.`,
        req.correlationId,
      );
    });
  }

  const services: AppServices = {
    env,
    domainConfigService,
    sqlite,
    repos,
    operationalStore,
    auditService,
    metrics,
    authService,
    parserService,
    blingOAuth,
    blingClient,
    blingCatalog,
    blingProducts,
    blingStock,
    skuService,
    publishSaga,
  };

  return {
    app,
    services,
    async close() {
      await app.close();
      if (ownsOperationalStore) {
        await operationalStore.close();
      }
      sqlite.close();
    },
  };
}
