import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  assertValidTransition,
  type AuditEvent,
  type BlingOAuthConnectionState,
  type DraftSummary,
  type OperationRecord,
  type OperationState,
  type ProductDraft,
  type StockConsistencyReport,
} from '@byjoyce/shared';
import type {
  BlingEncryptedTokenRecord,
  BlingOAuthStateRecord,
  BlingTokenStore,
} from '../bling/types.js';
import { computeDraftHash } from '../config/draft-hash.js';

// ============================================================================
// Operations Repository
// ============================================================================

export class OperationsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(record: OperationRecord): OperationRecord {
    this.db
      .prepare(
        `INSERT INTO operations (
          id, correlation_id, idempotency_key, source_channel, source_message_id,
          state, draft_id, bling_parent_product_id, last_error_code, last_error_message,
          retry_count, stock_report_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        record.id,
        record.correlationId,
        record.idempotencyKey,
        record.sourceChannel,
        record.sourceMessageId,
        record.state,
        record.draftId,
        record.blingParentProductId,
        record.lastErrorCode,
        record.lastErrorMessage,
        record.retryCount,
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  public getById(id: string): OperationRecord | null {
    const row = this.db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapOperationRow(row) : null;
  }

  public getByIdempotencyKey(key: string): OperationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM operations WHERE idempotency_key = ?')
      .get(key) as Record<string, unknown> | undefined;
    return row ? mapOperationRow(row) : null;
  }

  public getStockReport(operationId: string): StockConsistencyReport | null {
    const row = this.db
      .prepare('SELECT stock_report_json FROM operations WHERE id = ?')
      .get(operationId) as { stock_report_json: string | null } | undefined;
    if (!row?.stock_report_json) return null;
    return JSON.parse(row.stock_report_json) as StockConsistencyReport;
  }

  public saveStockReport(operationId: string, report: StockConsistencyReport): void {
    this.db
      .prepare('UPDATE operations SET stock_report_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(report), new Date().toISOString(), operationId);
  }

  public linkDraft(operationId: string, draftId: string): void {
    this.db
      .prepare('UPDATE operations SET draft_id = ?, updated_at = ? WHERE id = ?')
      .run(draftId, new Date().toISOString(), operationId);
  }

  public transitionState(
    operationId: string,
    nextState: OperationState,
    options?: {
      reason?: string;
      errorCode?: string | null;
      errorMessage?: string | null;
      blingParentProductId?: number | null;
      incrementRetry?: boolean;
    },
  ): { previousState: OperationState; operation: OperationRecord } {
    const current = this.getById(operationId);
    if (!current) {
      throw new Error(`Operation not found: ${operationId}`);
    }
    if (current.state !== nextState) {
      assertValidTransition(current.state, nextState, options?.reason);
    }

    const now = new Date().toISOString();
    const errorCode =
      options?.errorCode !== undefined ? options.errorCode : current.lastErrorCode;
    const errorMessage =
      options?.errorMessage !== undefined ? options.errorMessage : current.lastErrorMessage;
    const blingParentId =
      options?.blingParentProductId !== undefined
        ? options.blingParentProductId
        : current.blingParentProductId;
    const retryCount = options?.incrementRetry ? current.retryCount + 1 : current.retryCount;

    this.db
      .prepare(
        `UPDATE operations
         SET state = ?, last_error_code = ?, last_error_message = ?,
             bling_parent_product_id = ?, retry_count = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextState, errorCode, errorMessage, blingParentId, retryCount, now, operationId);

    const updated = this.getById(operationId)!;
    return { previousState: current.state, operation: updated };
  }

  public updateBlingParentProductId(operationId: string, blingParentProductId: number): void {
    this.db
      .prepare('UPDATE operations SET bling_parent_product_id = ?, updated_at = ? WHERE id = ?')
      .run(blingParentProductId, new Date().toISOString(), operationId);
  }

  public list(params: {
    state?: OperationState;
    page: number;
    pageSize: number;
  }): { items: OperationRecord[]; total: number } {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (params.state) {
      conditions.push('state = ?');
      args.push(params.state);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM operations ${where}`)
      .get(...args) as { cnt: number };

    const offset = (params.page - 1) * params.pageSize;
    const rows = this.db
      .prepare(
        `SELECT * FROM operations ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, params.pageSize, offset) as Array<Record<string, unknown>>;

    return {
      items: rows.map(mapOperationRow),
      total: totalRow.cnt,
    };
  }
}

