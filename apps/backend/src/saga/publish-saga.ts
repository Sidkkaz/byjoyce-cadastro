import {
  APPROVABLE_STATES,
  RECOVERABLE_STATES,
  type ApproveDraftResponse,
  type DomainConfig,
  type OperationRecord,
  type OperationState,
  type ProductDraft,
  type ReconcileOperationResponse,
  type StockAdjustItemInput,
  type StockAdjustItemResult,
  type StockAdjustResponse,
  type StockCheckResponse,
  type StockConsistencyItem,
  type StockConsistencyReport,
  type ValidationIssue,
} from '@byjoyce/shared';
import type { AuditService } from '../audit/audit-service.js';
import type { MetricsCollector } from '../audit/metrics.js';
import {
  BlingApiError,
  type BlingCatalogService,
  type BlingOAuthService,
  type BlingProductService,
  type BlingStockService,
  type BlingStockSyncItemInput,
} from '../bling/index.js';
import { computeDraftHash, validateProductDraft } from '../config/index.js';
import type { SkuSequenceService } from '../sku/sku-sequence.js';
import {
  LockAcquisitionTimeoutError,
  type OperationalStore,
  type StorageRepositories,
} from '../storage/index.js';

export class SagaHttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly details?: unknown;

  constructor(params: {
    statusCode: number;
    code: string;
    message: string;
    retryable?: boolean;
    details?: unknown;
  }) {
    super(params.message);
    this.name = 'SagaHttpError';
    this.statusCode = params.statusCode;
    this.code = params.code;
    this.retryable = params.retryable ?? false;
    this.details = params.details;
  }
}

export interface PublishSagaDeps {
  repos: StorageRepositories;
  operationalStore: OperationalStore;
  auditService: AuditService;
  metrics: MetricsCollector;
  domainConfig: DomainConfig;
  skuService: SkuSequenceService;
  blingOAuth: BlingOAuthService;
  blingCatalog: BlingCatalogService;
  blingProducts: BlingProductService;
  blingStock: BlingStockService;
  defaultDepositId: number | null;
}

export interface ApproveAndPublishParams {
  draftId: string;
  expectedVersion: number;
  expectedDraftHash?: string;
  depositId?: number;
  notes?: string;
  actorId: string;
  correlationId: string;
}

const INTERRUPTED_COMMIT_STATES = new Set<OperationState>([
  'APPROVED',
  'COMMITTING',
  'PRODUCTS_CREATED',
  'STOCK_SYNCING',
  'STOCK_VERIFYING',
]);

export class PublishSagaService {
  constructor(private readonly deps: PublishSagaDeps) {}

  public async approveAndPublish(params: ApproveAndPublishParams): Promise<ApproveDraftResponse> {
    const startTime = performance.now();
    const initialDraft = this.deps.repos.drafts.getById(params.draftId);
    if (!initialDraft) {
      throw new SagaHttpError({
        statusCode: 404,
        code: 'DRAFT_NOT_FOUND',
        message: `Rascunho ${params.draftId} não encontrado.`,
      });
    }

    const lockKey = `lock:op:commit:${initialDraft.operationId}`;
    try {
      return await this.deps.operationalStore.withLock(
        lockKey,
        60_000,
        async () => {
          let draft = this.deps.repos.drafts.getById(params.draftId);
          if (!draft) {
            throw new SagaHttpError({
              statusCode: 404,
              code: 'DRAFT_NOT_FOUND',
              message: `Rascunho ${params.draftId} não encontrado.`,
            });
          }

          let operation = this.deps.repos.operations.getById(draft.operationId);
          if (!operation) {
            throw new SagaHttpError({
              statusCode: 404,
              code: 'OPERATION_NOT_FOUND',
              message: `Operação ${draft.operationId} não encontrada.`,
            });
          }

          // 1. State check (blocks re-approving COMMITTING / COMPLETED / CANCELLED)
          if (!APPROVABLE_STATES.has(draft.state)) {
            throw new SagaHttpError({
              statusCode: 409,
              code: 'INVALID_DRAFT_STATE',
              message: `Rascunho está em estado "${draft.state}" e não pode ser aprovado.`,
              details: { state: draft.state },
            });
          }

          // 2. Optimistic locking: version & draftHash check (detects edits after review/approval)
          if (draft.version !== params.expectedVersion) {
            throw new SagaHttpError({
              statusCode: 409,
              code: 'DRAFT_VERSION_CONFLICT',
              message: `Rascunho foi alterado (versão esperada ${params.expectedVersion}, atual ${draft.version}). Recarregue e revise antes de aprovar.`,
              details: { expectedVersion: params.expectedVersion, currentVersion: draft.version },
            });
          }

          const computedHash = computeDraftHash(draft);
          if (draft.draftHash && draft.draftHash !== computedHash) {
            throw new SagaHttpError({
              statusCode: 409,
              code: 'DRAFT_HASH_MISMATCH',
              message: 'Integridade do rascunho divergiu desde a última revisão; recarregue antes de aprovar.',
            });
          }
          if (params.expectedDraftHash && params.expectedDraftHash !== computedHash) {
            throw new SagaHttpError({
              statusCode: 409,
              code: 'DRAFT_MODIFIED_AFTER_APPROVAL',
              message: 'O rascunho foi modificado após a revisão (draftHash divergente).',
              details: { expectedDraftHash: params.expectedDraftHash, currentDraftHash: computedHash },
            });
          }

          // 3. Re-validate draft thoroughly before commit (blocks missing fiscal/required/invalid price/negative stock/dup SKUs)
          const validation = validateProductDraft(draft, this.deps.domainConfig);
          if (validation.hasBlockingIssues) {
            draft = this.deps.repos.drafts.saveExecutionState({
              ...draft,
              validationIssues: validation.issues,
            });
            throw new SagaHttpError({
              statusCode: 422,
              code: 'DRAFT_VALIDATION_FAILED',
              message: 'Rascunho possui erros bloqueantes e não pode ser publicado no Bling.',
              details: {
                blockingIssues: validation.issues.filter((i) => i.blocking),
                issues: validation.issues,
              },
            });
          }

          // 4. Verify Bling OAuth connection before locking state into APPROVED
          const oauthStatus = await this.deps.blingOAuth.getStatus();
          if (!oauthStatus.connected || oauthStatus.connectionState !== 'CONNECTED') {
            this.deps.metrics.inc('authErrors');
            throw new SagaHttpError({
              statusCode: 409,
              code: 'BLING_OAUTH_NOT_CONNECTED',
              message:
                oauthStatus.connectionState === 'NEEDS_REAUTH'
                  ? 'Conexão Bling OAuth expirou e requer reautorização manual.'
                  : 'Conexão Bling OAuth não está configurada.',
              details: { connectionState: oauthStatus.connectionState },
            });
          }

          // 5. Transition to APPROVED (locks draft against concurrent edits!)
          const approvedAt = new Date().toISOString();
          const depositIdOverride = params.depositId ?? draft.depositId;
          const approvedDraft: ProductDraft = {
            ...draft,
            state: 'APPROVED',
            depositId: depositIdOverride,
            approvedBy: params.actorId,
            approvedAt,
            validationIssues: validation.issues,
            draftHash: computedHash,
          };

          const approvedTransition = this.transitionBoth(
            operation.id,
            approvedDraft,
            'APPROVED',
            {
              correlationId: params.correlationId,
              actorType: 'operator',
              actorId: params.actorId,
              summary: `Rascunho ${draft.sku} aprovado por ${params.actorId}`,
              eventType: 'DRAFT_APPROVED',
              metadata: {
                version: draft.version,
                draftHash: computedHash,
                depositId: depositIdOverride,
                notes: params.notes ?? null,
              },
            },
          );
          draft = approvedTransition.draft;
          operation = approvedTransition.operation;
          this.deps.metrics.inc('approvals');

          // 6. Execute commit saga pipeline
          const result = await this.executeCommitPipeline({
            operation,
            draft,
            actorId: params.actorId,
            correlationId: params.correlationId,
          });

          this.deps.metrics.observeDuration(performance.now() - startTime);
          return result;
        },
        { waitTimeoutMs: 1000, retryDelayMs: 50 },
      );
    } catch (err) {
      if (err instanceof LockAcquisitionTimeoutError) {
        throw new SagaHttpError({
          statusCode: 409,
          code: 'OPERATION_IN_PROGRESS',
          message: 'Já existe um commit em andamento para esta operação.',
          retryable: true,
        });
      }
      throw err;
    }
  }

