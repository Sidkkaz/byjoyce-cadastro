import type { DraftSummary, OperationState } from '@byjoyce/shared';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Inbox,
  Layers,
  RefreshCw,
  Search,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ApiClientError, apiClient } from '../api/client';
import { formatBRL, formatDateTime } from '../lib/format';
import { ConfidenceBadge, OperationStateBadge } from './StatusBadge';

interface DraftListViewProps {
  onOpenDraft: (draftId: string) => void;
  onOpenOperation: (operationId: string) => void;
}

const STATUS_FILTERS: ReadonlyArray<{ label: string; value: OperationState | 'ALL' }> = [
  { label: 'Todos', value: 'ALL' },
  { label: 'Revisão pendente', value: 'NEEDS_REVIEW' },
  { label: 'Pronto p/ revisão', value: 'DRAFT_READY' },
  { label: 'Enviando', value: 'COMMITTING' },
  { label: 'Publicados', value: 'COMPLETED' },
  { label: 'Sucesso parcial', value: 'PARTIAL_SUCCESS' },
  { label: 'Falhou', value: 'FAILED' },
  { label: 'Intervenção manual', value: 'NEEDS_MANUAL_INTERVENTION' },
  { label: 'Cancelados', value: 'CANCELLED' },
];

function renderLastOperationResult(item: DraftSummary, onOpenOperation: (id: string) => void) {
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
        title="Ver resultado e trilha de auditoria"
      >
        <CheckCircle2 size={13} />
        Bling #{item.blingParentProductId}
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
        Ver falha / retomar
      </button>
    );
  }

  if (
    item.state === 'APPROVED' ||
    item.state === 'COMMITTING' ||
    item.state === 'PRODUCTS_CREATED' ||
    item.state === 'STOCK_SYNCING' ||
    item.state === 'STOCK_VERIFYING'
  ) {
    return (
      <button
        type="button"
        className="btn btn-xs"
        onClick={(e) => {
          e.stopPropagation();
          onOpenOperation(item.operationId);
        }}
      >
        Acompanhar envio
      </button>
    );
  }

  if (item.blockingIssueCount > 0) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--status-danger-ink)', fontWeight: 550 }}>
        <AlertCircle size={13} />
        {item.blockingIssueCount} {item.blockingIssueCount === 1 ? 'pendência' : 'pendências'}
      </span>
    );
  }

  if (item.warningIssueCount > 0) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--status-warning-ink)', fontWeight: 550 }}>
        <AlertTriangle size={13} />
        {item.warningIssueCount} {item.warningIssueCount === 1 ? 'alerta' : 'alertas'}
      </span>
    );
  }

  return <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Aguardando aprovação</span>;
}

export function DraftListView({ onOpenDraft, onOpenOperation }: DraftListViewProps) {
  const [items, setItems] = useState<DraftSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 20;

  const [stateFilter, setStateFilter] = useState<OperationState | 'ALL'>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError('Erro ao carregar rascunhos recebidos.');
      }
    } finally {
      setLoading(false);
    }
  }, [stateFilter, appliedSearch, page]);

  useEffect(() => {
    void loadDrafts();
  }, [loadDrafts]);

  // Debounce search input
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setPage(1);
      setAppliedSearch(searchInput);
    }, 280);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Rascunhos Recebidos do WhatsApp</h1>
          <p className="page-subtitle">
            Revise dados, SKUs, variações e estoque antes de autorizar o envio ao Bling API v3.
          </p>
        </div>
        <button
          type="button"
          className="btn"
          onClick={() => void loadDrafts()}
          disabled={loading}
        >
          <RefreshCw size={15} className={loading ? 'spin' : undefined} />
          Atualizar
        </button>
      </div>

      <div className="toolbar">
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
          <Search size={15} />
          <input
            type="search"
            className="input"
            placeholder="Buscar por produto, SKU ou remetente…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            aria-label="Buscar rascunhos"
          />
        </div>
      </div>

      {error && (
        <div className="banner banner-danger" style={{ marginBottom: 16 }} role="alert">
          <div className="banner-content">
            <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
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
            <RefreshCw size={22} className="spin" />
            <p style={{ marginTop: 10 }}>Carregando rascunhos…</p>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <Inbox size={28} />
            <h3>Nenhum rascunho encontrado</h3>
            <p style={{ margin: 0, fontSize: 13 }}>
              {stateFilter !== 'ALL' || appliedSearch
                ? 'Ajuste os filtros ou a busca para visualizar outros rascunhos.'
                : 'Assim que mensagens de cadastro chegarem do WhatsApp, elas aparecerão aqui para revisão.'}
            </p>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Produto / SKU</th>
                    <th>Variações</th>
                    <th className="num-col">Preço</th>
                    <th className="num-col">Estoque total</th>
                    <th>Recebido em</th>
                    <th>Status</th>
                    <th>Última operação</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr
                      key={item.id}
                      className="clickable"
                      onClick={() => onOpenDraft(item.id)}
                    >
                      <td>
                        <div style={{ fontWeight: 600, color: 'var(--ink-primary)' }}>
                          {item.name}
                        </div>
                        <div
                          style={{
                            marginTop: 3,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            flexWrap: 'wrap',
                            fontSize: 12,
                            color: 'var(--ink-muted)',
                          }}
                        >
                          <span className="mono">{item.sku}</span>
                          <ConfidenceBadge confidence={item.confidence} />
                        </div>
                      </td>
                      <td>
                        {item.productFormat === 'V' ? (
                          <span
                            className="tabular"
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 550 }}
                          >
                            <Layers size={14} color="var(--ink-muted)" />
                            {item.variationCount}{' '}
                            {item.variationCount === 1 ? 'variação' : 'variações'}
                          </span>
                        ) : (
                          <span style={{ color: 'var(--ink-muted)', fontSize: 12.5 }}>
                            Simples (0)
                          </span>
                        )}
                      </td>
                      <td className="num-col tabular" style={{ fontWeight: 550 }}>
                        {formatBRL(item.price)}
                      </td>
                      <td className="num-col tabular">{item.totalQuantity}</td>
                      <td>
                        <div className="tabular" style={{ fontSize: 13 }}>
                          {formatDateTime(item.createdAt)}
                        </div>
                        {item.senderName && (
                          <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                            {item.senderName}
                          </div>
                        )}
                      </td>
                      <td>
                        <OperationStateBadge state={item.state} />
                      </td>
                      <td>{renderLastOperationResult(item, onOpenOperation)}</td>
                      <td style={{ textAlign: 'right' }}>
                        <ArrowRight size={15} color="var(--ink-muted)" />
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
                  Mostrando {items.length} de {total} rascunhos (página {page} de {totalPages})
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
