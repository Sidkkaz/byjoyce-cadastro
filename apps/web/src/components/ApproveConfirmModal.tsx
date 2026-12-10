import type {
  BlingOAuthStatusResponse,
  DepositOption,
  ProductDraft,
  ValidateDraftResponse,
} from '@byjoyce/shared';
import { AlertCircle, CheckCircle2, Package, Send, Warehouse, X } from 'lucide-react';
import { useState } from 'react';
import { formatBRL } from '../lib/format';

interface ApproveConfirmModalProps {
  draft: ProductDraft;
  validation: ValidateDraftResponse;
  deposits: DepositOption[];
  defaultDepositId: number | null;
  blingStatus: BlingOAuthStatusResponse | null;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (params: { depositId?: number; notes?: string }) => Promise<void>;
}

export function ApproveConfirmModal({
  draft,
  validation,
  deposits,
  defaultDepositId,
  blingStatus,
  submitting,
  error,
  onClose,
  onConfirm,
}: ApproveConfirmModalProps) {
  const initialDeposit =
    draft.depositId ??
    defaultDepositId ??
    deposits.find((d) => d.padrao)?.id ??
    deposits[0]?.id ??
    undefined;

  const [selectedDepositId, setSelectedDepositId] = useState<string>(
    initialDeposit ? String(initialDeposit) : '',
  );
  const [notes, setNotes] = useState('');

  const isVariationProduct = draft.productFormat === 'V';
  const totalStock = isVariationProduct
    ? draft.variations.reduce((acc, v) => acc + v.quantity, 0)
    : draft.quantity;

  const blingConnected =
    blingStatus?.connected === true && blingStatus.connectionState === 'CONNECTED';

  const selectedDepositObj = deposits.find((d) => String(d.id) === selectedDepositId);

  const handleConfirmClick = async () => {
    const parsedDeposit = selectedDepositId ? Number.parseInt(selectedDepositId, 10) : undefined;
    await onConfirm({
      depositId: Number.isFinite(parsedDeposit) ? parsedDeposit : undefined,
      notes: notes.trim() || undefined,
    });
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="approve-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div className="modal-dialog">
        <div className="modal-header">
          <div>
            <h2 id="approve-modal-title" className="card-title">
              <Send size={17} />
              Confirmação Final — Envio ao Bling API v3
            </h2>
            <p className="card-subtitle">
              Revise o resumo abaixo. Ao confirmar, o rascunho será bloqueado e enviado ao Bling.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={onClose}
            disabled={submitting}
            aria-label="Fechar modal"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {!blingConnected && (
            <div className="banner banner-danger" role="alert">
              <div className="banner-content">
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>
                  O Bling não está conectado ou precisa de reconexão OAuth. Conecte pelo topo do
                  painel antes de confirmar o envio.
                </span>
              </div>
            </div>
          )}

          {error && (
            <div className="banner banner-danger" role="alert">
              <div className="banner-content">
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{error}</span>
              </div>
            </div>
          )}

          {validation.warnings.length > 0 && (
            <div className="banner banner-warning">
              <div className="banner-content">
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>
                    {validation.warnings.length}{' '}
                    {validation.warnings.length === 1
                      ? 'alerta não bloqueante'
                      : 'alertas não bloqueantes'}
                    :
                  </strong>
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                    {validation.warnings.map((w, i) => (
                      <li key={`${w.code}-${i}`} style={{ fontSize: 12.5 }}>
                        {w.message}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          )}

          {/* Summary KPI strip */}
          <div className="kpi-grid" style={{ marginBottom: 0 }}>
            <div className="kpi-card">
              <div className="kpi-label">Produto-pai</div>
              <div className="kpi-value">1</div>
              <div className="kpi-sub mono">{draft.sku}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Variações</div>
              <div className="kpi-value">{isVariationProduct ? draft.variations.length : 0}</div>
              <div className="kpi-sub">
                {isVariationProduct ? 'Formato V (com variações)' : 'Formato S (simples)'}
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Estoque a lançar</div>
              <div className="kpi-value">{totalStock}</div>
              <div className="kpi-sub">
                {totalStock > 0 ? 'Balanço (operação B) + conferência' : 'Sem lançamento inicial'}
              </div>
            </div>
          </div>

          {/* Deposit selector */}
          <div className="field-group">
            <label htmlFor="approve-deposit-select" className="field-label">
              <Warehouse size={13} />
              Depósito para lançamento do estoque
            </label>
            {deposits.length > 0 ? (
              <select
                id="approve-deposit-select"
                className="select"
                value={selectedDepositId}
                onChange={(e) => setSelectedDepositId(e.target.value)}
                disabled={submitting}
              >
                {deposits.map((dep) => (
                  <option key={dep.id} value={String(dep.id)}>
                    {dep.descricao} (#{dep.id}){dep.padrao ? ' — Padrão' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <div className="banner banner-warning" style={{ padding: '8px 12px' }}>
                <span>
                  Nenhum depósito listado no momento. O backend usará o depósito padrão configurado.
                </span>
              </div>
            )}
            {selectedDepositObj && (
              <span className="field-hint">
                Depósito selecionado: <strong>{selectedDepositObj.descricao}</strong> (ID{' '}
                <span className="mono">{selectedDepositObj.id}</span>).
              </span>
            )}
          </div>

          {/* SKUs list */}
          <div>
            <div className="field-label" style={{ marginBottom: 6 }}>
              <Package size={13} />
              SKUs que serão enviados ao Bling ({1 + (isVariationProduct ? draft.variations.length : 0)})
            </div>
            <div
              className="table-wrap"
              style={{
                border: '1px solid var(--border-subtle)',
                borderRadius: 'var(--radius-sm)',
                maxHeight: 220,
                overflowY: 'auto',
              }}
            >
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Tipo</th>
                    <th>SKU</th>
                    <th>Descrição / Variação</th>
                    <th className="num-col">Preço</th>
                    <th className="num-col">Estoque</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <span className="badge badge-neutral">Pai</span>
                    </td>
                    <td className="mono" style={{ fontWeight: 600 }}>
                      {draft.sku}
                    </td>
                    <td>{draft.name}</td>
                    <td className="num-col tabular">{formatBRL(draft.price)}</td>
                    <td className="num-col tabular">
                      {isVariationProduct ? (
                        <span style={{ color: 'var(--ink-muted)' }}>0 (por variação)</span>
                      ) : (
                        draft.quantity
                      )}
                    </td>
                  </tr>
                  {isVariationProduct &&
                    draft.variations.map((v) => (
                      <tr key={v.id}>
                        <td>
                          <span className="badge badge-info">Variação</span>
                        </td>
                        <td className="mono" style={{ fontWeight: 600 }}>
                          {v.sku}
                        </td>
                        <td>{v.blingVariationName}</td>
                        <td className="num-col tabular">{formatBRL(v.price)}</td>
                        <td className="num-col tabular" style={{ fontWeight: 600 }}>
                          {v.quantity}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="field-group">
            <label htmlFor="approve-notes" className="field-label">
              Observação da aprovação (opcional)
            </label>
            <input
              id="approve-notes"
              type="text"
              className="input"
              maxLength={500}
              placeholder="Ex.: Conferido com foto do WhatsApp e etiqueta física"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              disabled={submitting}
            />
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 11.5,
              color: 'var(--ink-muted)',
            }}
          >
            <CheckCircle2 size={13} color="var(--accent-approve)" />
            <span>
              Validação no servidor aprovada · Revisão{' '}
              <span className="mono">v{validation.version}</span> · Hash{' '}
              <span className="mono">{validation.draftHash.slice(0, 12)}</span>
            </span>
          </div>
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn"
            onClick={onClose}
            disabled={submitting}
          >
            Voltar à revisão
          </button>
          <button
            type="button"
            className="btn btn-approve"
            onClick={handleConfirmClick}
            disabled={submitting || !blingConnected || !validation.valid}
          >
            <Send size={15} />
            {submitting ? 'Enviando ao Bling…' : 'Confirmar e enviar ao Bling'}
          </button>
        </div>
      </div>
    </div>
  );
}
