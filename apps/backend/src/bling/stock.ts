import {
  BLING_RATE_LIMITS,
  BlingStockBalancesResponseSchema,
  BlingStockCreateRequestSchema,
  BlingStockCreateResponseSchema,
  StockConsistencyReportSchema,
  type BlingStockBalanceItem,
  type BlingStockCreateRequest,
  type StockConsistencyItem,
  type StockConsistencyReport,
  type StockSyncStatus,
} from '@byjoyce/shared';
import { BlingHttpClient } from './client.js';
import { sanitizeForAudit } from './crypto.js';
import {
  BlingApiError,
  NoopBlingAuditLogger,
  type BlingAuditLogger,
  type BlingConfig,
  type BlingRequestContext,
  type BlingStockItemExecutionDetail,
  type BlingStockSyncExecutionResult,
  type BlingStockSyncItemInput,
} from './types.js';

export interface BlingStockServiceDeps {
  client: BlingHttpClient;
  config: BlingConfig;
  auditLogger?: BlingAuditLogger;
  nowFn?: () => number;
}

export interface SyncAndVerifyStockInput {
  operationId: string;
  depositId: number;
  items: BlingStockSyncItemInput[];
  maxCorrectionAttempts?: number;
}

export interface DepositBalanceSnapshot {
  productId: number;
  codigo: string | null;
  saldoFisico: number;
  saldoVirtual: number;
}

const FLOAT_EPSILON = 1e-6;

function numbersEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= FLOAT_EPSILON;
}

/**
 * Manages post-creation stock synchronization, verification, and bounded safe auto-correction
 * against Bling API v3:
 * - Always uses `POST /estoques` with `operacao: 'B'` (Balanço = absolute balance) for idempotency
 * - NEVER relies on `PUT /estoques/{idEstoque}` (Bling does not allow changing quantity via PUT)
 * - Verifies actual balances via `GET /estoques/saldos/{idDeposito}` (chunked <= 100 IDs/request)
 * - Checks current balance BEFORE any retry after timeout (never repeats additive moves blindly)
 * - Detects concurrent external sales/reservations (`saldoVirtual != saldoFisico` or external drift)
 *   and immediately halts with `requiresManualIntervention: true`
 */
export class BlingStockService {
  private readonly client: BlingHttpClient;
  private readonly config: BlingConfig;
  private readonly auditLogger: BlingAuditLogger;
  private readonly nowFn: () => number;

  constructor(deps: BlingStockServiceDeps) {
    this.client = deps.client;
    this.config = deps.config;
    this.auditLogger = deps.auditLogger ?? new NoopBlingAuditLogger();
    this.nowFn = deps.nowFn ?? Date.now;
  }

  /**
   * Posts a single stock movement via `POST /estoques`.
   */
  public async postStockMovement(
    request: BlingStockCreateRequest,
    ctx: BlingRequestContext = {},
  ): Promise<number> {
    const validated = BlingStockCreateRequestSchema.parse(request);
    const raw = await this.client.post<unknown>('/estoques', validated, ctx);
    const parsed = BlingStockCreateResponseSchema.parse(raw);
    return parsed.data.id;
  }

  /**
   * Queries deposit-scoped stock balances via `GET /estoques/saldos/{idDeposito}`
   * chunked at <= 100 product IDs per request.
   */
  public async getBalancesForDeposit(
    depositId: number,
    productIds: number[],
    ctx: BlingRequestContext = {},
  ): Promise<Map<number, DepositBalanceSnapshot>> {
    const uniqueIds = Array.from(new Set(productIds.filter((id) => Number.isInteger(id) && id > 0)));
    const result = new Map<number, DepositBalanceSnapshot>();
    const chunkSize = BLING_RATE_LIMITS.MAX_IDS_PER_STOCK_BALANCE_QUERY;

    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const raw = await this.client.get<unknown>(
        `/estoques/saldos/${depositId}`,
        {
          'idsProdutos[]': chunk,
        },
        ctx,
      );
      const parsed = BlingStockBalancesResponseSchema.parse(raw);
      for (const entry of parsed.data) {
        result.set(entry.produto.id, {
          productId: entry.produto.id,
          codigo: entry.produto.codigo ?? null,
          saldoFisico: entry.saldoFisicoTotal,
          saldoVirtual: entry.saldoVirtualTotal,
        });
      }
    }

