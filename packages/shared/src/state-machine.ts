import { z } from 'zod';

export const OPERATION_STATES = [
  'RECEIVED',
  'PARSING',
  'DRAFT_READY',
  'NEEDS_REVIEW',
  'APPROVED',
  'COMMITTING',
  'PRODUCTS_CREATED',
  'STOCK_SYNCING',
  'STOCK_VERIFYING',
  'COMPLETED',
  'FAILED',
  'PARTIAL_SUCCESS',
  'CANCELLED',
  'EXPIRED',
  'NEEDS_MANUAL_INTERVENTION',
] as const;

export const OperationStateSchema = z.enum(OPERATION_STATES);
export type OperationState = z.infer<typeof OperationStateSchema>;

export const STOCK_SYNC_STATUSES = [
  'PENDING',
  'POSTED',
  'VERIFIED',
  'MISMATCH',
  'FAILED',
  'SKIPPED',
] as const;

export const StockSyncStatusSchema = z.enum(STOCK_SYNC_STATUSES);
export type StockSyncStatus = z.infer<typeof StockSyncStatusSchema>;

/**
 * Explicit, finite state machine for a product registration operation.
 * Transitions outside this table MUST be rejected by the persistence layer.
 */
export const ALLOWED_TRANSITIONS: Record<OperationState, readonly OperationState[]> = {
  RECEIVED: ['PARSING', 'FAILED', 'CANCELLED'],
  PARSING: ['DRAFT_READY', 'NEEDS_REVIEW', 'FAILED', 'CANCELLED'],
  DRAFT_READY: ['NEEDS_REVIEW', 'APPROVED', 'CANCELLED', 'EXPIRED'],
  NEEDS_REVIEW: ['DRAFT_READY', 'APPROVED', 'CANCELLED', 'EXPIRED'],
  APPROVED: ['COMMITTING', 'CANCELLED'],
  COMMITTING: ['PRODUCTS_CREATED', 'FAILED', 'PARTIAL_SUCCESS', 'NEEDS_MANUAL_INTERVENTION'],
  PRODUCTS_CREATED: ['STOCK_SYNCING', 'COMPLETED', 'FAILED', 'PARTIAL_SUCCESS', 'NEEDS_MANUAL_INTERVENTION'],
  STOCK_SYNCING: ['STOCK_VERIFYING', 'PARTIAL_SUCCESS', 'FAILED', 'NEEDS_MANUAL_INTERVENTION'],
  STOCK_VERIFYING: ['COMPLETED', 'PARTIAL_SUCCESS', 'NEEDS_MANUAL_INTERVENTION'],
  COMPLETED: [],
  FAILED: ['PARSING', 'DRAFT_READY', 'NEEDS_REVIEW', 'COMMITTING', 'CANCELLED'],
  PARTIAL_SUCCESS: [
    'COMMITTING',
    'PRODUCTS_CREATED',
    'STOCK_SYNCING',
    'STOCK_VERIFYING',
    'COMPLETED',
    'FAILED',
    'NEEDS_MANUAL_INTERVENTION',
    'CANCELLED',
  ],
  CANCELLED: [],
  EXPIRED: ['DRAFT_READY', 'NEEDS_REVIEW'],
  NEEDS_MANUAL_INTERVENTION: [
    'COMMITTING',
    'PRODUCTS_CREATED',
    'STOCK_SYNCING',
    'STOCK_VERIFYING',
    'COMPLETED',
    'CANCELLED',
  ],
};

export const TERMINAL_STATES: ReadonlySet<OperationState> = new Set<OperationState>([
  'COMPLETED',
  'CANCELLED',
]);

export const EDITABLE_STATES: ReadonlySet<OperationState> = new Set<OperationState>([
  'DRAFT_READY',
  'NEEDS_REVIEW',
]);

export const APPROVABLE_STATES: ReadonlySet<OperationState> = new Set<OperationState>([
  'DRAFT_READY',
  'NEEDS_REVIEW',
]);

export const RECOVERABLE_STATES: ReadonlySet<OperationState> = new Set<OperationState>([
  'FAILED',
  'PARTIAL_SUCCESS',
  'NEEDS_MANUAL_INTERVENTION',
]);

export function canTransition(from: OperationState, to: OperationState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export class InvalidStateTransitionError extends Error {
  public readonly from: OperationState;
  public readonly to: OperationState;

  constructor(from: OperationState, to: OperationState, reason?: string) {
    super(
      reason
        ? `Invalid state transition ${from} -> ${to}: ${reason}`
        : `Invalid state transition ${from} -> ${to}`,
    );
    this.name = 'InvalidStateTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function assertValidTransition(from: OperationState, to: OperationState, reason?: string): void {
  if (!canTransition(from, to)) {
    throw new InvalidStateTransitionError(from, to, reason);
  }
}