function mapOperationRow(row: Record<string, unknown>): OperationRecord {
  return {
    id: String(row.id),
    correlationId: String(row.correlation_id),
    idempotencyKey: String(row.idempotency_key),
    sourceChannel: row.source_channel as 'whatsapp' | 'manual',
    sourceMessageId: row.source_message_id === null ? null : String(row.source_message_id),
    state: row.state as OperationState,
    draftId: row.draft_id === null ? null : String(row.draft_id),
    blingParentProductId:
      row.bling_parent_product_id === null ? null : Number(row.bling_parent_product_id),
    lastErrorCode: row.last_error_code === null ? null : String(row.last_error_code),
    lastErrorMessage: row.last_error_message === null ? null : String(row.last_error_message),
    retryCount: Number(row.retry_count ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

// ============================================================================
// Drafts & Revisions Repository
// ============================================================================

export class OptimisticLockConflictError extends Error {
  public readonly expectedVersion: number;
  public readonly currentVersion: number;

  constructor(expectedVersion: number, currentVersion: number) {
    super(
      `Draft version conflict: expected version ${expectedVersion}, current version is ${currentVersion}`,
    );
    this.name = 'OptimisticLockConflictError';
    this.expectedVersion = expectedVersion;
    this.currentVersion = currentVersion;
  }
}

export interface DraftFieldChange {
  field: string;
  oldValue: unknown;
  newValue: unknown;
}

export class DraftsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(draft: ProductDraft, actorId = 'system'): ProductDraft {
    const hash = computeDraftHash(draft);
    const enriched: ProductDraft = { ...draft, draftHash: hash };
    const summaryStats = extractDraftStats(enriched);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO drafts (
            id, operation_id, version, state, draft_hash, name, sku, sku_prefix,
            product_format, price, cost_price, total_quantity, variation_count,
            blocking_issue_count, warning_issue_count, confidence, sender_name,
            bling_parent_product_id, approved_by, approved_at, expires_at,
            payload_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          enriched.id,
          enriched.operationId,
          enriched.version,
          enriched.state,
          hash,
          enriched.name,
          enriched.sku,
          enriched.skuPrefix,
          enriched.productFormat,
          enriched.price,
          enriched.costPrice,
          summaryStats.totalQuantity,
          summaryStats.variationCount,
          summaryStats.blockingIssueCount,
          summaryStats.warningIssueCount,
          enriched.confidence,
          enriched.senderName,
          enriched.blingParentProductId,
          enriched.approvedBy,
          enriched.approvedAt,
          enriched.expiresAt,
          JSON.stringify(enriched),
          enriched.createdAt,
          enriched.updatedAt,
        );

      this.db
        .prepare(
          `INSERT INTO draft_revisions (
            id, draft_id, version, draft_hash, actor_id, changes_json, snapshot_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          enriched.id,
          enriched.version,
          hash,
          actorId,
          JSON.stringify([]),
          JSON.stringify(enriched),
          enriched.createdAt,
        );

      this.db.exec('COMMIT');
      return enriched;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getById(id: string): ProductDraft | null {
    const row = this.db.prepare('SELECT payload_json FROM drafts WHERE id = ?').get(id) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as ProductDraft) : null;
  }

  public getByOperationId(operationId: string): ProductDraft | null {
    const row = this.db
      .prepare('SELECT payload_json FROM drafts WHERE operation_id = ?')
      .get(operationId) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as ProductDraft) : null;
  }

  public updateWithOptimisticLock(params: {
    draftId: string;
    expectedVersion: number;
    nextDraft: ProductDraft;
    actorId: string;
    changes: DraftFieldChange[];
  }): ProductDraft {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const currentRow = this.db
        .prepare('SELECT version, payload_json FROM drafts WHERE id = ?')
        .get(params.draftId) as { version: number; payload_json: string } | undefined;
      if (!currentRow) {
        throw new Error(`Draft not found: ${params.draftId}`);
      }
      if (currentRow.version !== params.expectedVersion) {
        throw new OptimisticLockConflictError(params.expectedVersion, currentRow.version);
      }

      const nextVersion = currentRow.version + 1;
      const now = new Date().toISOString();
      const draftWithVersion: ProductDraft = {
        ...params.nextDraft,
        version: nextVersion,
        updatedAt: now,
      };
      const hash = computeDraftHash(draftWithVersion);
      const finalDraft: ProductDraft = { ...draftWithVersion, draftHash: hash };
      const stats = extractDraftStats(finalDraft);

      const res = this.db
        .prepare(
          `UPDATE drafts
           SET version = ?, state = ?, draft_hash = ?, name = ?, sku = ?, sku_prefix = ?,
               product_format = ?, price = ?, cost_price = ?, total_quantity = ?,
               variation_count = ?, blocking_issue_count = ?, warning_issue_count = ?,
               confidence = ?, bling_parent_product_id = ?, approved_by = ?, approved_at = ?,
               expires_at = ?, payload_json = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .run(
          nextVersion,
          finalDraft.state,
          hash,
          finalDraft.name,
          finalDraft.sku,
          finalDraft.skuPrefix,
          finalDraft.productFormat,
          finalDraft.price,
          finalDraft.costPrice,
          stats.totalQuantity,
          stats.variationCount,
          stats.blockingIssueCount,
          stats.warningIssueCount,
          finalDraft.confidence,
          finalDraft.blingParentProductId,
          finalDraft.approvedBy,
          finalDraft.approvedAt,
          finalDraft.expiresAt,
          JSON.stringify(finalDraft),
          now,
          params.draftId,
          params.expectedVersion,
        );

      if (res.changes === 0) {
        throw new OptimisticLockConflictError(params.expectedVersion, currentRow.version);
      }

      this.db
        .prepare(
          `INSERT INTO draft_revisions (
            id, draft_id, version, draft_hash, actor_id, changes_json, snapshot_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          params.draftId,
          nextVersion,
          hash,
          params.actorId,
          JSON.stringify(params.changes),
          JSON.stringify(finalDraft),
          now,
        );

      this.db.exec('COMMIT');
      return finalDraft;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Internal state/execution update used by the PublishSagaService (e.g., persisting Bling IDs,
   * stock statuses, approval metadata, state transitions). Does NOT change `draftHash` when
   * publishable fields are untouched.
   */
  public saveExecutionState(draft: ProductDraft): ProductDraft {
    const now = new Date().toISOString();
    const hash = draft.draftHash ?? computeDraftHash(draft);
    const updated: ProductDraft = { ...draft, draftHash: hash, updatedAt: now };
    const stats = extractDraftStats(updated);

    this.db
      .prepare(
        `UPDATE drafts
         SET state = ?, draft_hash = ?, total_quantity = ?, variation_count = ?,
             blocking_issue_count = ?, warning_issue_count = ?,
             bling_parent_product_id = ?, approved_by = ?, approved_at = ?,
             expires_at = ?, payload_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        updated.state,
        hash,
        stats.totalQuantity,
        stats.variationCount,
        stats.blockingIssueCount,
        stats.warningIssueCount,
        updated.blingParentProductId,
        updated.approvedBy,
        updated.approvedAt,
        updated.expiresAt,
        JSON.stringify(updated),
        now,
        updated.id,
      );

    return updated;
  }

  public getRevisions(draftId: string): Array<{
    id: string;
    version: number;
    draftHash: string;
    actorId: string;
    changes: DraftFieldChange[];
    createdAt: string;
  }> {
    const rows = this.db
      .prepare(
        'SELECT id, version, draft_hash, actor_id, changes_json, created_at FROM draft_revisions WHERE draft_id = ? ORDER BY version ASC',
      )
      .all(draftId) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      version: Number(r.version),
      draftHash: String(r.draft_hash),
      actorId: String(r.actor_id),
      changes: JSON.parse(String(r.changes_json)) as DraftFieldChange[],
      createdAt: String(r.created_at),
    }));
  }

  public list(params: {
    state?: OperationState;
    search?: string;
    page: number;
    pageSize: number;
  }): { items: DraftSummary[]; total: number } {
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (params.state) {
      conditions.push('state = ?');
      args.push(params.state);
    }
    if (params.search && params.search.trim()) {
      conditions.push('(name LIKE ? OR sku LIKE ? OR COALESCE(sender_name, \'\') LIKE ?)');
      const pattern = `%${params.search.trim()}%`;
      args.push(pattern, pattern, pattern);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM drafts ${where}`)
      .get(...args) as { cnt: number };

    const offset = (params.page - 1) * params.pageSize;
    const rows = this.db
      .prepare(
        `SELECT id, operation_id, version, state, name, sku, product_format,
                price, cost_price, total_quantity, variation_count,
                blocking_issue_count, warning_issue_count, confidence,
                sender_name, bling_parent_product_id, created_at, updated_at
         FROM drafts ${where}
         ORDER BY updated_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, params.pageSize, offset) as Array<Record<string, unknown>>;

    return {
      items: rows.map((r) => ({
        id: String(r.id),
        operationId: String(r.operation_id),
        version: Number(r.version),
        state: r.state as OperationState,
        name: String(r.name),
        sku: String(r.sku),
        productFormat: r.product_format as 'S' | 'V',
        price: Number(r.price),
        costPrice: Number(r.cost_price),
        totalQuantity: Number(r.total_quantity),
        variationCount: Number(r.variation_count),
        blockingIssueCount: Number(r.blocking_issue_count),
        warningIssueCount: Number(r.warning_issue_count),
        confidence: r.confidence as 'HIGH' | 'MEDIUM' | 'LOW',
        senderName: r.sender_name === null ? null : String(r.sender_name),
        blingParentProductId:
          r.bling_parent_product_id === null ? null : Number(r.bling_parent_product_id),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      })),
      total: totalRow.cnt,
    };
  }
}