  /**
   * Resumes a FAILED, PARTIAL_SUCCESS, NEEDS_MANUAL_INTERVENTION, or mid-flight crashed operation
   * without duplicating any already-created product, variation, or verified stock movement.
   */
  public async resumeOperation(params: {
    operationId: string;
    actorId: string;
    correlationId: string;
    reason?: string;
  }): Promise<ApproveDraftResponse> {
    const startTime = performance.now();
    const lockKey = `lock:op:commit:${params.operationId}`;

    try {
      return await this.deps.operationalStore.withLock(
        lockKey,
        60_000,
        async () => {
          const operation = this.deps.repos.operations.getById(params.operationId);
          if (!operation) {
            throw new SagaHttpError({
              statusCode: 404,
              code: 'OPERATION_NOT_FOUND',
              message: `Operação ${params.operationId} não encontrada.`,
            });
          }

          if (operation.state === 'COMPLETED') {
            const draft = this.deps.repos.drafts.getByOperationId(operation.id);
            if (!draft) {
              throw new SagaHttpError({
                statusCode: 404,
                code: 'DRAFT_NOT_FOUND',
                message: `Rascunho da operação ${operation.id} não encontrado.`,
              });
            }
            return {
              ok: true,
              operationId: operation.id,
              draftId: draft.id,
              state: operation.state,
              blingParentProductId: operation.blingParentProductId,
              correlationId: params.correlationId,
              draft,
              stockReport: this.deps.repos.operations.getStockReport(operation.id),
            };
          }

          if (
            !RECOVERABLE_STATES.has(operation.state) &&
            !INTERRUPTED_COMMIT_STATES.has(operation.state)
          ) {
            throw new SagaHttpError({
              statusCode: 409,
              code: 'OPERATION_NOT_RECOVERABLE',
              message: `Operação está em estado "${operation.state}" e não pode ser retomada.`,
              details: { state: operation.state },
            });
          }

          const draft = this.deps.repos.drafts.getByOperationId(operation.id);
          if (!draft) {
            throw new SagaHttpError({
              statusCode: 404,
              code: 'DRAFT_NOT_FOUND',
              message: `Rascunho da operação ${operation.id} não encontrado.`,
            });
          }

          // Re-verify draft integrity hash if approved
          if (draft.draftHash && draft.draftHash !== computeDraftHash(draft)) {
            throw new SagaHttpError({
              statusCode: 409,
              code: 'DRAFT_MODIFIED_AFTER_APPROVAL',
              message: 'Rascunho sofreu alteração após aprovação; retomada bloqueada.',
            });
          }

          // Verify OAuth connected
          const oauthStatus = await this.deps.blingOAuth.getStatus();
          if (!oauthStatus.connected || oauthStatus.connectionState !== 'CONNECTED') {
            this.deps.metrics.inc('authErrors');
            throw new SagaHttpError({
              statusCode: 409,
              code: 'BLING_OAUTH_NOT_CONNECTED',
              message: 'Conexão Bling OAuth não está ativa para retomar a operação.',
            });
          }

          this.deps.auditService.record({
            correlationId: params.correlationId,
            operationId: operation.id,
            draftId: draft.id,
            eventType: 'OPERATION_RETRIED',
            actorType: 'operator',
            actorId: params.actorId,
            previousState: operation.state,
            nextState: operation.state,
            summary: `Retomada segura da operação ${operation.id} a partir do estado ${operation.state}`,
            metadata: {
              reason: params.reason ?? null,
              blingParentProductId: draft.blingParentProductId,
            },
          });

          const result = await this.executeCommitPipeline({
            operation,
            draft,
            actorId: params.actorId,
            correlationId: params.correlationId,
            isResume: true,
          });

          this.deps.metrics.observeDuration(performance.now() - startTime);
          return result;
        },
        { waitTimeoutMs: 1000, retryDelayMs: 50 },
      );
    } catch (err) {
      if (err instanceof LockAcquisitionTimeoutError) {
        throw new SagaHttpError({
          statusCode: 409,
          code: 'OPERATION_IN_PROGRESS',
          message: 'Já existe uma execução ativa para esta operação.',
          retryable: true,
        });
      }
      throw err;
    }
  }

