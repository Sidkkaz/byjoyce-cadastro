import type { ProductDraft, ValidationIssue } from '@byjoyce/shared';
import { AlertCircle, AlertTriangle, MessageSquare } from 'lucide-react';
import { formatBRL, safeExternalHttpUrl } from '../lib/format';
import { parseIntegerInput, type EditableDraftForm } from '../lib/validation';

interface WhatsAppContextSidebarProps {
  draft: ProductDraft;
  form: EditableDraftForm;
  blockingIssues: ValidationIssue[];
  warnings: ValidationIssue[];
}

export function WhatsAppContextSidebar({
  draft,
  form,
  blockingIssues,
  warnings,
}: WhatsAppContextSidebarProps) {
  const totalStock =
    form.productFormat === 'V'
      ? form.variations.reduce((acc, v) => acc + (parseIntegerInput(v.quantity) || 0), 0)
      : parseIntegerInput(form.quantity) || 0;

  const saleNum = Number.parseFloat(form.price.replace(',', '.')) || 0;
  const costNum = Number.parseFloat(form.costPrice.replace(',', '.')) || 0;
  const margin = saleNum > 0 && costNum > 0 ? `${Math.round(((saleNum - costNum) / saleNum) * 100)}%` : '—';

  return (
    <aside className="review-sidebar" aria-label="Resumo e contexto">
      <div className="kpi-strip">
        <div className="kpi-cell">
          <div className="kpi-label">Var.</div>
          <div className="kpi-value tabular">{form.variations.length}</div>
        </div>
        <div className="kpi-cell">
          <div className="kpi-label">Estoque</div>
          <div className="kpi-value tabular">{totalStock}</div>
        </div>
        <div className="kpi-cell">
          <div className="kpi-label">Margem</div>
          <div className="kpi-value tabular">{margin}</div>
        </div>
      </div>

      {blockingIssues.length > 0 && (
        <div className="banner banner-danger" role="alert" style={{ padding: '10px 12px' }}>
          <div className="banner-content" style={{ flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 650, fontSize: 12.5 }}>
              <AlertCircle size={14} />
              {blockingIssues.length} bloqueio(s)
            </div>
            <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12 }}>
              {blockingIssues.map((issue, idx) => (
                <li key={`${issue.code}-${issue.field}-${idx}`}>{issue.message}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="banner banner-warning" style={{ padding: '10px 12px' }}>
          <div className="banner-content" style={{ flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 650, fontSize: 12.5 }}>
              <AlertTriangle size={14} />
              {warnings.length} alerta(s)
            </div>
            <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12 }}>
              {warnings.map((w, idx) => (
                <li key={`${w.code}-${w.field}-${idx}`}>{w.message}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <section className="card">
        <div className="card-header" style={{ padding: '10px 14px' }}>
          <h3 className="card-title" style={{ fontSize: 13 }}>
            <MessageSquare size={14} />
            WhatsApp ({draft.senderName ?? 'Operador'})
          </h3>
          <span className="tabular" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
            {formatBRL(saleNum)}
          </span>
        </div>
        <div className="card-body" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <pre className="whatsapp-snippet" style={{ fontSize: 12, padding: 10 }}>
            {draft.rawMessageText}
          </pre>
          {draft.media.map((m, idx) => {
            const safeUrl = safeExternalHttpUrl(m.url);
            if (!safeUrl) return null;
            return (
              <a
                key={`${m.sha256 ?? idx}`}
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-xs"
                style={{ alignSelf: 'flex-start' }}
              >
                Abrir foto #{idx + 1}
              </a>
            );
          })}
        </div>
      </section>
    </aside>
  );
}
