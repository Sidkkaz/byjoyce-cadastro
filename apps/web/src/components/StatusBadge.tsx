import type { ConfidenceLevel, OperationState, StockSyncStatus } from '@byjoyce/shared';
import {
  CONFIDENCE_META,
  IN_PROGRESS_OPERATION_STATES,
  OPERATION_STATE_META,
  STOCK_STATUS_META,
} from '../lib/format';
import type { FieldOriginState } from '../lib/validation';

export function OperationStateBadge({ state }: { state: OperationState }) {
  const meta = OPERATION_STATE_META[state];
  const isLive = IN_PROGRESS_OPERATION_STATES.has(state);
  return (
    <span className={`badge badge-${meta.tone}`}>
      {isLive && <span className="status-dot pulsing" aria-hidden="true" />}
      {meta.label}
    </span>
  );
}

export function StockStatusBadge({ status }: { status: StockSyncStatus }) {
  const meta = STOCK_STATUS_META[status];
  return <span className={`badge badge-${meta.tone}`}>{meta.label}</span>;
}

export function ConfidenceBadge({ confidence }: { confidence: ConfidenceLevel }) {
  const meta = CONFIDENCE_META[confidence];
  return <span className={`badge badge-${meta.tone}`}>{meta.label}</span>;
}

export function FieldOriginBadge({
  origin,
  onRestore,
  restoreLabel = 'Restaurar padrão',
  disabled = false,
}: {
  origin: FieldOriginState;
  onRestore?: () => void;
  restoreLabel?: string;
  disabled?: boolean;
}) {
  if (origin === 'none') return null;

  if (origin === 'inherited') {
    return <span className="origin-tag inherited">Herdado</span>;
  }

  if (origin === 'pending') {
    return <span className="origin-tag pending">Pendente</span>;
  }

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <span className="origin-tag overridden">Sobrescrito</span>
      {onRestore && !disabled && (
        <button type="button" className="restore-link" onClick={onRestore}>
          {restoreLabel}
        </button>
      )}
    </span>
  );
}
