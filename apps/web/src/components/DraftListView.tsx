import type { BlingOAuthStatusResponse, DraftSummary, OperationState } from '@byjoyce/shared';
import {
  AlertCircle,
  ArrowRight,
  Ban,
  CheckCircle2,
  Inbox,
  RefreshCw,
  Search,
  Send,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiClientError, apiClient } from '../api/client';
import { formatBRL, formatDateTime } from '../lib/format';
import { BatchSendModal } from './BatchSendModal';
import { OperationStateBadge } from './StatusBadge';

interface DraftListViewProps {
  blingStatus?: BlingOAuthStatusResponse | null;
  onOpenDraft: (draftId: string) => void;
  onOpenOperation: (operationId: string) => void;
}

const STATUS_FILTERS: ReadonlyArray<{ label: string; value: OperationState | 'ALL' }> = [
  { label: 'Todos', value: 'ALL' },
  { label: 'Revisão', value: 'NEEDS_REVIEW' },
  { label: 'Prontos', value: 'DRAFT_READY' },
  { label: 'Publicados', value: 'COMPLETED' },
  { label: 'Parcial', value: 'PARTIAL_SUCCESS' },
  { label: 'Falhos', value: 'FAILED' },
  { label: 'Cancelados', value: 'CANCELLED' },
];

const SELECTABLE_FOR_BATCH = new Set<OperationState>(['NEEDS_REVIEW', 'DRAFT_READY']);

function renderOperationAction(item: DraftSummary, onOpenOperation: (id: string) => void) {
  if (item.blingParentProductId) {
    return (
      <button
        type="button"
        className="btn btn-xs btn-ghost mono"
        style={{ padding: '2px 6px', color: 'var(--status-success-ink)' }}
        onClick={(e) => {
          e.stopPropagation();
          onOpenOperation(item.operationId);
        }}
      >
        <CheckCircle2 size={12} />
        #{item.blingParentProductId}
      </button>
    );
  }

  if (
    item.state === 'FAILED' ||
    item.state === 'PARTIAL_SUCCESS' ||
    item.state === 'NEEDS_MANUAL_INTERVENTION'
  ) {
    return (
      <button
        type="button"
        className="btn btn-xs btn-danger"
        onClick={(e) => {
          e.stopPropagation();
          onOpenOperation(item.operationId);
        }}
      >
        Retomar
      </button>
    );
  }

  if (item.blockingIssueCount > 0) {
    return (
      <span style={{ fontSize: 12, color: 'var(--status-danger-ink)', fontWeight: 550 }}>
        {item.blockingIssueCount} {item.blockingIssueCount === 1 ? 'pendência' : 'pendências'}
      </span>
    );
  }

  return <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>—</span>;
}