    return result;
  }

  /**
   * Queries stock balances across all deposits via `GET /estoques/saldos`
   * chunked at <= 100 product IDs per request.
   */
  public async getBalancesAllDeposits(
    productIds: number[],
    ctx: BlingRequestContext = {},
  ): Promise<BlingStockBalanceItem[]> {
    const uniqueIds = Array.from(new Set(productIds.filter((id) => Number.isInteger(id) && id > 0)));
    const allItems: BlingStockBalanceItem[] = [];
    const chunkSize = BLING_RATE_LIMITS.MAX_IDS_PER_STOCK_BALANCE_QUERY;

    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const raw = await this.client.get<unknown>(
        '/estoques/saldos',
        {
          'idsProdutos[]': chunk,
        },
        ctx,
      );
      const parsed = BlingStockBalancesResponseSchema.parse(raw);
      allItems.push(...parsed.data);
    }

    return allItems;
  }

  /**
   * Executes the full safe stock sync + verification + bounded auto-correction pipeline
   * for a set of newly created (or recovered) products/variations in a single deposit.
   */
  public async syncAndVerifyStock(
    input: SyncAndVerifyStockInput,
    ctx: BlingRequestContext = {},
  ): Promise<BlingStockSyncExecutionResult> {
    const { operationId, depositId, items } = input;
    const maxCorrectionAttempts =
      input.maxCorrectionAttempts ?? this.config.maxStockCorrectionAttempts;
    const correlationId = ctx.correlationId ?? `stock-sync-${this.nowFn()}`;
    const fullCtx: BlingRequestContext = {
      ...ctx,
      correlationId,
      operationId: ctx.operationId ?? operationId,
    };

    await this.auditLogger.log({
      eventType: 'BLING_STOCK_SYNC_STARTED',
      correlationId,
      operationId,
      draftId: fullCtx.draftId ?? null,
      summary: `Starting stock sync for ${items.length} item(s) in deposit ${depositId}.`,
      metadata: {
        depositId,
        skus: items.map((i) => ({ sku: i.sku, blingProductId: i.blingProductId, qty: i.expectedQuantity })),
      },
    });

    if (items.length === 0) {
      const emptyReport: StockConsistencyReport = StockConsistencyReportSchema.parse({
        operationId,
        depositId,
        items: [],
        allVerified: true,
        divergencesFound: 0,
        correctionsApplied: 0,
        requiresManualIntervention: false,
        checkedAt: new Date(this.nowFn()).toISOString(),
      });
      return { report: emptyReport, items: [] };
    }

    // Guard: ensure all items target the declared deposit
    for (const item of items) {
      if (item.depositId !== depositId) {
        throw new BlingApiError({
          httpStatus: 400,
          category: 'VALIDATION',
          blingType: 'DEPOSIT_MISMATCH',
          message: `Item ${item.sku} targets deposit ${item.depositId}, expected ${depositId}.`,
          description: 'All stock sync items in a batch must match the approved target deposit.',
          retryable: false,
          requiresReconciliation: false,
          endpoint: '/estoques',
          method: 'POST',
        });
      }
    }

    const productIds = items.map((i) => i.blingProductId);

    // 1. Pre-check existing balances in target deposit (safe against retries & external edits)
    const initialBalances = await this.getBalancesForDeposit(depositId, productIds, fullCtx);

    interface WorkingItem {
      input: BlingStockSyncItemInput;
      initialFisico: number | null;
      initialVirtual: number | null;
      actualFisico: number | null;
      actualVirtual: number | null;
      movementId: number | null;
      attempts: number;
      correctionAttempts: number;
      corrected: boolean;
      status: StockConsistencyItem['status'];
      stockSyncStatus: StockSyncStatus;
      requiresManualIntervention: boolean;
      reason: string | null;
      skipVerification: boolean;
    }

    const working: WorkingItem[] = items.map((item) => {
      const snap = initialBalances.get(item.blingProductId);
      return {
        input: item,
        initialFisico: snap ? snap.saldoFisico : null,
        initialVirtual: snap ? snap.saldoVirtual : null,
        actualFisico: snap ? snap.saldoFisico : null,
        actualVirtual: snap ? snap.saldoVirtual : null,
        movementId: null,
        attempts: 0,
        correctionAttempts: 0,
        corrected: false,
        status: 'MISMATCH',
        stockSyncStatus: 'PENDING',
        requiresManualIntervention: false,
        reason: null,
        skipVerification: false,
      };
    });

    // 2. Post initial absolute balance ('B') for each item that needs it
    for (const w of working) {
      const { sku, blingProductId, expectedQuantity } = w.input;

      // Detect active reservation / concurrent sale BEFORE touching stock
      if (
        w.initialFisico !== null &&
        w.initialVirtual !== null &&
        !numbersEqual(w.initialFisico, w.initialVirtual)
      ) {
        w.status = 'MISMATCH';
        w.stockSyncStatus = 'MISMATCH';
        w.requiresManualIntervention = true;
        w.reason = `Concurrent reservation/sale detected before sync (fisico=${w.initialFisico}, virtual=${w.initialVirtual}).`;
        w.skipVerification = true;
        await this.auditLogger.log({
          eventType: 'BLING_STOCK_MISMATCH',
          correlationId,
          operationId,
          draftId: fullCtx.draftId ?? null,
          summary: `Halted stock sync for ${sku}: concurrent reservation detected.`,
          metadata: {
            sku,
            blingProductId,
            depositId,
            fisico: w.initialFisico,
            virtual: w.initialVirtual,
          },
        });
        continue;
      }

      // Already at exact expected balance (e.g. from prior run or expected 0 on brand-new product)
      if (w.initialFisico !== null && numbersEqual(w.initialFisico, expectedQuantity)) {
        if (expectedQuantity === 0) {
          w.status = 'SKIPPED';
          w.stockSyncStatus = 'SKIPPED';
          w.skipVerification = true;
        } else {
          w.status = 'VERIFIED';
          w.stockSyncStatus = 'VERIFIED';
          w.skipVerification = true;
        }
        continue;
      }

      // Brand new item with expectedQuantity === 0 and no balance record yet
      if (w.initialFisico === null && expectedQuantity === 0) {
        w.status = 'SKIPPED';
        w.stockSyncStatus = 'SKIPPED';
        w.actualFisico = 0;
        w.actualVirtual = 0;
        w.skipVerification = true;
        continue;
      }

      // Execute POST /estoques with operacao: 'B' (Balanço — absolute balance, idempotent-safe)
      w.attempts += 1;
      try {
        w.movementId = await this.postStockMovement(
          {
            produto: { id: blingProductId, codigo: sku },
            deposito: { id: depositId },
            operacao: 'B',
            quantidade: expectedQuantity,
            ...(w.input.price !== undefined ? { preco: w.input.price } : {}),
            ...(w.input.costPrice !== undefined ? { custo: w.input.costPrice } : {}),
            observacoes:
              w.input.observations ?? `Cadastro inicial Byjoyce [op:${operationId}]`,
          },
          fullCtx,
        );
        w.stockSyncStatus = 'POSTED';
        await this.auditLogger.log({
          eventType: 'BLING_STOCK_POSTED',
          correlationId,
          operationId,
          draftId: fullCtx.draftId ?? null,
          summary: `Posted Bling stock balance B=${expectedQuantity} for ${sku} (movementId=${w.movementId}).`,
          metadata: {
            sku,
            blingProductId,
            depositId,
            operacao: 'B',
            quantidade: expectedQuantity,
            movementId: w.movementId,
          },
        });
      } catch (err) {
        await this.auditLogger.log({
          eventType: 'BLING_STOCK_POST_FAILED',
          correlationId,
          operationId,
          draftId: fullCtx.draftId ?? null,
          summary: `Stock post failed for ${sku}: ${err instanceof Error ? err.message : String(err)}`,
          metadata: sanitizeForAudit({
            sku,
            blingProductId,
            depositId,
            httpStatus: err instanceof BlingApiError ? err.httpStatus : undefined,
            blingType: err instanceof BlingApiError ? err.blingType : undefined,
            requiresReconciliation:
              err instanceof BlingApiError ? err.requiresReconciliation : false,
          }) as Record<string, unknown>,
        });

        // If timeout/5xx (ambiguous outcome), do NOT fail immediately — fall through to verification!
        if (err instanceof BlingApiError && err.requiresReconciliation) {
          w.reason = `Ambiguous POST /estoques error (${err.blingType}); verifying remote balance.`;
        } else {
          w.status = 'FAILED';
          w.stockSyncStatus = 'FAILED';
          w.requiresManualIntervention = true;
          w.reason = err instanceof Error ? err.message : String(err);
          w.skipVerification = true;
        }
      }
    }

    // 3. Verify all posted / ambiguous items via GET /estoques/saldos/{depositId}
    const itemsToVerify = working.filter((w) => !w.skipVerification);
    if (itemsToVerify.length > 0) {
      const postBalances = await this.getBalancesForDeposit(
        depositId,
        itemsToVerify.map((w) => w.input.blingProductId),
        fullCtx,
      );

      for (const w of itemsToVerify) {
        await this.verifyAndAutoCorrectItem(
          w,
          postBalances.get(w.input.blingProductId) ?? null,
          depositId,
          operationId,
          maxCorrectionAttempts,
          correlationId,
          fullCtx,
        );
      }
    }

    // 4. Build final structured report matching `@byjoyce/shared` StockConsistencyReportSchema
    const detailedItems: BlingStockItemExecutionDetail[] = working.map((w) => {
      const productId = w.input.parentBlingId ?? w.input.blingProductId;
      const variationId = w.input.parentBlingId ? w.input.blingProductId : null;

      const consistencyItem: StockConsistencyItem = {
        sku: w.input.sku,
        productId,
        variationId,
        depositId,
        expected: w.input.expectedQuantity,
        actual: w.actualFisico,
        corrected: w.corrected,
        attempts: w.attempts,
        status: w.status,
        error: w.reason,
      };

      return {
        sku: w.input.sku,
        blingProductId: w.input.blingProductId,
        parentBlingId: w.input.parentBlingId ?? null,
        draftVariationId: w.input.draftVariationId ?? null,
        depositId,
        expectedQuantity: w.input.expectedQuantity,
        initialObservedQuantity: w.initialFisico,
        actualQuantity: w.actualFisico,
        actualVirtualQuantity: w.actualVirtual,
        movementId: w.movementId,
        correctionAttempts: w.correctionAttempts,
        corrected: w.corrected,
        stockSyncStatus: w.stockSyncStatus,
        consistencyItem,
        requiresManualIntervention: w.requiresManualIntervention,
        reason: w.reason,
      };
    });

    const divergencesFound = detailedItems.filter(
      (i) => i.corrected || i.consistencyItem.status === 'MISMATCH' || i.consistencyItem.status === 'FAILED',
    ).length;
    const correctionsApplied = detailedItems.filter((i) => i.corrected).length;
    const requiresManualIntervention = detailedItems.some((i) => i.requiresManualIntervention);
    const allVerified = detailedItems.every(
      (i) =>
        i.consistencyItem.status === 'VERIFIED' ||
        i.consistencyItem.status === 'CORRECTED' ||
        i.consistencyItem.status === 'SKIPPED',
    );

    const report = StockConsistencyReportSchema.parse({
      operationId,
      depositId,
      items: detailedItems.map((d) => d.consistencyItem),
      allVerified,
      divergencesFound,
      correctionsApplied,
      requiresManualIntervention,
      checkedAt: new Date(this.nowFn()).toISOString(),
    });

    return { report, items: detailedItems };
  }

  private async verifyAndAutoCorrectItem(
    w: {
      input: BlingStockSyncItemInput;
      initialFisico: number | null;
      actualFisico: number | null;
      actualVirtual: number | null;
      movementId: number | null;
      attempts: number;
      correctionAttempts: number;
      corrected: boolean;
      status: StockConsistencyItem['status'];
      stockSyncStatus: StockSyncStatus;
      requiresManualIntervention: boolean;
      reason: string | null;
    },
    firstSnapshot: DepositBalanceSnapshot | null,
    depositId: number,
    operationId: string,
    maxCorrectionAttempts: number,
    correlationId: string,
    ctx: BlingRequestContext,
  ): Promise<void> {
    const { sku, blingProductId, expectedQuantity } = w.input;
    let currentSnap = firstSnapshot;
    let previousObservedFisico: number | null = firstSnapshot ? firstSnapshot.saldoFisico : null;

    w.actualFisico = currentSnap ? currentSnap.saldoFisico : null;
    w.actualVirtual = currentSnap ? currentSnap.saldoVirtual : null;

    // Check immediate concurrent sale / reservation
    if (currentSnap && !numbersEqual(currentSnap.saldoFisico, currentSnap.saldoVirtual)) {
      w.status = 'MISMATCH';
      w.stockSyncStatus = 'MISMATCH';
      w.requiresManualIntervention = true;
      w.reason = `Concurrent reservation/sale detected after sync (fisico=${currentSnap.saldoFisico}, virtual=${currentSnap.saldoVirtual}).`;
      await this.auditLogger.log({
        eventType: 'BLING_STOCK_MISMATCH',
        correlationId,
        operationId,
        draftId: ctx.draftId ?? null,
        summary: `Stock mismatch for ${sku}: concurrent sale/reservation detected.`,
        metadata: {
          sku,
          blingProductId,
          depositId,
          expected: expectedQuantity,
          fisico: currentSnap.saldoFisico,
          virtual: currentSnap.saldoVirtual,
        },
      });
      return;
    }

    // Already matches expected!
    if (currentSnap && numbersEqual(currentSnap.saldoFisico, expectedQuantity)) {
      w.status = 'VERIFIED';
      w.stockSyncStatus = 'VERIFIED';
      w.reason = null;
      await this.auditLogger.log({
        eventType: 'BLING_STOCK_VERIFIED',
        correlationId,
        operationId,
        draftId: ctx.draftId ?? null,
        summary: `Verified Bling stock for ${sku}: actual=${currentSnap.saldoFisico} == expected=${expectedQuantity}.`,
        metadata: {
          sku,
          blingProductId,
          depositId,
          expected: expectedQuantity,
          actual: currentSnap.saldoFisico,
        },
      });
      return;
    }

    // Divergence detected -> log mismatch and attempt bounded safe 'B' correction
    await this.auditLogger.log({
      eventType: 'BLING_STOCK_MISMATCH',
      correlationId,
      operationId,
      draftId: ctx.draftId ?? null,
      summary: `Stock divergence detected for ${sku}: expected=${expectedQuantity}, actual=${w.actualFisico ?? 'null'}.`,
      metadata: {
        sku,
        blingProductId,
        depositId,
        expected: expectedQuantity,
        actual: w.actualFisico,
      },
    });

    while (w.correctionAttempts < maxCorrectionAttempts) {
      w.correctionAttempts += 1;
      w.attempts += 1;

      try {
        w.movementId = await this.postStockMovement(
          {
            produto: { id: blingProductId, codigo: sku },
            deposito: { id: depositId },
            operacao: 'B',
            quantidade: expectedQuantity,
            ...(w.input.price !== undefined ? { preco: w.input.price } : {}),
            ...(w.input.costPrice !== undefined ? { custo: w.input.costPrice } : {}),
            observacoes: `Correcao automatica segura Byjoyce [op:${operationId}, tentativa:${w.correctionAttempts}]`,
          },
          ctx,
        );
      } catch (err) {
        if (!(err instanceof BlingApiError && err.requiresReconciliation)) {
          w.status = 'FAILED';
          w.stockSyncStatus = 'FAILED';
          w.requiresManualIntervention = true;
          w.reason = `Auto-correction failed: ${err instanceof Error ? err.message : String(err)}`;
          return;
        }
      }

      const recheckMap = await this.getBalancesForDeposit(depositId, [blingProductId], ctx);
      currentSnap = recheckMap.get(blingProductId) ?? null;
      w.actualFisico = currentSnap ? currentSnap.saldoFisico : null;
      w.actualVirtual = currentSnap ? currentSnap.saldoVirtual : null;

      if (currentSnap && !numbersEqual(currentSnap.saldoFisico, currentSnap.saldoVirtual)) {
        w.status = 'MISMATCH';
        w.stockSyncStatus = 'MISMATCH';
        w.requiresManualIntervention = true;
        w.reason = `Concurrent reservation/sale detected during correction (fisico=${currentSnap.saldoFisico}, virtual=${currentSnap.saldoVirtual}).`;
        return;
      }

      if (currentSnap && numbersEqual(currentSnap.saldoFisico, expectedQuantity)) {
        w.corrected = true;
        w.status = 'CORRECTED';
        w.stockSyncStatus = 'VERIFIED';
        w.reason = null;
        await this.auditLogger.log({
          eventType: 'BLING_STOCK_VERIFIED',
          correlationId,
          operationId,
          draftId: ctx.draftId ?? null,
          summary: `Stock divergence for ${sku} safely auto-corrected to ${expectedQuantity} (attempts=${w.correctionAttempts}).`,
          metadata: {
            sku,
            blingProductId,
            depositId,
            expected: expectedQuantity,
            actual: currentSnap.saldoFisico,
            corrected: true,
            correctionAttempts: w.correctionAttempts,
          },
        });
        return;
      }

      // Detect unexpected external concurrent movement:
      // If after applying absolute balance B=expected, actual moved to a NEW unexpected value
      // different from both expected and the previously observed balance, stop immediately!
      if (
        currentSnap &&
        previousObservedFisico !== null &&
        !numbersEqual(currentSnap.saldoFisico, previousObservedFisico) &&
        !numbersEqual(currentSnap.saldoFisico, expectedQuantity)
      ) {
        w.status = 'MISMATCH';
        w.stockSyncStatus = 'MISMATCH';
        w.requiresManualIntervention = true;
        w.reason = `Unexpected external concurrent stock movement detected (prev=${previousObservedFisico}, now=${currentSnap.saldoFisico}, expected=${expectedQuantity}). Halting auto-correction.`;
        await this.auditLogger.log({
          eventType: 'BLING_STOCK_MISMATCH',
          correlationId,
          operationId,
          draftId: ctx.draftId ?? null,
          summary: `Halted auto-correction for ${sku}: external concurrent movement detected.`,
          metadata: {
            sku,
            blingProductId,
            depositId,
            previousObserved: previousObservedFisico,
            currentObserved: currentSnap.saldoFisico,
            expected: expectedQuantity,
          },
        });
        return;
      }

      previousObservedFisico = currentSnap ? currentSnap.saldoFisico : previousObservedFisico;
    }

    // Exhausted bounded correction attempts without convergence
    w.status = 'MISMATCH';
    w.stockSyncStatus = 'MISMATCH';
    w.requiresManualIntervention = true;
    w.reason = `Stock remained divergent after ${w.correctionAttempts} correction attempt(s) (expected=${expectedQuantity}, actual=${w.actualFisico ?? 'null'}).`;
  }
}