function extractDraftStats(draft: ProductDraft) {
  const totalQuantity =
    draft.productFormat === 'V'
      ? draft.variations.reduce((acc, v) => acc + v.quantity, 0)
      : draft.quantity;
  const variationCount = draft.variations.length;
  const blockingIssueCount = draft.validationIssues.filter((i) => i.blocking).length;
  const warningIssueCount = draft.validationIssues.filter((i) => i.severity === 'WARNING').length;
  return { totalQuantity, variationCount, blockingIssueCount, warningIssueCount };
}

// ============================================================================
// Operation Steps Repository (Durable Saga Checkpoint Log)
// ============================================================================

export type OperationStepStatus = 'PENDING' | 'IN_PROGRESS' | 'SUCCEEDED' | 'FAILED' | 'SKIPPED';

export interface OperationStepRecord {
  id: string;
  operationId: string;
  stepType: string;
  targetKey: string;
  status: OperationStepStatus;
  blingId: number | null;
  payload: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

export class OperationStepsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public upsertStep(params: {
    operationId: string;
    stepType: string;
    targetKey: string;
    status: OperationStepStatus;
    blingId?: number | null;
    payload?: Record<string, unknown> | null;
    result?: Record<string, unknown> | null;
    errorCode?: string | null;
    errorMessage?: string | null;
  }): OperationStepRecord {
    const now = new Date().toISOString();
    const existing = this.getStep(params.operationId, params.stepType, params.targetKey);

    if (!existing) {
      const id = crypto.randomUUID();
      this.db
        .prepare(
          `INSERT INTO operation_steps (
            id, operation_id, step_type, target_key, status, bling_id,
            payload_json, result_json, error_code, error_message, attempts, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          params.operationId,
          params.stepType,
          params.targetKey,
          params.status,
          params.blingId ?? null,
          params.payload ? JSON.stringify(params.payload) : null,
          params.result ? JSON.stringify(params.result) : null,
          params.errorCode ?? null,
          params.errorMessage ?? null,
          now,
          now,
        );
      return this.getStep(params.operationId, params.stepType, params.targetKey)!;
    }

    const attempts =
      params.status === 'IN_PROGRESS' ? existing.attempts + 1 : existing.attempts;

    this.db
      .prepare(
        `UPDATE operation_steps
         SET status = ?, bling_id = ?, payload_json = ?, result_json = ?,
             error_code = ?, error_message = ?, attempts = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        params.status,
        params.blingId !== undefined ? params.blingId : existing.blingId,
        params.payload !== undefined
          ? params.payload
            ? JSON.stringify(params.payload)
            : null
          : existing.payload
            ? JSON.stringify(existing.payload)
            : null,
        params.result !== undefined
          ? params.result
            ? JSON.stringify(params.result)
            : null
          : existing.result
            ? JSON.stringify(existing.result)
            : null,
        params.errorCode !== undefined ? params.errorCode : existing.errorCode,
        params.errorMessage !== undefined ? params.errorMessage : existing.errorMessage,
        attempts,
        now,
        existing.id,
      );

    return this.getStep(params.operationId, params.stepType, params.targetKey)!;
  }

  public getStep(
    operationId: string,
    stepType: string,
    targetKey: string,
  ): OperationStepRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM operation_steps WHERE operation_id = ? AND step_type = ? AND target_key = ?',
      )
      .get(operationId, stepType, targetKey) as Record<string, unknown> | undefined;
    return row ? mapStepRow(row) : null;
  }

  public listByOperation(operationId: string): OperationStepRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM operation_steps WHERE operation_id = ? ORDER BY created_at ASC')
      .all(operationId) as Array<Record<string, unknown>>;
    return rows.map(mapStepRow);
  }
}