export function DraftListView({
  blingStatus = null,
  onOpenDraft,
  onOpenOperation,
}: DraftListViewProps) {
  const [items, setItems] = useState<DraftSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 25;

  const [stateFilter, setStateFilter] = useState<OperationState | 'ALL'>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchFeedback, setBatchFeedback] = useState<string | null>(null);
  const [showBatchModal, setShowBatchModal] = useState(false);

  const loadDrafts = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.listDrafts({
        state: stateFilter === 'ALL' ? undefined : stateFilter,
        search: appliedSearch.trim() || undefined,
        page,
        pageSize,
      });
      setItems(res.items);
      setTotal(res.total);
      setSelectedIds((prev) => {
        const validIds = new Set(res.items.map((i) => i.id));
        const next = new Set<string>();
        for (const id of prev) {
          if (validIds.has(id)) next.add(id);
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Erro ao carregar rascunhos.');
    } finally {
      setLoading(false);
    }
  }, [stateFilter, appliedSearch, page]);

  useEffect(() => {
    void loadDrafts();
  }, [loadDrafts]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setPage(1);
      setAppliedSearch(searchInput);
    }, 260);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const selectableItems = useMemo(
    () => items.filter((i) => SELECTABLE_FOR_BATCH.has(i.state)),
    [items],
  );

  const selectedItems = useMemo(
    () => items.filter((i) => selectedIds.has(i.id)),
    [items, selectedIds],
  );

  const allSelectableChecked =
    selectableItems.length > 0 && selectableItems.every((i) => selectedIds.has(i.id));

  const toggleSelectAll = () => {
    if (allSelectableChecked) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(selectableItems.map((i) => i.id)));
    }
  };

  const toggleRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBatchRecalculateSku = async () => {
    if (selectedItems.length === 0) return;
    setBatchBusy(true);
    setBatchFeedback(null);
    let okCount = 0;
    let errCount = 0;
    for (const item of selectedItems) {
      try {
        await apiClient.recalculateSku(item.id, {
          expectedVersion: item.version,
          forceCatalogRescan: okCount === 0,
        });
        okCount += 1;
      } catch {
        errCount += 1;
      }
    }
    setBatchBusy(false);
    setBatchFeedback(
      errCount === 0
        ? `SKUs recalculados em ${okCount} rascunho(s).`
        : `SKUs recalculados: ${okCount} ok, ${errCount} erro(s).`,
    );
    await loadDrafts();
  };

  const handleBatchCancel = async () => {
    if (selectedItems.length === 0) return;
    setBatchBusy(true);
    setBatchFeedback(null);
    let okCount = 0;
    for (const item of selectedItems) {
      try {
        await apiClient.cancelDraft(item.id, {
          expectedVersion: item.version,
          reason: 'Cancelamento em lote pelo operador',
        });
        okCount += 1;
      } catch {
        // skip non-cancellable items
      }
    }
    setSelectedIds(new Set());
    setBatchBusy(false);
    setBatchFeedback(`${okCount} rascunho(s) cancelado(s).`);
    await loadDrafts();
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div>
      <div className="page-header" style={{ marginBottom: 14 }}>
        <h1 className="page-title">Rascunhos ({total})</h1>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => void loadDrafts()}
          disabled={loading}
        >
          <RefreshCw size={14} className={loading ? 'spin' : undefined} />
          Atualizar
        </button>
      </div>

      <div className="toolbar" style={{ marginBottom: 12 }}>
        <div className="filter-pills" role="group" aria-label="Filtrar por status">
          {STATUS_FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              className={`filter-pill ${stateFilter === f.value ? 'active' : ''}`}
              onClick={() => {
                setStateFilter(f.value);
                setPage(1);
              }}
            >
              {f.label}
            </button>
          ))}
        </div>

        <div className="search-box">
          <Search size={14} />
          <input
            type="search"
            className="input"
            placeholder="Buscar produto ou SKU…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            aria-label="Buscar rascunhos"
          />
        </div>
      </div>

      {selectedItems.length > 0 && (
        <div className="batch-bar">
          <span style={{ fontSize: 13, fontWeight: 600 }}>
            {selectedItems.length} selecionado(s)
          </span>
          <div className="action-group">
            <button
              type="button"
              className="btn btn-sm"
              disabled={batchBusy}
              onClick={() => void handleBatchRecalculateSku()}
            >
              <RefreshCw size={13} className={batchBusy ? 'spin' : undefined} />
              Recalcular SKUs
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={batchBusy}
              onClick={() => void handleBatchCancel()}
            >
              <Ban size={13} />
              Cancelar
            </button>
            <button
              type="button"
              className="btn btn-sm btn-approve"
              disabled={batchBusy}
              onClick={() => setShowBatchModal(true)}
            >
              <Send size={13} />
              Enviar Lote ao Bling
            </button>
          </div>
        </div>
      )}

      {batchFeedback && (
        <div className="banner banner-info" style={{ marginBottom: 12 }}>
          <span>{batchFeedback}</span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setBatchFeedback(null)}
          >
            Fechar
          </button>
        </div>
      )}

      {error && (
        <div className="banner banner-danger" style={{ marginBottom: 12 }} role="alert">
          <div className="banner-content">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
          <button type="button" className="btn btn-xs" onClick={() => void loadDrafts()}>
            Tentar novamente
          </button>
        </div>
      )}

      <div className="card">
        {loading && items.length === 0 ? (
          <div className="empty-state">
            <RefreshCw size={20} className="spin" />
            <p style={{ marginTop: 8 }}>Carregando…</p>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <Inbox size={26} />
            <h3>Nenhum rascunho</h3>
            <p style={{ margin: 0, fontSize: 13 }}>
              {stateFilter !== 'ALL' || appliedSearch
                ? 'Ajuste o filtro ou a busca.'
                : 'Mensagens enviadas pelo WhatsApp aparecerão aqui.'}
            </p>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th style={{ width: 38 }}>
                      <input
                        type="checkbox"
                        className="checkbox-input"
                        checked={allSelectableChecked}
                        disabled={selectableItems.length === 0}
                        onChange={toggleSelectAll}
                        aria-label="Selecionar todos elegíveis"
                      />
                    </th>
                    <th>Produto / SKU</th>
                    <th className="num-col">Var.</th>
                    <th className="num-col">Preço</th>
                    <th className="num-col">Estoque</th>
                    <th>Recebido</th>
                    <th>Status</th>
                    <th>Bling</th>
                    <th style={{ width: 28 }} />
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const selectable = SELECTABLE_FOR_BATCH.has(item.state);
                    const checked = selectedIds.has(item.id);
                    return (
                      <tr
                        key={item.id}
                        className="clickable"
                        onClick={() => onOpenDraft(item.id)}
                      >
                        <td onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            className="checkbox-input"
                            checked={checked}
                            disabled={!selectable}
                            onChange={() => toggleRow(item.id)}
                            aria-label={`Selecionar ${item.name}`}
                          />
                        </td>
                        <td>
                          <div style={{ fontWeight: 600, color: 'var(--ink-primary)' }}>
                            {item.name}
                          </div>
                          <div className="mono" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                            {item.sku}
                          </div>
                        </td>
                        <td className="num-col tabular">
                          {item.productFormat === 'V' ? item.variationCount : '—'}
                        </td>
                        <td className="num-col tabular" style={{ fontWeight: 550 }}>
                          {formatBRL(item.price)}
                        </td>
                        <td className="num-col tabular">{item.totalQuantity}</td>
                        <td className="tabular" style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                          {formatDateTime(item.createdAt)}
                        </td>
                        <td>
                          <OperationStateBadge state={item.state} />
                        </td>
                        <td>{renderOperationAction(item, onOpenOperation)}</td>
                        <td style={{ textAlign: 'right' }}>
                          <ArrowRight size={14} color="var(--ink-muted)" />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {total > pageSize && (
              <div
                style={{
                  padding: '10px 16px',
                  borderTop: '1px solid var(--border-subtle)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 12.5,
                  color: 'var(--ink-secondary)',
                }}
              >
                <span className="tabular">
                  {items.length} de {total} · página {page}/{totalPages}
                </span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    Anterior
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={page >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  >
                    Próxima
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {showBatchModal && (
        <BatchSendModal
          selectedDrafts={selectedItems}
          blingStatus={blingStatus}
          onClose={() => setShowBatchModal(false)}
          onCompleted={async () => {
            setSelectedIds(new Set());
            await loadDrafts();
          }}
        />
      )}
    </div>
  );
}