  /**
   * Queries authoritative remote state in Bling (products, variations, and stock balances)
   * and reconciles local operation + draft records without performing blind writes.
   */
  public async reconcileOperation(params: {
    operationId: string;
    actorId: string;
    correlationId: string;
  }): Promise<ReconcileOperationResponse> {
    const lockKey = `lock:op:commit:${params.operationId}`;
    return this.deps.operationalStore.withLock(lockKey, 30_000, async () => {
      let operation = this.deps.repos.operations.getById(params.operationId);
      if (!operation) {
        throw new SagaHttpError({
          statusCode: 404,
          code: 'OPERATION_NOT_FOUND',
          message: `Operação ${params.operationId} não encontrada.`,
        });
      }

      const previousState = operation.state;
      const loadedDraft = this.deps.repos.drafts.getByOperationId(operation.id);
      if (!loadedDraft) {
        throw new SagaHttpError({
          statusCode: 404,
          code: 'DRAFT_NOT_FOUND',
          message: `Rascunho da operação ${operation.id} não encontrado.`,
        });
      }
      let draft: ProductDraft = loadedDraft;

      const findings: string[] = [];
      const ctx = {
        correlationId: params.correlationId,
        operationId: operation.id,
        draftId: draft.id,
      };

      // 1. Check parent product in Bling
      let parentId = draft.blingParentProductId ?? operation.blingParentProductId;
      if (parentId === null) {
        const found = await this.deps.blingCatalog.findBySkus([draft.sku], ctx);
        const match = found.find(
          (item) => (item.codigo ?? '').trim().toUpperCase() === draft.sku.trim().toUpperCase(),
        );
        if (match) {
          parentId = match.id;
          draft = this.deps.repos.drafts.saveExecutionState({
            ...draft,
            blingParentProductId: parentId,
          });
          this.deps.repos.operations.updateBlingParentProductId(operation.id, parentId);
          await this.deps.skuService.markCommittedAndInvalidateCache(draft.id);
          findings.push(`Produto pai ${draft.sku} encontrado no Bling (ID ${parentId}).`);
        } else {
          findings.push(`Produto pai ${draft.sku} ainda não existe no Bling.`);
        }
      } else {
        findings.push(`Produto pai ${draft.sku} já vinculado ao Bling ID ${parentId}.`);
      }

      // 2. If parent exists and has variations, reconcile variation IDs
      let allProductsPresent = parentId !== null;
      if (parentId !== null && draft.productFormat === 'V') {
        const detail = await this.deps.blingCatalog.getProductWithVariations(parentId, ctx);
        const remoteBySku = new Map<string, number>();
        for (const v of detail.variacoes ?? []) {
          const code = (v.codigo ?? '').trim().toUpperCase();
          if (code) remoteBySku.set(code, v.id);
        }

        const updatedVariations = draft.variations.map((v) => {
          const remoteId = remoteBySku.get(v.sku.trim().toUpperCase());
          if (remoteId !== undefined) {
            return { ...v, blingProductId: remoteId };
          }
          return v;
        });

        draft = this.deps.repos.drafts.saveExecutionState({
          ...draft,
          variations: updatedVariations,
        });

        const missingVars = updatedVariations.filter((v) => v.blingProductId === null);
        if (missingVars.length > 0) {
          allProductsPresent = false;
          findings.push(
            `${missingVars.length} variação(ões) ausente(s) no Bling: ${missingVars.map((v) => v.sku).join(', ')}.`,
          );
        } else {
          findings.push(`Todas as ${updatedVariations.length} variações confirmadas no Bling.`);
        }
      }

      // 3. If all products exist, reconcile stock balances
      let allStockVerified = false;
      if (allProductsPresent && parentId !== null) {
        const depositId = await this.resolveDepositId(draft, ctx);
        if (depositId !== null) {
          const targets =
            draft.productFormat === 'S'
              ? [{ sku: draft.sku, blingId: parentId, expected: draft.quantity, varId: null as string | null }]
              : draft.variations.map((v) => ({
                  sku: v.sku,
                  blingId: v.blingProductId!,
                  expected: v.quantity,
                  varId: v.id,
                }));

          const balances = await this.deps.blingStock.getBalancesForDeposit(
            depositId,
            targets.map((t) => t.blingId),
            ctx,
          );

          let allMatch = true;
          if (draft.productFormat === 'S') {
            const snap = balances.get(parentId);
            const actual = snap ? snap.saldoFisico : 0;
            const match = actual === draft.quantity && (!snap || snap.saldoFisico === snap.saldoVirtual);
            if (match) {
              draft = this.deps.repos.drafts.saveExecutionState({
                ...draft,
                simpleStockStatus: draft.quantity === 0 ? 'SKIPPED' : 'VERIFIED',
                simpleStockVerifiedQuantity: actual,
                simpleStockError: null,
              });
              findings.push(`Estoque simples ${draft.sku} conferido: ${actual}/${draft.quantity}.`);
            } else {
              allMatch = false;
              draft = this.deps.repos.drafts.saveExecutionState({
                ...draft,
                simpleStockStatus: 'MISMATCH',
                simpleStockVerifiedQuantity: actual,
                simpleStockError: `Esperado ${draft.quantity}, encontrado ${actual}`,
              });
              findings.push(`Divergência de estoque em ${draft.sku}: esperado ${draft.quantity}, real ${actual}.`);
            }
          } else {
            const updatedVars = draft.variations.map((v) => {
              const snap = balances.get(v.blingProductId!);
              const actual = snap ? snap.saldoFisico : 0;
              const match = actual === v.quantity && (!snap || snap.saldoFisico === snap.saldoVirtual);
              if (match) {
                findings.push(`Estoque variação ${v.sku} conferido: ${actual}/${v.quantity}.`);
                return {
                  ...v,
                  stockStatus: (v.quantity === 0 ? 'SKIPPED' : 'VERIFIED') as typeof v.stockStatus,
                  stockVerifiedQuantity: actual,
                  stockError: null,
                };
              }
              allMatch = false;
              findings.push(`Divergência em ${v.sku}: esperado ${v.quantity}, real ${actual}.`);
              return {
                ...v,
                stockStatus: 'MISMATCH' as typeof v.stockStatus,
                stockVerifiedQuantity: actual,
                stockError: `Esperado ${v.quantity}, encontrado ${actual}`,
              };
            });
            draft = this.deps.repos.drafts.saveExecutionState({
              ...draft,
              variations: updatedVars,
            });
          }
          allStockVerified = allMatch;
        } else {
          findings.push('Nenhum depósito ativo encontrado no Bling para conferir saldos.');
        }
      }

      // 4. Decide next state safely within FSM
      let nextState: OperationState = operation.state;
      if (allProductsPresent && allStockVerified && operation.state !== 'COMPLETED') {
        nextState = 'COMPLETED';
      } else if (allProductsPresent && !allStockVerified && operation.state === 'FAILED') {
        nextState = 'PARTIAL_SUCCESS';
      } else if (parentId !== null && !allProductsPresent && operation.state === 'FAILED') {
        nextState = 'PARTIAL_SUCCESS';
      }

      if (nextState !== operation.state) {
        try {
          const transitioned = this.transitionBoth(operation.id, draft, nextState, {
            correlationId: params.correlationId,
            actorType: 'operator',
            actorId: params.actorId,
            summary: `Reconciliação atualizou estado de ${operation.state} para ${nextState}`,
            eventType: 'OPERATION_RECONCILED',
            metadata: { findings },
            errorCode: nextState === 'COMPLETED' ? null : undefined,
            errorMessage: nextState === 'COMPLETED' ? null : undefined,
          });
          operation = transitioned.operation;
          draft = transitioned.draft;
        } catch {
          // If direct transition isn't valid (e.g. FAILED -> COMPLETED), route via STOCK_VERIFYING or record audit
          this.deps.auditService.record({
            correlationId: params.correlationId,
            operationId: operation.id,
            draftId: draft.id,
            eventType: 'OPERATION_RECONCILED',
            actorType: 'operator',
            actorId: params.actorId,
            previousState: operation.state,
            nextState: operation.state,
            summary: `Reconciliação concluída no estado ${operation.state}`,
            metadata: { findings },
          });
        }
      } else {
        this.deps.auditService.record({
          correlationId: params.correlationId,
          operationId: operation.id,
          draftId: draft.id,
          eventType: 'OPERATION_RECONCILED',
          actorType: 'operator',
          actorId: params.actorId,
          previousState: operation.state,
          nextState: operation.state,
          summary: `Reconciliação executada (${findings.length} achado(s))`,
          metadata: { findings },
        });
      }

      return {
        ok: true,
        operationId: operation.id,
        previousState,
        nextState: operation.state,
        findings,
        operation,
        draft,
      };
    });
  }

  /**
   * Executes a live `GET /estoques/saldos/{depositId}` against Bling for all
   * created products/variations of an operation, updates draft & stockReport in SQLite,
   * and records an audit event.
   */
  public async checkOperationStock(params: {
    operationId: string;
    actorId: string;
    correlationId: string;
    depositId?: number;
  }): Promise<StockCheckResponse> {
    const lockKey = `lock:op:commit:${params.operationId}`;
    return this.deps.operationalStore.withLock(lockKey, 30_000, async () => {
      let { operation, draft, parentId, depositId, ctx } =
        await this.loadOperationAndDepositForStock(
          params.operationId,
          params.correlationId,
          params.depositId,
        );

      const { updatedDraft, report } = await this.refreshStockFromBling({
        operation,
        draft,
        parentId,
        depositId,
        ctx,
      });
      draft = updatedDraft;

      const completed = this.tryCompleteOperationIfVerified({
        operation,
        draft,
        report,
        actorId: params.actorId,
        correlationId: params.correlationId,
        summary: `Operação ${operation.id} concluída após conferência manual de estoque.`,
      });
      operation = completed.operation;
      draft = completed.draft;

      this.deps.auditService.record({
        correlationId: params.correlationId,
        operationId: operation.id,
        draftId: draft.id,
        eventType: 'BLING_STOCK_VERIFIED',
        actorType: 'operator',
        actorId: params.actorId,
        previousState: operation.state,
        nextState: operation.state,
        summary: `Conferência manual de estoque (GET) em ${report.items.length} item(ns): ${report.divergencesFound} divergência(s).`,
        metadata: {
          depositId,
          allVerified: report.allVerified,
          divergencesFound: report.divergencesFound,
        },
      });

      return {
        ok: true,
        operationId: operation.id,
        depositId,
        checkedAt: report.checkedAt,
        allVerified: report.allVerified,
        divergencesFound: report.divergencesFound,
        stockReport: report,
        draft,
        operation,
      };
    });
  }

