import type {
  BlingOAuthStatusResponse,
  DepositOption,
  DraftSummary,
  StockConsistencyReport,
  ValidateDraftResponse,
} from '@byjoyce/shared';
import { AlertCircle, CheckCircle2, RefreshCw, Send, Warehouse, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ApiClientError, apiClient } from '../api/client';
import { formatBRL } from '../lib/format';

interface BatchSendModalProps {
  selectedDrafts: DraftSummary[];
  blingStatus: BlingOAuthStatusResponse | null;
  onClose: () => void;
  onCompleted: () => Promise<void>;
}

interface BatchItemState {
  summary: DraftSummary;
  validation?: ValidateDraftResponse;
  status: 'validating' | 'ready' | 'blocked' | 'sending' | 'sent' | 'error';
  message?: string;
  operationId?: string;
  blingProductId?: number | null;
  stockReport?: StockConsistencyReport | null;
}

export function BatchSendModal({
  selectedDrafts,
  blingStatus,
  onClose,
  onCompleted,
}: BatchSendModalProps) {
  const [items, setItems] = useState<BatchItemState[]>(() =>
    selectedDrafts.map((summary) => ({ summary, status: 'validating' })),
  );
  const [deposits, setDeposits] = useState<DepositOption[]>([]);
  const [selectedDepositId, setSelectedDepositId] = useState<string>('');
  const [notes, setNotes] = useState('');
  const [preparing, setPreparing] = useState(true);
  const [sending, setSending] = useState(false);
  const [finished, setFinished] = useState(false);

  const blingConnected =
    blingStatus?.connected === true && blingStatus.connectionState === 'CONNECTED';

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [depRes, validations] = await Promise.all([
          apiClient.listDeposits().catch(() => ({ items: [], defaultDepositId: null })),
          Promise.all(
            selectedDrafts.map(async (d) => {
              try {
                const v = await apiClient.validateDraft(d.id);
                return { id: d.id, validation: v, error: null as string | null };
              } catch (err) {
                return {
                  id: d.id,
                  validation: null,
                  error: err instanceof Error ? err.message : 'Erro ao validar',
                };
              }
            }),
          ),
        ]);

        if (!active) return;

        setDeposits(depRes.items);
        const initialDep =
          depRes.defaultDepositId ??
          depRes.items.find((d) => d.padrao)?.id ??
          depRes.items[0]?.id;
        if (initialDep) setSelectedDepositId(String(initialDep));

        setItems(
          selectedDrafts.map((summary) => {
            const match = validations.find((v) => v.id === summary.id);
            if (!match || match.error || !match.validation) {
              return {
                summary,
                status: 'blocked',
                message: match?.error ?? 'Falha na validação.',
              };
            }
            const v = match.validation;
            if (!v.valid || v.blockingIssues.length > 0) {
              return {
                summary,
                validation: v,
                status: 'blocked',
                message: v.blockingIssues[0]?.message ?? `${v.blockingIssues.length} pendência(s).`,
              };
            }
            return { summary, validation: v, status: 'ready' };
          }),
        );
      } finally {
        if (active) setPreparing(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [selectedDrafts]);

  const readyItems = items.filter((i) => i.status === 'ready');
  const sentItems = items.filter((i) => i.status === 'sent');
  const errorItems = items.filter((i) => i.status === 'error');
  const blockedCount = items.filter((i) => i.status === 'blocked').length;
  const totalEligible = items.filter((i) => i.status !== 'blocked').length;
  const processedCount = sentItems.length + errorItems.length;
  const progressPct =
    totalEligible > 0 ? Math.round((processedCount / totalEligible) * 100) : 0;

  const totalVariations = items
    .filter((i) => i.status === 'ready' || i.status === 'sending' || i.status === 'sent')
    .reduce((acc, i) => acc + i.summary.variationCount, 0);
  const totalStock = items
    .filter((i) => i.status === 'ready' || i.status === 'sending' || i.status === 'sent')
    .reduce((acc, i) => acc + i.summary.totalQuantity, 0);
  const verifiedStockCount = sentItems.reduce(
    (acc, i) =>
      acc +
      (i.stockReport?.items.filter(
        (x) => x.status === 'VERIFIED' || x.status === 'CORRECTED',
      ).length ?? 0),
    0,
  );
  const totalDivergences = sentItems.reduce(
    (acc, i) => acc + (i.stockReport?.divergencesFound ?? 0),
    0,
  );

  const handleStartBatch = async () => {
    if (readyItems.length === 0 || !blingConnected) return;
    setSending(true);
    const depositId = selectedDepositId ? Number.parseInt(selectedDepositId, 10) : undefined;

    for (const item of items) {
      if (item.status !== 'ready' || !item.validation) continue;

      setItems((prev) =>
        prev.map((p) => (p.summary.id === item.summary.id ? { ...p, status: 'sending' } : p)),
      );

      try {
        const res = await apiClient.approveDraft(item.summary.id, {
          expectedVersion: item.validation.version,
          expectedDraftHash: item.validation.draftHash,
          depositId: Number.isFinite(depositId) ? depositId : undefined,
          notes: notes.trim() || undefined,
        });
        setItems((prev) =>
          prev.map((p) =>
            p.summary.id === item.summary.id
              ? {
                  ...p,
                  status: 'sent',
                  operationId: res.operationId,
                  blingProductId: res.blingParentProductId,
                  stockReport: res.stockReport ?? null,
                }
              : p,
          ),
        );
      } catch (err) {
        const msg =
          err instanceof ApiClientError
            ? `${err.message} (${err.code})`
            : 'Falha ao enviar para o Bling.';
        setItems((prev) =>
          prev.map((p) =>
            p.summary.id === item.summary.id ? { ...p, status: 'error', message: msg } : p,
          ),
        );
      }
    }

    setSending(false);
    setFinished(true);
    await onCompleted();
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="batch-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !sending) onClose();
      }}
    >
      <div className="modal-dialog">
        <div className="modal-header">
          <h2 id="batch-modal-title" className="card-title">
            <Send size={16} />
            Envio em Lote ({selectedDrafts.length})
          </h2>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={onClose}
            disabled={sending}
            aria-label="Fechar"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {!blingConnected && (
            <div className="banner banner-danger" role="alert">
              <div className="banner-content">
                <AlertCircle size={16} style={{ flexShrink: 0 }} />
                <span>Conecte sua conta Bling no topo antes de enviar o lote.</span>
              </div>
            </div>
          )}

          {(sending || finished) && (
            <div>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontSize: 12,
                  fontWeight: 600,
                  marginBottom: 6,
                }}
              >
                <span>
                  {sending
                    ? `Enviando e conferindo no Bling (${processedCount}/${totalEligible})…`
                    : `Concluído: ${sentItems.length} confirmado(s) no Bling${errorItems.length > 0 ? ` · ${errorItems.length} erro(s)` : ''}`}
                </span>
                <span className="tabular">{progressPct}%</span>
              </div>
              <div
                style={{
                  height: 8,
                  borderRadius: 999,
                  background: 'var(--bg-subtle)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${progressPct}%`,
                    height: '100%',
                    background:
                      errorItems.length > 0 ? 'var(--status-warning-ink)' : 'var(--accent-approve)',
                    transition: 'width 200ms ease',
                  }}
                />
              </div>
            </div>
          )}

          {finished && sentItems.length > 0 && (
            <div
              className={`banner ${errorItems.length > 0 || totalDivergences > 0 ? 'banner-warning' : 'banner-success'}`}
              role="status"
            >
              <div className="banner-content">
                <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
                <span>
                  Auditoria Bling: <strong>{sentItems.length}</strong> produto(s) pai,{' '}
                  <strong>{verifiedStockCount}</strong> saldo(s) conferido(s) via GET /saldos
                  {totalDivergences > 0 ? ` · ${totalDivergences} divergência(s) tratada(s)` : ''}.
                </span>
              </div>
            </div>
          )}

          <div className="kpi-strip">
            <div className="kpi-cell">
              <div className="kpi-label">Prontos / Enviados</div>
              <div className="kpi-value tabular">
                {finished ? `${sentItems.length} / ${items.length}` : `${readyItems.length} / ${items.length}`}
              </div>
            </div>
            <div className="kpi-cell">
              <div className="kpi-label">Variações</div>
              <div className="kpi-value tabular">{totalVariations}</div>
            </div>
            <div className="kpi-cell">
              <div className="kpi-label">Estoque total</div>
              <div className="kpi-value tabular">{totalStock} un</div>
            </div>
          </div>

          {!finished && (
            <div className="form-grid">
              <div className="field-group col-6">
                <label htmlFor="batch-deposit" className="field-label">
                  <Warehouse size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  Depósito de destino
                </label>
                <select
                  id="batch-deposit"
                  className="select"
                  value={selectedDepositId}
                  disabled={sending || deposits.length === 0}
                  onChange={(e) => setSelectedDepositId(e.target.value)}
                >
                  {deposits.length === 0 ? (
                    <option value="">Depósito padrão do Bling</option>
                  ) : (
                    deposits.map((d) => (
                      <option key={d.id} value={String(d.id)}>
                        {d.descricao} {d.padrao ? '(Padrão)' : ''}
                      </option>
                    ))
                  )}
                </select>
              </div>
              <div className="field-group col-6">
                <label htmlFor="batch-notes" className="field-label">
                  Observação do lote (opcional)
                </label>
                <input
                  id="batch-notes"
                  type="text"
                  className="input"
                  placeholder="Ex.: Lote 12/12"
                  value={notes}
                  disabled={sending}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </div>
            </div>
          )}

          <div className="table-wrap" style={{ border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Produto / SKU</th>
                  <th className="num-col">Var.</th>
                  <th className="num-col">Preço</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.summary.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{item.summary.name}</div>
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                        {item.summary.sku}
                      </div>
                      {item.stockReport && (
                        <div style={{ fontSize: 11.5, color: 'var(--status-success-ink)', marginTop: 2 }}>
                          Estoque conferido:{' '}
                          {
                            item.stockReport.items.filter(
                              (x) => x.status === 'VERIFIED' || x.status === 'CORRECTED',
                            ).length
                          }
                          /{item.stockReport.items.length}
                        </div>
                      )}
                      {item.message && (
                        <div style={{ fontSize: 11.5, color: 'var(--status-danger-ink)', marginTop: 2 }}>
                          {item.message}
                        </div>
                      )}
                    </td>
                    <td className="num-col tabular">{item.summary.variationCount}</td>
                    <td className="num-col tabular">{formatBRL(item.summary.price)}</td>
                    <td>
                      {item.status === 'validating' && (
                        <span className="badge badge-neutral">
                          <RefreshCw size={11} className="spin" /> Validando
                        </span>
                      )}
                      {item.status === 'ready' && (
                        <span className="badge badge-info">Pronto</span>
                      )}
                      {item.status === 'blocked' && (
                        <span className="badge badge-danger">Bloqueado</span>
                      )}
                      {item.status === 'sending' && (
                        <span className="badge badge-info">
                          <RefreshCw size={11} className="spin" /> Enviando
                        </span>
                      )}
                      {item.status === 'sent' && (
                        <span className="badge badge-success">
                          <CheckCircle2 size={11} />
                          {item.blingProductId ? `Bling #${item.blingProductId}` : 'Enviado'}
                        </span>
                      )}
                      {item.status === 'error' && (
                        <span className="badge badge-danger">Erro</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {blockedCount > 0 && !finished && (
            <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              Itens bloqueados não serão enviados e permanecem na fila para revisão individual.
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={onClose} disabled={sending}>
            {finished ? 'Fechar' : 'Cancelar'}
          </button>
          {!finished && (
            <button
              type="button"
              className="btn btn-approve"
              disabled={preparing || sending || readyItems.length === 0 || !blingConnected}
              onClick={() => void handleStartBatch()}
            >
              <Send size={14} />
              {sending ? 'Enviando lote…' : `Enviar ${readyItems.length} ao Bling`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
