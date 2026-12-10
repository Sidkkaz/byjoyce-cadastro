import type { OperationRecord, OperationState } from '@byjoyce/shared';
import { Activity, AlertCircle, ArrowRight, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ApiClientError, apiClient } from '../api/client';
import { formatDateTime } from '../lib/format';
import { OperationStateBadge } from './StatusBadge';

interface OperationsListViewProps {
  onOpenOperation: (operationId: string) => void;
  onOpenDraft: (draftId: string) => void;
}

const OP_FILTERS: ReadonlyArray<{ label: string; value: OperationState | 'ALL' }> = [
  { label: 'Todas', value: 'ALL' },
  { label: 'Publicadas', value: 'COMPLETED' },
  { label: 'Sucesso parcial', value: 'PARTIAL_SUCCESS' },
  { label: 'Falhas', value: 'FAILED' },
  { label: 'Intervenção manual', value: 'NEEDS_MANUAL_INTERVENTION' },
  { label: 'Em envio', value: 'COMMITTING' },
];

export function OperationsListView({ onOpenOperation, onOpenDraft }: OperationsListViewProps) {
  const [items, setItems] = useState<OperationRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 20;
  const [stateFilter, setStateFilter] = useState<OperationState | 'ALL'>('ALL');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.listOperations({
        state: stateFilter === 'ALL' ? undefined : stateFilter,
        page,
        pageSize,
      });
      setItems(res.items);
      setTotal(res.total);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Erro ao listar operações.');
    } finally {
      setLoading(false);
    }
  }, [stateFilter, page]);

  useEffect(() => {
    void load();
  }, [load]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Operações &amp; Trilha de Auditoria</h1>
          <p className="page-subtitle">
            Acompanhe envios ao Bling, conferências de estoque, divergências e histórico completo.
          </p>
        </div>
        <button type="button" className="btn" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} className={loading ? 'spin' : undefined} />
          Atualizar
        </button>
      </div>

      <div className="toolbar">
        <div className="filter-pills">
          {OP_FILTERS.map((f) => (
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
      </div>

      {error && (
        <div className="banner banner-danger" style={{ marginBottom: 16 }}>
          <div className="banner-content">
            <AlertCircle size={16} />
            <span>{error}</span>
          </div>
        </div>
      )}

      <div className="card">
        {loading && items.length === 0 ? (
          <div className="empty-state">
            <RefreshCw size={22} className="spin" />
            <p style={{ marginTop: 10 }}>Carregando operações…</p>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <Activity size={28} />
            <h3>Nenhuma operação encontrada</h3>
            <p style={{ margin: 0, fontSize: 13 }}>
              As operações registradas aparecerão aqui com trilha completa de auditoria.
            </p>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Operação / Correlação</th>
                    <th>Status</th>
                    <th>Produto Bling</th>
                    <th>Tentativas</th>
                    <th>Último erro</th>
                    <th>Atualizado em</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {items.map((op) => (
                    <tr
                      key={op.id}
                      className="clickable"
                      onClick={() => onOpenOperation(op.id)}
                    >
                      <td>
                        <div className="mono" style={{ fontWeight: 600 }}>
                          {op.id}
                        </div>
                        <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                          corr: {op.correlationId}
                        </div>
                      </td>
                      <td>
                        <OperationStateBadge state={op.state} />
                      </td>
                      <td className="mono">
                        {op.blingParentProductId ? `#${op.blingParentProductId}` : '—'}
                      </td>
                      <td className="tabular">{op.retryCount}</td>
                      <td style={{ maxWidth: 280 }}>
                        {op.lastErrorMessage ? (
                          <span style={{ fontSize: 12, color: 'var(--status-danger-ink)' }}>
                            {op.lastErrorMessage}
                          </span>
                        ) : (
                          <span style={{ color: 'var(--ink-muted)' }}>—</span>
                        )}
                      </td>
                      <td className="tabular" style={{ fontSize: 12.5 }}>
                        {formatDateTime(op.updatedAt)}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          {op.draftId && (
                            <button
                              type="button"
                              className="btn btn-xs"
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenDraft(op.draftId!);
                              }}
                            >
                              Rascunho
                            </button>
                          )}
                          <ArrowRight size={15} color="var(--ink-muted)" />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {total > pageSize && (
              <div
                style={{
                  padding: '12px 16px',
                  borderTop: '1px solid var(--border-subtle)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 12.5,
                  color: 'var(--ink-secondary)',
                }}
              >
                <span className="tabular">
                  Página {page} de {totalPages} ({total} operações)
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
    </div>
  );
}