  /**
   * Executes manual stock adjustments (`POST /estoques` with `operacao`: 'E' | 'S' | 'B')
   * for selected SKUs of an operation, then runs `GET /estoques/saldos/{depositId}`
   * to confirm the updated balances in Bling.
   */
  public async adjustOperationStock(params: {
    operationId: string;
    actorId: string;
    correlationId: string;
    depositId?: number;
    items: StockAdjustItemInput[];
  }): Promise<StockAdjustResponse> {
    const lockKey = `lock:op:commit:${params.operationId}`;
    return this.deps.operationalStore.withLock(lockKey, 60_000, async () => {
      let { operation, draft, parentId, depositId, ctx } =
        await this.loadOperationAndDepositForStock(
          params.operationId,
          params.correlationId,
          params.depositId,
        );

      // Validate every target belongs to this operation's draft
      const validIds = new Set<number>();
      if (draft.productFormat === 'S') {
        validIds.add(parentId);
      } else {
        for (const v of draft.variations) {
          if (v.blingProductId !== null) validIds.add(v.blingProductId);
        }
      }

      for (const item of params.items) {
        if (!validIds.has(item.blingProductId)) {
          throw new SagaHttpError({
            statusCode: 400,
            code: 'INVALID_STOCK_TARGET',
            message: `Produto Bling #${item.blingProductId} (${item.sku}) não pertence à operação ${operation.id}.`,
          });
        }
      }

      const movementIdsByTarget = new Map<number, number>();
      const postErrorsByTarget = new Map<number, string>();

      for (const item of params.items) {
        try {
          const movementId = await this.deps.blingStock.postStockMovement(
            {
              produto: { id: item.blingProductId, codigo: item.sku },
              deposito: { id: depositId },
              operacao: item.operacao,
              quantidade: item.quantidade,
              observacoes:
                item.observacoes ??
                `Ajuste manual (${item.operacao}) Byjoyce [op:${operation.id}]`,
            },
            ctx,
          );
          movementIdsByTarget.set(item.blingProductId, movementId);

          this.deps.auditService.record({
            correlationId: params.correlationId,
            operationId: operation.id,
            draftId: draft.id,
            eventType: 'BLING_STOCK_POSTED',
            actorType: 'operator',
            actorId: params.actorId,
            previousState: operation.state,
            nextState: operation.state,
            summary: `Ajuste de estoque (${item.operacao}=${item.quantidade}) enviado para ${item.sku} (mov #${movementId}).`,
            metadata: {
              sku: item.sku,
              blingProductId: item.blingProductId,
              depositId,
              operacao: item.operacao,
              quantidade: item.quantidade,
              movementId,
            },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          postErrorsByTarget.set(item.blingProductId, msg);
          this.deps.auditService.record({
            correlationId: params.correlationId,
            operationId: operation.id,
            draftId: draft.id,
            eventType: 'BLING_STOCK_POST_FAILED',
            actorType: 'operator',
            actorId: params.actorId,
            previousState: operation.state,
            nextState: operation.state,
            summary: `Falha no ajuste de estoque (${item.operacao}=${item.quantidade}) para ${item.sku}: ${msg}`,
            metadata: {
              sku: item.sku,
              blingProductId: item.blingProductId,
              depositId,
              operacao: item.operacao,
              quantidade: item.quantidade,
            },
          });
        }
      }

      const { updatedDraft, report } = await this.refreshStockFromBling({
        operation,
        draft,
        parentId,
        depositId,
        ctx,
        movementIdsByTarget,
        postErrorsByTarget,
      });
      draft = updatedDraft;

      const completed = this.tryCompleteOperationIfVerified({
        operation,
        draft,
        report,
        actorId: params.actorId,
        correlationId: params.correlationId,
        summary: `Operação ${operation.id} concluída após ajuste manual de estoque.`,
      });
      operation = completed.operation;
      draft = completed.draft;

      this.deps.auditService.record({
        correlationId: params.correlationId,
        operationId: operation.id,
        draftId: draft.id,
        eventType: 'BLING_STOCK_VERIFIED',
        actorType: 'operator',
        actorId: params.actorId,
        previousState: operation.state,
        nextState: operation.state,
        summary: `Pós-ajuste conferido via GET: ${report.divergencesFound} divergência(s) restante(s).`,
        metadata: {
          depositId,
          adjustedItems: params.items.length,
          divergencesFound: report.divergencesFound,
        },
      });

      const results: StockAdjustItemResult[] = params.items.map((item) => {
        const reportItem = report.items.find(
          (r) => (r.variationId ?? r.productId) === item.blingProductId,
        );
        const postErr = postErrorsByTarget.get(item.blingProductId) ?? null;
        return {
          sku: item.sku,
          blingProductId: item.blingProductId,
          operacao: item.operacao,
          quantidade: item.quantidade,
          movementId: movementIdsByTarget.get(item.blingProductId) ?? null,
          actualAfter: reportItem?.actual ?? null,
          status: postErr ? 'FAILED' : (reportItem?.status ?? 'VERIFIED'),
          error: postErr ?? reportItem?.error ?? null,
        };
      });

      return {
        ok: true,
        operationId: operation.id,
        depositId,
        adjustedAt: report.checkedAt,
        results,
        stockReport: report,
        draft,
        operation,
      };
    });
  }

  private tryCompleteOperationIfVerified(params: {
    operation: OperationRecord;
    draft: ProductDraft;
    report: StockConsistencyReport;
    actorId: string;
    correlationId: string;
    summary: string;
  }): { operation: OperationRecord; draft: ProductDraft } {
    const { operation, draft, report, actorId, correlationId, summary } = params;
    if (
      report.allVerified &&
      (operation.state === 'PRODUCTS_CREATED' ||
        operation.state === 'NEEDS_MANUAL_INTERVENTION' ||
        operation.state === 'PARTIAL_SUCCESS' ||
        operation.state === 'STOCK_VERIFYING')
    ) {
      try {
        return this.transitionBoth(operation.id, draft, 'COMPLETED', {
          correlationId,
          actorType: 'operator',
          actorId,
          summary,
          eventType: 'OPERATION_COMPLETED',
          errorCode: null,
          errorMessage: null,
        });
      } catch {
        // Keep current state if state machine disallows direct transition
      }
    }
    return { operation, draft };
  }

  private async loadOperationAndDepositForStock(
    operationId: string,
    correlationId: string,
    explicitDepositId?: number,
  ): Promise<{
    operation: OperationRecord;
    draft: ProductDraft;
    parentId: number;
    depositId: number;
    ctx: { correlationId: string; operationId: string; draftId: string };
  }> {
    const operation = this.deps.repos.operations.getById(operationId);
    if (!operation) {
      throw new SagaHttpError({
        statusCode: 404,
        code: 'OPERATION_NOT_FOUND',
        message: `Operação ${operationId} não encontrada.`,
      });
    }
    const draft = this.deps.repos.drafts.getByOperationId(operation.id);
    if (!draft) {
      throw new SagaHttpError({
        statusCode: 404,
        code: 'DRAFT_NOT_FOUND',
        message: `Rascunho da operação ${operation.id} não encontrado.`,
      });
    }
    const parentId = draft.blingParentProductId ?? operation.blingParentProductId;
    if (parentId === null) {
      throw new SagaHttpError({
        statusCode: 409,
        code: 'PRODUCT_NOT_CREATED',
        message: 'Produto-pai ainda não foi cadastrado no Bling para esta operação.',
      });
    }
    const ctx = {
      correlationId,
      operationId: operation.id,
      draftId: draft.id,
    };
    const depositId = explicitDepositId ?? (await this.resolveDepositId(draft, ctx));
    if (depositId === null) {
      throw new SagaHttpError({
        statusCode: 422,
        code: 'NO_ACTIVE_DEPOSIT',
        message: 'Nenhum depósito ativo disponível no Bling (verifique o escopo de Depósitos ou BLING_DEFAULT_DEPOSIT_ID).',
      });
    }
    return { operation, draft, parentId, depositId, ctx };
  }

  private async refreshStockFromBling(params: {
    operation: OperationRecord;
    draft: ProductDraft;
    parentId: number;
    depositId: number;
    ctx: { correlationId: string; operationId: string; draftId: string };
    movementIdsByTarget?: Map<number, number>;
    postErrorsByTarget?: Map<number, string>;
  }): Promise<{ updatedDraft: ProductDraft; report: StockConsistencyReport }> {
    const { operation, draft, parentId, depositId, ctx, movementIdsByTarget, postErrorsByTarget } =
      params;

    const targets =
      draft.productFormat === 'S'
        ? [
            {
              sku: draft.sku,
              productId: parentId,
              variationId: null as number | null,
              blingTargetId: parentId,
              expected: draft.quantity,
            },
          ]
        : draft.variations
            .filter((v) => v.blingProductId !== null)
            .map((v) => ({
              sku: v.sku,
              productId: parentId,
              variationId: v.blingProductId!,
              blingTargetId: v.blingProductId!,
              expected: v.quantity,
            }));

    const balances =
      targets.length > 0
        ? await this.deps.blingStock.getBalancesForDeposit(
            depositId,
            targets.map((t) => t.blingTargetId),
            ctx,
          )
        : new Map();

    const items: StockConsistencyItem[] = targets.map((t) => {
      const snap = balances.get(t.blingTargetId);
      const actual = snap ? snap.saldoFisico : 0;
      const postErr = postErrorsByTarget?.get(t.blingTargetId) ?? null;
      const matched = Math.abs(actual - t.expected) <= 1e-6;
      const status: StockConsistencyItem['status'] = postErr
        ? 'FAILED'
        : matched
          ? t.expected === 0 && !snap
            ? 'SKIPPED'
            : 'VERIFIED'
          : 'MISMATCH';
      const error =
        postErr ??
        (status === 'MISMATCH'
          ? `Esperado ${t.expected}, encontrado ${actual} no Bling`
          : null);

      return {
        sku: t.sku,
        productId: t.productId,
        variationId: t.variationId,
        depositId,
        expected: t.expected,
        actual,
        corrected: Boolean(movementIdsByTarget?.has(t.blingTargetId)) && matched,
        attempts: 1,
        status,
        error,
      };
    });

    const divergencesFound = items.filter(
      (i) => i.status === 'MISMATCH' || i.status === 'FAILED',
    ).length;

    const report: StockConsistencyReport = {
      operationId: operation.id,
      depositId,
      items,
      allVerified: divergencesFound === 0,
      divergencesFound,
      correctionsApplied: items.filter((i) => i.corrected).length,
      requiresManualIntervention: divergencesFound > 0,
      checkedAt: new Date().toISOString(),
    };

    let updatedDraft: ProductDraft;
    if (draft.productFormat === 'S') {
      const item = items[0];
      updatedDraft = this.deps.repos.drafts.saveExecutionState({
        ...draft,
        depositId,
        simpleStockStatus:
          item?.status === 'VERIFIED' || item?.status === 'CORRECTED'
            ? 'VERIFIED'
            : item?.status === 'SKIPPED'
              ? 'SKIPPED'
              : item?.status === 'FAILED'
                ? 'FAILED'
                : 'MISMATCH',
        simpleStockVerifiedQuantity: item?.actual ?? null,
        simpleStockMovementId:
          movementIdsByTarget?.get(parentId) ?? draft.simpleStockMovementId,
        simpleStockError: item?.error ?? null,
      });
    } else {
      const itemByVarId = new Map(items.map((i) => [i.variationId, i]));
      updatedDraft = this.deps.repos.drafts.saveExecutionState({
        ...draft,
        depositId,
        variations: draft.variations.map((v) => {
          if (v.blingProductId === null) return v;
          const item = itemByVarId.get(v.blingProductId);
          if (!item) return v;
          return {
            ...v,
            stockStatus:
              item.status === 'VERIFIED' || item.status === 'CORRECTED'
                ? 'VERIFIED'
                : item.status === 'SKIPPED'
                  ? 'SKIPPED'
                  : item.status === 'FAILED'
                    ? 'FAILED'
                    : 'MISMATCH',
            stockVerifiedQuantity: item.actual,
            stockMovementId:
              movementIdsByTarget?.get(v.blingProductId) ?? v.stockMovementId,
            stockError: item.error,
          };
        }),
      });
    }

    this.deps.repos.operations.saveStockReport(operation.id, report);
    return { updatedDraft, report };
  }

  private async executeCommitPipeline(params: {
    operation: OperationRecord;
    draft: ProductDraft;
    actorId: string;
    correlationId: string;
    isResume?: boolean;
  }): Promise<ApproveDraftResponse> {
    let { operation, draft } = params;
    const ctx = {
      correlationId: params.correlationId,
      operationId: operation.id,
      draftId: draft.id,
    };

    const needsProductStep =
      draft.blingParentProductId === null ||
      (draft.productFormat === 'V' && draft.variations.some((v) => v.blingProductId === null));

    // =========================================================================
    // PHASE 1: Product & Variation Creation / Reconciliation
    // =========================================================================
    if (needsProductStep) {
      if (operation.state !== 'COMMITTING') {
        const res = this.transitionBoth(operation.id, draft, 'COMMITTING', {
          correlationId: params.correlationId,
          actorType: 'system',
          actorId: params.actorId,
          summary: params.isResume
            ? `Retomando criação/reconciliação de produtos para ${draft.sku}`
            : `Iniciando commit de produtos no Bling para ${draft.sku}`,
          eventType: 'COMMIT_STARTED',
          incrementRetry: Boolean(params.isResume),
          metadata: {
            sku: draft.sku,
            productFormat: draft.productFormat,
            variationCount: draft.variations.length,
            isResume: Boolean(params.isResume),
          },
        });
        operation = res.operation;
        draft = res.draft;
      }

      // Pre-publish SKU collision check ONLY on fresh parent creation (never when recovering our own existing parent)
      if (draft.blingParentProductId === null && !params.isResume) {
        const allSkus = [draft.sku, ...draft.variations.map((v) => v.sku)];
        const collision = await this.deps.skuService.checkCollisionsBeforePublish({
          skus: allSkus,
          correlationId: params.correlationId,
          operationId: operation.id,
          draftId: draft.id,
        });

        if (collision.hasCollision) {
          const collisionIssue: ValidationIssue = {
            code: 'SKU_COLLISION_IN_BLING',
            field: 'sku',
            severity: 'ERROR',
            message: `SKU(s) já existem no Bling: ${collision.collidingSkus.join(', ')}. Recalcule os SKUs antes de publicar.`,
            blocking: true,
          };

          // Transition COMMITTING -> FAILED -> NEEDS_REVIEW so operator can safely reallocate SKUs
          const failedRes = this.transitionBoth(operation.id, draft, 'FAILED', {
            correlationId: params.correlationId,
            actorType: 'system',
            actorId: 'publish-saga',
            summary: `Colisão de SKU detectada no Bling antes da criação: ${collision.collidingSkus.join(', ')}`,
            eventType: 'BLING_PRODUCT_CREATE_FAILED',
            errorCode: 'SKU_COLLISION_IN_BLING',
            errorMessage: collisionIssue.message,
            metadata: { collidingSkus: collision.collidingSkus, requiresReallocation: true },
          });
          operation = failedRes.operation;
          draft = failedRes.draft;

          const existingIssues = draft.validationIssues.filter(
            (i) => i.code !== 'SKU_COLLISION_IN_BLING',
          );
          const reviewDraft: ProductDraft = {
            ...draft,
            validationIssues: [collisionIssue, ...existingIssues],
          };
          this.transitionBoth(operation.id, reviewDraft, 'NEEDS_REVIEW', {
            correlationId: params.correlationId,
            actorType: 'system',
            actorId: 'publish-saga',
            summary: 'Rascunho devolvido para NEEDS_REVIEW para realocação segura de SKUs',
            eventType: 'STATE_TRANSITION',
            metadata: { collidingSkus: collision.collidingSkus },
          });

          throw new SagaHttpError({
            statusCode: 409,
            code: 'SKU_COLLISION_IN_BLING',
            message: collisionIssue.message,
            retryable: false,
            details: {
              collidingSkus: collision.collidingSkus,
              requiresReallocation: true,
            },
          });
        }
      }

      // Record durable checkpoint step before calling Bling POST/PUT /produtos
      this.deps.repos.operationSteps.upsertStep({
        operationId: operation.id,
        stepType: 'PRODUCT_CREATE',
        targetKey: draft.sku,
        status: 'IN_PROGRESS',
        payload: { sku: draft.sku, productFormat: draft.productFormat },
      });

      try {
        const productResult = await this.deps.blingProducts.createOrReconcileProduct(
          draft,
          this.deps.domainConfig,
          ctx,
        );

        // Persist parent Bling ID immediately
        this.deps.repos.operationSteps.upsertStep({
          operationId: operation.id,
          stepType: 'PRODUCT_CREATE',
          targetKey: draft.sku,
          status: 'SUCCEEDED',
          blingId: productResult.parentBlingId,
          result: {
            parentBlingId: productResult.parentBlingId,
            reconciledFromExisting: productResult.reconciledFromExisting,
            missingVariationSkus: productResult.missingVariationSkus,
          },
          errorCode: null,
          errorMessage: null,
        });

        const resolvedMap = new Map<string, number>();
        for (const v of productResult.variations) {
          resolvedMap.set(v.sku.trim().toUpperCase(), v.blingProductId);
          this.deps.repos.operationSteps.upsertStep({
            operationId: operation.id,
            stepType: 'VARIATION_CREATE',
            targetKey: v.sku,
            status: 'SUCCEEDED',
            blingId: v.blingProductId,
            result: {
              blingProductId: v.blingProductId,
              alreadyExisted: v.alreadyExisted,
            },
            errorCode: null,
            errorMessage: null,
          });
        }

        for (const missingSku of productResult.missingVariationSkus) {
          this.deps.repos.operationSteps.upsertStep({
            operationId: operation.id,
            stepType: 'VARIATION_CREATE',
            targetKey: missingSku,
            status: 'FAILED',
            errorCode: 'VARIATION_MISSING_AFTER_CREATE',
            errorMessage: `Variação ${missingSku} não foi criada/confirmada no Bling.`,
          });
        }

        const updatedVariations = draft.variations.map((v) => {
          const id = resolvedMap.get(v.sku.trim().toUpperCase());
          return id !== undefined ? { ...v, blingProductId: id } : v;
        });

        draft = this.deps.repos.drafts.saveExecutionState({
          ...draft,
          blingParentProductId: productResult.parentBlingId,
          variations: updatedVariations,
        });
        this.deps.repos.operations.updateBlingParentProductId(
          operation.id,
          productResult.parentBlingId,
        );

        // Permanently commit SKUs & invalidate Bling catalog cache
        await this.deps.skuService.markCommittedAndInvalidateCache(draft.id);

        // Partial variation creation -> persist parent ID & created variations, mark PARTIAL_SUCCESS!
        if (productResult.missingVariationSkus.length > 0) {
          const partialRes = this.transitionBoth(operation.id, draft, 'PARTIAL_SUCCESS', {
            correlationId: params.correlationId,
            actorType: 'system',
            actorId: 'publish-saga',
            summary: `Produto pai ${draft.sku} criado (ID ${productResult.parentBlingId}), mas ${productResult.missingVariationSkus.length} variação(ões) pendente(s)`,
            eventType: 'OPERATION_PARTIAL_SUCCESS',
            blingParentProductId: productResult.parentBlingId,
            errorCode: 'PARTIAL_VARIATIONS_CREATED',
            errorMessage: `Variações pendentes: ${productResult.missingVariationSkus.join(', ')}`,
            metadata: {
              parentBlingId: productResult.parentBlingId,
              missingVariationSkus: productResult.missingVariationSkus,
              createdVariationCount: productResult.variations.length,
            },
          });
          this.deps.metrics.inc('partialSuccess');

          return {
            ok: true,
            operationId: partialRes.operation.id,
            draftId: partialRes.draft.id,
            state: partialRes.operation.state,
            blingParentProductId: partialRes.operation.blingParentProductId,
            correlationId: params.correlationId,
            draft: partialRes.draft,
            stockReport: null,
          };
        }

        const createdRes = this.transitionBoth(operation.id, draft, 'PRODUCTS_CREATED', {
          correlationId: params.correlationId,
          actorType: 'system',
          actorId: 'publish-saga',
          summary: `Produtos criados/reconciliados no Bling (ID pai ${productResult.parentBlingId})`,
          eventType: 'STATE_TRANSITION',
          blingParentProductId: productResult.parentBlingId,
          errorCode: null,
          errorMessage: null,
        });
        operation = createdRes.operation;
        draft = createdRes.draft;
      } catch (err) {
        this.deps.metrics.inc('blingErrors');
        if (
          err instanceof BlingApiError &&
          (err.category === 'AUTH_EXPIRED' || err.category === 'AUTH_REAUTH_REQUIRED')
        ) {
          this.deps.metrics.inc('authErrors');
        }

        const errCode = err instanceof BlingApiError ? err.blingType : 'PRODUCT_CREATE_ERROR';
        const errMessage = err instanceof Error ? err.message : String(err);
        const needsManual = err instanceof BlingApiError && err.requiresReconciliation;

        this.deps.repos.operationSteps.upsertStep({
          operationId: operation.id,
          stepType: 'PRODUCT_CREATE',
          targetKey: draft.sku,
          status: 'FAILED',
          errorCode: errCode,
          errorMessage: errMessage,
        });

        const nextFailState: OperationState = needsManual
          ? 'NEEDS_MANUAL_INTERVENTION'
          : draft.blingParentProductId !== null
            ? 'PARTIAL_SUCCESS'
            : 'FAILED';

        const failRes = this.transitionBoth(operation.id, draft, nextFailState, {
          correlationId: params.correlationId,
          actorType: 'system',
          actorId: 'publish-saga',
          summary: `Falha ao criar produto ${draft.sku} no Bling: ${errMessage}`,
          eventType:
            nextFailState === 'NEEDS_MANUAL_INTERVENTION'
              ? 'OPERATION_NEEDS_MANUAL_INTERVENTION'
              : nextFailState === 'PARTIAL_SUCCESS'
                ? 'OPERATION_PARTIAL_SUCCESS'
                : 'OPERATION_FAILED',
          errorCode: errCode,
          errorMessage: errMessage,
          metadata: {
            httpStatus: err instanceof BlingApiError ? err.httpStatus : undefined,
            category: err instanceof BlingApiError ? err.category : undefined,
            requiresReconciliation: needsManual,
          },
        });

        if (nextFailState === 'PARTIAL_SUCCESS') {
          this.deps.metrics.inc('partialSuccess');
        }

        return {
          ok: true,
          operationId: failRes.operation.id,
          draftId: failRes.draft.id,
          state: failRes.operation.state,
          blingParentProductId: failRes.operation.blingParentProductId,
          correlationId: params.correlationId,
          draft: failRes.draft,
          stockReport: null,
        };
      }
    }

    // =========================================================================
    // PHASE 2: Stock Sync, Verification & Safe Bounded Auto-Correction
    // =========================================================================
    const parentId = draft.blingParentProductId!;
    const stockItemsPending = this.buildPendingStockTargets(draft, parentId);

    // If total stock across all unverified items is 0 (no stock to sync), complete immediately
    const hasPositiveStockToSync = stockItemsPending.some((i) => i.expectedQuantity > 0);
    if (stockItemsPending.length === 0 || !hasPositiveStockToSync) {
      if (draft.productFormat === 'S' && draft.quantity === 0) {
        draft = this.deps.repos.drafts.saveExecutionState({
          ...draft,
          simpleStockStatus: 'SKIPPED',
          simpleStockVerifiedQuantity: 0,
        });
      } else if (draft.productFormat === 'V') {
        draft = this.deps.repos.drafts.saveExecutionState({
          ...draft,
          variations: draft.variations.map((v) =>
            v.stockStatus === 'VERIFIED'
              ? v
              : { ...v, stockStatus: 'SKIPPED', stockVerifiedQuantity: 0 },
          ),
        });
      }

      const completedRes = this.transitionBoth(operation.id, draft, 'COMPLETED', {
        correlationId: params.correlationId,
        actorType: 'system',
        actorId: 'publish-saga',
        summary: `Operação ${operation.id} concluída (produto ${draft.sku}, sem estoque pendente)`,
        eventType: 'OPERATION_COMPLETED',
        errorCode: null,
        errorMessage: null,
      });
      this.deps.metrics.inc('completed');

      return {
        ok: true,
        operationId: completedRes.operation.id,
        draftId: completedRes.draft.id,
        state: completedRes.operation.state,
        blingParentProductId: completedRes.operation.blingParentProductId,
        correlationId: params.correlationId,
        draft: completedRes.draft,
        stockReport: this.deps.repos.operations.getStockReport(operation.id),
      };
    }

    // Resolve deposit ID
    const depositId = await this.resolveDepositId(draft, ctx);
    if (depositId === null) {
      const manualRes = this.transitionBoth(operation.id, draft, 'NEEDS_MANUAL_INTERVENTION', {
        correlationId: params.correlationId,
        actorType: 'system',
        actorId: 'publish-saga',
        summary: 'Nenhum depósito ativo encontrado no Bling para lançar estoque.',
        eventType: 'OPERATION_NEEDS_MANUAL_INTERVENTION',
        errorCode: 'NO_ACTIVE_DEPOSIT',
        errorMessage: 'Nenhum depósito ativo disponível no Bling.',
      });
      return {
        ok: true,
        operationId: manualRes.operation.id,
        draftId: manualRes.draft.id,
        state: manualRes.operation.state,
        blingParentProductId: manualRes.operation.blingParentProductId,
        correlationId: params.correlationId,
        draft: manualRes.draft,
        stockReport: null,
      };
    }

    // Transition to STOCK_SYNCING
    if (operation.state !== 'STOCK_SYNCING') {
      const syncRes = this.transitionBoth(operation.id, draft, 'STOCK_SYNCING', {
        correlationId: params.correlationId,
        actorType: 'system',
        actorId: 'publish-saga',
        summary: `Iniciando sincronização de estoque (${stockItemsPending.length} item(ns), depósito ${depositId})`,
        eventType: 'STATE_TRANSITION',
        incrementRetry: Boolean(params.isResume && !needsProductStep),
        metadata: { depositId, itemCount: stockItemsPending.length },
      });
      operation = syncRes.operation;
      draft = syncRes.draft;
    }

    const syncInputs: BlingStockSyncItemInput[] = stockItemsPending.map((item) => ({
      ...item,
      depositId,
      observations: `Cadastro inicial Byjoyce [op:${operation.id}][corr:${params.correlationId}]`,
    }));

    for (const item of syncInputs) {
      this.deps.repos.operationSteps.upsertStep({
        operationId: operation.id,
        stepType: 'STOCK_SYNC',
        targetKey: item.sku,
        status: 'IN_PROGRESS',
        blingId: item.blingProductId,
        payload: {
          depositId,
          expectedQuantity: item.expectedQuantity,
          operacao: 'B',
        },
      });
    }

    try {
      const stockExec = await this.deps.blingStock.syncAndVerifyStock(
        {
          operationId: operation.id,
          depositId,
          items: syncInputs,
        },
        ctx,
      );

      // Transition to STOCK_VERIFYING
      const verifyRes = this.transitionBoth(operation.id, draft, 'STOCK_VERIFYING', {
        correlationId: params.correlationId,
        actorType: 'system',
        actorId: 'publish-saga',
        summary: `Verificação de estoque executada no depósito ${depositId}`,
        eventType: 'STATE_TRANSITION',
        metadata: {
          allVerified: stockExec.report.allVerified,
          divergencesFound: stockExec.report.divergencesFound,
          correctionsApplied: stockExec.report.correctionsApplied,
          requiresManualIntervention: stockExec.report.requiresManualIntervention,
        },
      });
      operation = verifyRes.operation;
      draft = verifyRes.draft;

      // Persist stock results per item into draft & operation_steps & stockReport
      const detailBySku = new Map(stockExec.items.map((i) => [i.sku.trim().toUpperCase(), i]));

      for (const detail of stockExec.items) {
        const stepOk =
          detail.stockSyncStatus === 'VERIFIED' || detail.stockSyncStatus === 'SKIPPED';
        this.deps.repos.operationSteps.upsertStep({
          operationId: operation.id,
          stepType: 'STOCK_SYNC',
          targetKey: detail.sku,
          status: stepOk ? 'SUCCEEDED' : 'FAILED',
          blingId: detail.movementId ?? detail.blingProductId,
          result: {
            expected: detail.expectedQuantity,
            actual: detail.actualQuantity,
            corrected: detail.corrected,
            movementId: detail.movementId,
            status: detail.stockSyncStatus,
          },
          errorCode: stepOk ? null : detail.stockSyncStatus,
          errorMessage: detail.reason,
        });
      }

      if (draft.productFormat === 'S') {
        const d = detailBySku.get(draft.sku.trim().toUpperCase());
        if (d) {
          draft = this.deps.repos.drafts.saveExecutionState({
            ...draft,
            depositId,
            simpleStockStatus: d.stockSyncStatus,
            simpleStockMovementId: d.movementId ?? draft.simpleStockMovementId,
            simpleStockVerifiedQuantity: d.actualQuantity,
            simpleStockError: d.reason,
          });
        }
      } else {
        const updatedVars = draft.variations.map((v) => {
          const d = detailBySku.get(v.sku.trim().toUpperCase());
          if (!d) return v;
          return {
            ...v,
            stockStatus: d.stockSyncStatus,
            stockMovementId: d.movementId ?? v.stockMovementId,
            stockVerifiedQuantity: d.actualQuantity,
            stockError: d.reason,
          };
        });
        draft = this.deps.repos.drafts.saveExecutionState({
          ...draft,
          depositId,
          variations: updatedVars,
        });
      }

      const report: StockConsistencyReport = stockExec.report;
      this.deps.repos.operations.saveStockReport(operation.id, report);

      if (report.divergencesFound > 0) {
        this.deps.metrics.inc('stockDivergences', report.divergencesFound);
      }

      // Decide final operation state
      if (report.allVerified && !report.requiresManualIntervention) {
        const doneRes = this.transitionBoth(operation.id, draft, 'COMPLETED', {
          correlationId: params.correlationId,
          actorType: 'system',
          actorId: 'publish-saga',
          summary: `Cadastro e estoque de ${draft.sku} concluídos e verificados no Bling.`,
          eventType: 'OPERATION_COMPLETED',
          errorCode: null,
          errorMessage: null,
          metadata: {
            parentBlingId: parentId,
            depositId,
            correctionsApplied: report.correctionsApplied,
          },
        });
        this.deps.metrics.inc('completed');
        return {
          ok: true,
          operationId: doneRes.operation.id,
          draftId: doneRes.draft.id,
          state: doneRes.operation.state,
          blingParentProductId: doneRes.operation.blingParentProductId,
          correlationId: params.correlationId,
          draft: doneRes.draft,
          stockReport: report,
        };
      }

      if (report.requiresManualIntervention) {
        const reasons = stockExec.items
          .filter((i) => i.requiresManualIntervention && i.reason)
          .map((i) => `${i.sku}: ${i.reason}`)
          .join('; ');

        const manualRes = this.transitionBoth(operation.id, draft, 'NEEDS_MANUAL_INTERVENTION', {
          correlationId: params.correlationId,
          actorType: 'system',
          actorId: 'publish-saga',
          summary: `Divergência de estoque exige intervenção manual: ${reasons || 'verifique relatório'}`,
          eventType: 'OPERATION_NEEDS_MANUAL_INTERVENTION',
          errorCode: 'STOCK_DIVERGENCE_MANUAL_INTERVENTION',
          errorMessage: reasons || 'Divergência de estoque detectada após verificação.',
          metadata: { depositId, divergencesFound: report.divergencesFound },
        });
        return {
          ok: true,
          operationId: manualRes.operation.id,
          draftId: manualRes.draft.id,
          state: manualRes.operation.state,
          blingParentProductId: manualRes.operation.blingParentProductId,
          correlationId: params.correlationId,
          draft: manualRes.draft,
          stockReport: report,
        };
      }

      const partialRes = this.transitionBoth(operation.id, draft, 'PARTIAL_SUCCESS', {
        correlationId: params.correlationId,
        actorType: 'system',
        actorId: 'publish-saga',
        summary: `Sincronização de estoque concluída parcialmente para ${draft.sku}.`,
        eventType: 'OPERATION_PARTIAL_SUCCESS',
        errorCode: 'PARTIAL_STOCK_SYNC',
        errorMessage: 'Um ou mais itens de estoque ainda precisam ser sincronizados.',
      });
      this.deps.metrics.inc('partialSuccess');

      return {
        ok: true,
        operationId: partialRes.operation.id,
        draftId: partialRes.draft.id,
        state: partialRes.operation.state,
        blingParentProductId: partialRes.operation.blingParentProductId,
        correlationId: params.correlationId,
        draft: partialRes.draft,
        stockReport: report,
      };
    } catch (err) {
      this.deps.metrics.inc('blingErrors');
      const errCode = err instanceof BlingApiError ? err.blingType : 'STOCK_SYNC_ERROR';
      const errMessage = err instanceof Error ? err.message : String(err);
      const nextFailState: OperationState =
        err instanceof BlingApiError && err.requiresReconciliation
          ? 'NEEDS_MANUAL_INTERVENTION'
          : 'PARTIAL_SUCCESS';

      const failRes = this.transitionBoth(operation.id, draft, nextFailState, {
        correlationId: params.correlationId,
        actorType: 'system',
        actorId: 'publish-saga',
        summary: `Erro ao sincronizar estoque de ${draft.sku}: ${errMessage}`,
        eventType:
          nextFailState === 'NEEDS_MANUAL_INTERVENTION'
            ? 'OPERATION_NEEDS_MANUAL_INTERVENTION'
            : 'OPERATION_PARTIAL_SUCCESS',
        errorCode: errCode,
        errorMessage: errMessage,
      });

      if (nextFailState === 'PARTIAL_SUCCESS') {
        this.deps.metrics.inc('partialSuccess');
      }

      return {
        ok: true,
        operationId: failRes.operation.id,
        draftId: failRes.draft.id,
        state: failRes.operation.state,
        blingParentProductId: failRes.operation.blingParentProductId,
        correlationId: params.correlationId,
        draft: failRes.draft,
        stockReport: this.deps.repos.operations.getStockReport(operation.id),
      };
    }
  }

  private buildPendingStockTargets(
    draft: ProductDraft,
    parentBlingId: number,
  ): Array<Omit<BlingStockSyncItemInput, 'depositId' | 'observations'>> {
    if (draft.productFormat === 'S') {
      if (draft.simpleStockStatus === 'VERIFIED' || draft.simpleStockStatus === 'SKIPPED') {
        return [];
      }
      return [
        {
          sku: draft.sku,
          blingProductId: parentBlingId,
          parentBlingId: null,
          draftVariationId: null,
          expectedQuantity: draft.quantity,
          price: draft.price,
          costPrice: draft.costPrice,
        },
      ];
    }

    // Format === 'V': stock belongs ONLY to child variations (NEVER parent!)
    return draft.variations
      .filter(
        (v) =>
          v.blingProductId !== null &&
          v.stockStatus !== 'VERIFIED' &&
          v.stockStatus !== 'SKIPPED',
      )
      .map((v) => ({
        sku: v.sku,
        blingProductId: v.blingProductId!,
        parentBlingId,
        draftVariationId: v.id,
        expectedQuantity: v.quantity,
        price: v.price,
        costPrice: v.costPrice,
      }));
  }

  private async resolveDepositId(
    draft: ProductDraft,
    ctx: { correlationId: string; operationId: string; draftId: string },
  ): Promise<number | null> {
    if (draft.depositId !== null) {
      return draft.depositId;
    }
    if (this.deps.defaultDepositId !== null) {
      return this.deps.defaultDepositId;
    }
    const res = await this.deps.blingCatalog.listDeposits(ctx);
    return res.defaultDeposit?.id ?? null;
  }

  private transitionBoth(
    operationId: string,
    draft: ProductDraft,
    nextState: OperationState,
    audit: {
      correlationId: string;
      actorType: 'system' | 'operator' | 'bling';
      actorId: string;
      summary: string;
      eventType: Parameters<AuditService['record']>[0]['eventType'];
      errorCode?: string | null;
      errorMessage?: string | null;
      blingParentProductId?: number | null;
      incrementRetry?: boolean;
      metadata?: Record<string, unknown>;
    },
  ): { operation: OperationRecord; draft: ProductDraft } {
    const { previousState, operation } = this.deps.repos.operations.transitionState(
      operationId,
      nextState,
      {
        reason: audit.summary,
        errorCode: audit.errorCode,
        errorMessage: audit.errorMessage,
        blingParentProductId: audit.blingParentProductId,
        incrementRetry: audit.incrementRetry,
      },
    );

    const savedDraft = this.deps.repos.drafts.saveExecutionState({
      ...draft,
      state: nextState,
      blingParentProductId:
        audit.blingParentProductId !== undefined
          ? audit.blingParentProductId
          : draft.blingParentProductId,
    });

    this.deps.auditService.record({
      correlationId: audit.correlationId,
      operationId,
      draftId: savedDraft.id,
      eventType: audit.eventType,
      actorType: audit.actorType,
      actorId: audit.actorId,
      previousState,
      nextState,
      summary: audit.summary,
      metadata: audit.metadata,
    });

    return { operation, draft: savedDraft };
  }
}