function mapStepRow(row: Record<string, unknown>): OperationStepRecord {
  return {
    id: String(row.id),
    operationId: String(row.operation_id),
    stepType: String(row.step_type),
    targetKey: String(row.target_key),
    status: row.status as OperationStepStatus,
    blingId: row.bling_id === null ? null : Number(row.bling_id),
    payload: row.payload_json ? (JSON.parse(String(row.payload_json)) as Record<string, unknown>) : null,
    result: row.result_json ? (JSON.parse(String(row.result_json)) as Record<string, unknown>) : null,
    errorCode: row.error_code === null ? null : String(row.error_code),
    errorMessage: row.error_message === null ? null : String(row.error_message),
    attempts: Number(row.attempts ?? 1),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

// ============================================================================
// SKU Reservations Repository
// ============================================================================

export type SkuReservationStatus = 'RESERVED' | 'COMMITTED' | 'RELEASED';

export interface SkuReservationRecord {
  sku: string;
  prefix: string;
  sequenceNumber: number | null;
  draftId: string;
  operationId: string;
  status: SkuReservationStatus;
  reservedAt: string;
  expiresAt: string | null;
  committedAt: string | null;
  releasedAt: string | null;
}

export class SkuReservationsRepository {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Atomically reserves a set of SKUs for a draft.
   * Fails if any SKU is currently RESERVED (and unexpired) or COMMITTED by another draft.
   * COMMITTED SKUs can NEVER be reused even by the same or another draft.
   */
  public reserveSkusAtomic(params: {
    draftId: string;
    operationId: string;
    entries: Array<{ sku: string; prefix: string; sequenceNumber: number | null }>;
    expiresAt: string | null;
  }): void {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const entry of params.entries) {
        const upper = entry.sku.trim().toUpperCase();
        const existing = this.db
          .prepare('SELECT * FROM sku_reservations WHERE sku_upper = ?')
          .get(upper) as Record<string, unknown> | undefined;

        if (existing) {
          const status = String(existing.status) as SkuReservationStatus;
          const ownerDraftId = String(existing.draft_id);
          const exp = existing.expires_at ? String(existing.expires_at) : null;
          const isExpired = exp !== null && Date.parse(exp) <= Date.now();

          if (status === 'COMMITTED') {
            throw new Error(`SKU "${entry.sku}" was already committed and cannot be reused`);
          }
          if (status === 'RESERVED' && ownerDraftId !== params.draftId && !isExpired) {
            throw new Error(
              `SKU "${entry.sku}" is already reserved by draft ${ownerDraftId}`,
            );
          }

          this.db
            .prepare(
              `UPDATE sku_reservations
               SET sku = ?, prefix = ?, sequence_number = ?, draft_id = ?, operation_id = ?,
                   status = 'RESERVED', reserved_at = ?, expires_at = ?, released_at = NULL
               WHERE sku_upper = ?`,
            )
            .run(
              entry.sku.trim(),
              entry.prefix,
              entry.sequenceNumber,
              params.draftId,
              params.operationId,
              now,
              params.expiresAt,
              upper,
            );
        } else {
          this.db
            .prepare(
              `INSERT INTO sku_reservations (
                sku, sku_upper, prefix, sequence_number, draft_id, operation_id,
                status, reserved_at, expires_at, committed_at, released_at
              ) VALUES (?, ?, ?, ?, ?, ?, 'RESERVED', ?, ?, NULL, NULL)`,
            )
            .run(
              entry.sku.trim(),
              upper,
              entry.prefix,
              entry.sequenceNumber,
              params.draftId,
              params.operationId,
              now,
              params.expiresAt,
            );
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Returns all SKUs that are either COMMITTED or actively RESERVED (unexpired).
   */
  public getOccupiedSkus(excludeDraftId?: string): SkuReservationRecord[] {
    const now = new Date().toISOString();
    const rows = excludeDraftId
      ? (this.db
          .prepare(
            `SELECT * FROM sku_reservations
             WHERE status = 'COMMITTED'
                OR (status = 'RESERVED' AND draft_id != ? AND (expires_at IS NULL OR expires_at > ?))`,
          )
          .all(excludeDraftId, now) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT * FROM sku_reservations
             WHERE status = 'COMMITTED'
                OR (status = 'RESERVED' AND (expires_at IS NULL OR expires_at > ?))`,
          )
          .all(now) as Array<Record<string, unknown>>);

    return rows.map(mapSkuReservationRow);
  }

  public getByDraftId(draftId: string): SkuReservationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sku_reservations WHERE draft_id = ?')
      .all(draftId) as Array<Record<string, unknown>>;
    return rows.map(mapSkuReservationRow);
  }

  public markCommittedForDraft(draftId: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE sku_reservations
         SET status = 'COMMITTED', committed_at = ?, expires_at = NULL
         WHERE draft_id = ? AND status = 'RESERVED'`,
      )
      .run(now, draftId);
    return Number(res.changes);
  }

  /**
   * Releases ONLY RESERVED rows for a draft (on cancellation or recalculation).
   * COMMITTED rows are NEVER modified or released!
   */
  public releaseReservedForDraft(draftId: string): string[] {
    const now = new Date().toISOString();
    const rows = this.db
      .prepare(`SELECT sku FROM sku_reservations WHERE draft_id = ? AND status = 'RESERVED'`)
      .all(draftId) as Array<{ sku: string }>;

    if (rows.length === 0) return [];

    this.db
      .prepare(
        `UPDATE sku_reservations
         SET status = 'RELEASED', released_at = ?
         WHERE draft_id = ? AND status = 'RESERVED'`,
      )
      .run(now, draftId);

    return rows.map((r) => r.sku);
  }
}

function mapSkuReservationRow(row: Record<string, unknown>): SkuReservationRecord {
  return {
    sku: String(row.sku),
    prefix: String(row.prefix),
    sequenceNumber: row.sequence_number === null ? null : Number(row.sequence_number),
    draftId: String(row.draft_id),
    operationId: String(row.operation_id),
    status: row.status as SkuReservationStatus,
    reservedAt: String(row.reserved_at),
    expiresAt: row.expires_at === null ? null : String(row.expires_at),
    committedAt: row.committed_at === null ? null : String(row.committed_at),
    releasedAt: row.released_at === null ? null : String(row.released_at),
  };
}

// ============================================================================
// Audit Events Repository (STRICTLY APPEND-ONLY — NO UPDATE/DELETE METHODS)
// ============================================================================

export class AuditEventsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public append(event: AuditEvent): AuditEvent {
    this.db
      .prepare(
        `INSERT INTO audit_events (
          id, correlation_id, operation_id, draft_id, event_type, actor_type,
          actor_id, previous_state, next_state, summary, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.correlationId,
        event.operationId,
        event.draftId,
        event.eventType,
        event.actorType,
        event.actorId,
        event.previousState,
        event.nextState,
        event.summary,
        JSON.stringify(event.metadata ?? {}),
        event.createdAt,
      );
    return event;
  }

  public listByOperation(operationId: string): AuditEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_events WHERE operation_id = ? ORDER BY seq ASC')
      .all(operationId) as Array<Record<string, unknown>>;
    return rows.map(mapAuditRow);
  }

  public listByCorrelation(correlationId: string): AuditEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_events WHERE correlation_id = ? ORDER BY seq ASC')
      .all(correlationId) as Array<Record<string, unknown>>;
    return rows.map(mapAuditRow);
  }

  public listRecent(limit = 100): AuditEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_events ORDER BY seq DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapAuditRow);
  }
}

function mapAuditRow(row: Record<string, unknown>): AuditEvent {
  return {
    id: String(row.id),
    correlationId: String(row.correlation_id),
    operationId: row.operation_id === null ? null : String(row.operation_id),
    draftId: row.draft_id === null ? null : String(row.draft_id),
    eventType: row.event_type as AuditEvent['eventType'],
    actorType: row.actor_type as AuditEvent['actorType'],
    actorId: String(row.actor_id),
    previousState: row.previous_state === null ? null : (row.previous_state as OperationState),
    nextState: row.next_state === null ? null : (row.next_state as OperationState),
    summary: String(row.summary),
    metadata: JSON.parse(String(row.metadata_json || '{}')) as Record<string, unknown>,
    createdAt: String(row.created_at),
  };
}

// ============================================================================
// Bling Token Store (Implements BlingTokenStore from apps/backend/src/bling/types.ts)
// ============================================================================

export class SqliteBlingTokenStore implements BlingTokenStore {
  constructor(private readonly db: DatabaseSync) {}

  public async getToken(accountKey = 'default'): Promise<BlingEncryptedTokenRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM bling_tokens WHERE account_key = ?')
      .get(accountKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      accountKey: String(row.account_key),
      connectionState: row.connection_state as BlingOAuthConnectionState,
      accessTokenCiphertext: String(row.access_token_ciphertext),
      refreshTokenCiphertext: String(row.refresh_token_ciphertext),
      tokenType: String(row.token_type),
      scope: String(row.scope),
      expiresAt: String(row.expires_at),
      refreshExpiresAt: row.refresh_expires_at === null ? null : String(row.refresh_expires_at),
      lastRefreshedAt: row.last_refreshed_at === null ? null : String(row.last_refreshed_at),
      lastError: row.last_error === null ? null : String(row.last_error),
      updatedAt: String(row.updated_at),
    };
  }

  public async saveToken(record: BlingEncryptedTokenRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO bling_tokens (
          account_key, connection_state, access_token_ciphertext, refresh_token_ciphertext,
          token_type, scope, expires_at, refresh_expires_at, last_refreshed_at, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_key) DO UPDATE SET
          connection_state = excluded.connection_state,
          access_token_ciphertext = excluded.access_token_ciphertext,
          refresh_token_ciphertext = excluded.refresh_token_ciphertext,
          token_type = excluded.token_type,
          scope = excluded.scope,
          expires_at = excluded.expires_at,
          refresh_expires_at = excluded.refresh_expires_at,
          last_refreshed_at = excluded.last_refreshed_at,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at`,
      )
      .run(
        record.accountKey,
        record.connectionState,
        record.accessTokenCiphertext,
        record.refreshTokenCiphertext,
        record.tokenType,
        record.scope,
        record.expiresAt,
        record.refreshExpiresAt,
        record.lastRefreshedAt,
        record.lastError,
        record.updatedAt,
      );
  }

  public async updateConnectionState(
    accountKey: string,
    state: BlingOAuthConnectionState,
    lastError: string | null,
  ): Promise<void> {
    const now = new Date().toISOString();
    const existing = await this.getToken(accountKey);
    if (existing) {
      this.db
        .prepare(
          'UPDATE bling_tokens SET connection_state = ?, last_error = ?, updated_at = ? WHERE account_key = ?',
        )
        .run(state, lastError, now, accountKey);
    } else {
      await this.saveToken({
        accountKey,
        connectionState: state,
        accessTokenCiphertext: '',
        refreshTokenCiphertext: '',
        tokenType: 'Bearer',
        scope: '',
        expiresAt: new Date(0).toISOString(),
        refreshExpiresAt: null,
        lastRefreshedAt: null,
        lastError,
        updatedAt: now,
      });
    }
  }

  public async deleteToken(accountKey = 'default'): Promise<void> {
    this.db.prepare('DELETE FROM bling_tokens WHERE account_key = ?').run(accountKey);
  }

  public async saveOAuthState(record: BlingOAuthStateRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO oauth_states (state, created_at, expires_at, used_at, metadata_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        record.state,
        record.createdAt,
        record.expiresAt,
        record.usedAt,
        record.metadata ? JSON.stringify(record.metadata) : null,
      );
  }

  public async consumeOAuthState(state: string): Promise<BlingOAuthStateRecord | null> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT * FROM oauth_states WHERE state = ?')
        .get(state) as Record<string, unknown> | undefined;

      if (!row) {
        this.db.exec('COMMIT');
        return null;
      }
      if (row.used_at !== null) {
        this.db.exec('COMMIT');
        return null;
      }
      const expiresAt = String(row.expires_at);
      if (Date.now() > Date.parse(expiresAt)) {
        this.db.prepare('DELETE FROM oauth_states WHERE state = ?').run(state);
        this.db.exec('COMMIT');
        return null;
      }

      const usedAt = new Date().toISOString();
      this.db
        .prepare('UPDATE oauth_states SET used_at = ? WHERE state = ? AND used_at IS NULL')
        .run(usedAt, state);
      this.db.exec('COMMIT');

      return {
        state: String(row.state),
        createdAt: String(row.created_at),
        expiresAt,
        usedAt,
        metadata: row.metadata_json
          ? (JSON.parse(String(row.metadata_json)) as Record<string, unknown>)
          : undefined,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

// ============================================================================
// Ingest Dedup & Nonce Replay Repository
// ============================================================================

export interface IngestDedupRecord {
  messageId: string;
  idempotencyKey: string;
  instance: string;
  operationId: string;
  draftId: string | null;
  payloadHash: string;
  createdAt: string;
}

export class IngestDedupRepository {
  constructor(private readonly db: DatabaseSync) {}

  public getByMessageId(messageId: string): IngestDedupRecord | null {
    const row = this.db
      .prepare('SELECT * FROM ingest_dedup WHERE message_id = ?')
      .get(messageId) as Record<string, unknown> | undefined;
    return row ? mapDedupRow(row) : null;
  }

  public getByIdempotencyKey(idempotencyKey: string): IngestDedupRecord | null {
    const row = this.db
      .prepare('SELECT * FROM ingest_dedup WHERE idempotency_key = ?')
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row ? mapDedupRow(row) : null;
  }

  public record(entry: IngestDedupRecord): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO ingest_dedup (
          message_id, idempotency_key, instance, operation_id, draft_id, payload_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.messageId,
        entry.idempotencyKey,
        entry.instance,
        entry.operationId,
        entry.draftId,
        entry.payloadHash,
        entry.createdAt,
      );
  }

  public updateDraftId(messageId: string, draftId: string): void {
    this.db
      .prepare('UPDATE ingest_dedup SET draft_id = ? WHERE message_id = ?')
      .run(draftId, messageId);
  }

  /**
   * SQLite-backed nonce replay check.
   * Returns:
   * - 'NEW' if nonce was newly stored
   * - 'SAME_PAYLOAD_RETRY' if exact same nonce & payloadHash already recorded (safe n8n retry -> dedup)
   * - 'REPLAY_MISMATCH' if same nonce was used with a DIFFERENT payload (attack!)
   */
  public checkAndRecordNonce(
    nonce: string,
    payloadHash: string,
    ttlSeconds: number,
  ): 'NEW' | 'SAME_PAYLOAD_RETRY' | 'REPLAY_MISMATCH' {
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Opportunistically prune expired nonces
      this.db.prepare('DELETE FROM ingest_nonces WHERE expires_at <= ?').run(nowIso);

      const existing = this.db
        .prepare('SELECT payload_hash FROM ingest_nonces WHERE nonce = ?')
        .get(nonce) as { payload_hash: string } | undefined;

      if (existing) {
        this.db.exec('COMMIT');
        return existing.payload_hash === payloadHash ? 'SAME_PAYLOAD_RETRY' : 'REPLAY_MISMATCH';
      }

      this.db
        .prepare(
          'INSERT INTO ingest_nonces (nonce, payload_hash, expires_at, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(nonce, payloadHash, expiresAt, nowIso);
      this.db.exec('COMMIT');
      return 'NEW';
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

function mapDedupRow(row: Record<string, unknown>): IngestDedupRecord {
  return {
    messageId: String(row.message_id),
    idempotencyKey: String(row.idempotency_key),
    instance: String(row.instance),
    operationId: String(row.operation_id),
    draftId: row.draft_id === null ? null : String(row.draft_id),
    payloadHash: String(row.payload_hash),
    createdAt: String(row.created_at),
  };
}

// ============================================================================
// Operator Sessions Repository
// ============================================================================

export interface OperatorSessionRecord {
  id: string;
  tokenHash: string;
  csrfToken: string;
  username: string;
  role: 'admin' | 'operator';
  expiresAt: string;
  createdAt: string;
  lastSeenAt: string;
}

export class OperatorSessionsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(session: OperatorSessionRecord): OperatorSessionRecord {
    this.db
      .prepare(
        `INSERT INTO operator_sessions (
          id, token_hash, csrf_token, username, role, expires_at, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.tokenHash,
        session.csrfToken,
        session.username,
        session.role,
        session.expiresAt,
        session.createdAt,
        session.lastSeenAt,
      );
    return session;
  }

  public getByTokenHash(tokenHash: string): OperatorSessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM operator_sessions WHERE token_hash = ?')
      .get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) return null;
    const expiresAt = String(row.expires_at);
    if (Date.now() > Date.parse(expiresAt)) {
      this.deleteByTokenHash(tokenHash);
      return null;
    }
    return {
      id: String(row.id),
      tokenHash: String(row.token_hash),
      csrfToken: String(row.csrf_token),
      username: String(row.username),
      role: row.role as 'admin' | 'operator',
      expiresAt,
      createdAt: String(row.created_at),
      lastSeenAt: String(row.last_seen_at),
    };
  }

  public touch(tokenHash: string): void {
    this.db
      .prepare('UPDATE operator_sessions SET last_seen_at = ? WHERE token_hash = ?')
      .run(new Date().toISOString(), tokenHash);
  }

  public deleteByTokenHash(tokenHash: string): void {
    this.db.prepare('DELETE FROM operator_sessions WHERE token_hash = ?').run(tokenHash);
  }

  public pruneExpired(): number {
    const res = this.db
      .prepare('DELETE FROM operator_sessions WHERE expires_at <= ?')
      .run(new Date().toISOString());
    return Number(res.changes);
  }
}

// ============================================================================
// Aggregate Storage Container
// ============================================================================

export interface StorageRepositories {
  operations: OperationsRepository;
  drafts: DraftsRepository;
  operationSteps: OperationStepsRepository;
  skuReservations: SkuReservationsRepository;
  auditEvents: AuditEventsRepository;
  blingTokens: SqliteBlingTokenStore;
  ingestDedup: IngestDedupRepository;
  operatorSessions: OperatorSessionsRepository;
}

export function createStorageRepositories(db: DatabaseSync): StorageRepositories {
  return {
    operations: new OperationsRepository(db),
    drafts: new DraftsRepository(db),
    operationSteps: new OperationStepsRepository(db),
    skuReservations: new SkuReservationsRepository(db),
    auditEvents: new AuditEventsRepository(db),
    blingTokens: new SqliteBlingTokenStore(db),
    ingestDedup: new IngestDedupRepository(db),
    operatorSessions: new OperatorSessionsRepository(db),
  };
}
