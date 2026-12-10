import {
  APPROVABLE_STATES,
  EDITABLE_STATES,
  type BlingOAuthStatusResponse,
  type DepositOption,
  type ProductDraft,
  type ValidateDraftResponse,
} from '@byjoyce/shared';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  Ban,
  CheckCircle2,
  Lock,
  RefreshCw,
  Save,
  Send,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiClientError, apiClient } from '../api/client';
import { formatDateTime } from '../lib/format';
import {
  buildPatchDraftPayload,
  countChangedFields,
  draftToEditableForm,
  parseIntegerInput,
  validateEditableDraft,
  type EditableDraftForm,
} from '../lib/validation';
import { ApproveConfirmModal } from './ApproveConfirmModal';
import { ParentProductCard } from './ParentProductCard';
import { OperationStateBadge } from './StatusBadge';
import { VariationsBatchTable } from './VariationsBatchTable';
import { WhatsAppContextSidebar } from './WhatsAppContextSidebar';

interface DraftReviewViewProps {
  draftId: string;
  blingStatus: BlingOAuthStatusResponse | null;
  onBack: () => void;
  onOpenOperation: (operationId: string) => void;
}

const NON_CANCELLABLE_STATES = new Set([
  'COMMITTING',
  'PRODUCTS_CREATED',
  'STOCK_SYNCING',
  'STOCK_VERIFYING',
  'COMPLETED',
  'CANCELLED',
]);

export function DraftReviewView({
  draftId,
  blingStatus,
  onBack,
  onOpenOperation,
}: DraftReviewViewProps) {
  const [draft, setDraft] = useState<ProductDraft | null>(null);
  const [form, setForm] = useState<EditableDraftForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [recalculating, setRecalculating] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [cancelReason, setCancelReason] = useState('');

  const [actionBanner, setActionBanner] = useState<{
    tone: 'success' | 'danger' | 'warning' | 'info';
    text: string;
    showReload?: boolean;
  } | null>(null);

  const [preparingApproval, setPreparingApproval] = useState(false);
  const [approveModalData, setApproveModalData] = useState<{
    draft: ProductDraft;
    validation: ValidateDraftResponse;
    deposits: DepositOption[];
    defaultDepositId: number | null;
  } | null>(null);
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);

  const applyLoadedDraft = useCallback((loaded: ProductDraft) => {
    setDraft(loaded);
    setForm(draftToEditableForm(loaded));
  }, []);

  const loadDraft = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await apiClient.getDraft(draftId);
      applyLoadedDraft(data);
    } catch (err) {
      setLoadError(err instanceof ApiClientError ? err.message : 'Erro ao carregar rascunho.');
    } finally {
      setLoading(false);
    }
  }, [draftId, applyLoadedDraft]);

  useEffect(() => {
    void loadDraft();
  }, [loadDraft]);

  const isEditable = draft ? EDITABLE_STATES.has(draft.state) : false;
  const isApprovable = draft ? APPROVABLE_STATES.has(draft.state) : false;
  const canCancel = draft ? !NON_CANCELLABLE_STATES.has(draft.state) : false;

  const changedCount = useMemo(() => {
    if (!draft || !form) return 0;
    return countChangedFields(draft, form);
  }, [draft, form]);

  const isDirty = changedCount > 0;

  const validationSummary = useMemo(() => {
    if (!draft || !form) {
      return {
        issues: [],
        blockingIssues: [],
        warnings: [],
        duplicateSkus: new Set<string>(),
        fieldErrors: new Map<string, string>(),
      };
    }
    return validateEditableDraft(form, draft.validationIssues, isDirty);
  }, [draft, form, isDirty]);

  const aggregatedVariationStock = useMemo(() => {
    if (!form) return 0;
    return form.variations.reduce((sum, v) => sum + (parseIntegerInput(v.quantity) || 0), 0);
  }, [form]);

  const updateForm = (updater: (prev: EditableDraftForm) => EditableDraftForm) => {
    setForm((prev) => (prev ? updater(prev) : prev));
  };

  const handleSave = async (): Promise<ProductDraft | null> => {
    if (!draft || !form || !isEditable) return null;
    setSaving(true);
    setActionBanner(null);
    try {
      const payload = buildPatchDraftPayload(draft, form);
      const updated = await apiClient.patchDraft(draft.id, payload);
      applyLoadedDraft(updated);
      setActionBanner({ tone: 'success', text: `Salvo (v${updated.version}).` });
      return updated;
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        setActionBanner({
          tone: 'danger',
          text: `${err.message} Recarregue a versão atual.`,
          showReload: true,
        });
      } else {
        setActionBanner({
          tone: 'danger',
          text: err instanceof Error ? err.message : 'Erro ao salvar alterações.',
        });
      }
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleRecalculateSku = async () => {
    if (!draft || !isEditable) return;
    setRecalculating(true);
    setActionBanner(null);
    try {
      let baseDraft = draft;
      if (isDirty && form) {
        const saved = await handleSave();
        if (!saved) return;
        baseDraft = saved;
      }
      const updated = await apiClient.recalculateSku(baseDraft.id, {
        expectedVersion: baseDraft.version,
        forceCatalogRescan: true,
      });
      applyLoadedDraft(updated);
      setActionBanner({
        tone: 'info',
        text: `SKU recalculado: ${updated.sku}`,
      });
    } catch (err) {
      setActionBanner({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Erro ao recalcular SKU.',
      });
    } finally {
      setRecalculating(false);
    }
  };

  const handlePrepareApproval = async () => {
    if (!draft || !form || !isApprovable) return;
    if (validationSummary.blockingIssues.length > 0) return;

    setPreparingApproval(true);
    setActionBanner(null);
    setApproveError(null);

    try {
      let latestDraft = draft;
      if (isDirty && isEditable) {
        const saved = await handleSave();
        if (!saved) return;
        latestDraft = saved;
      }

      const [validationRes, depositsRes] = await Promise.all([
        apiClient.validateDraft(latestDraft.id),
        apiClient.listDeposits().catch(() => ({ items: [], defaultDepositId: null })),
      ]);

      applyLoadedDraft(validationRes.draft);

      if (!validationRes.valid || validationRes.blockingIssues.length > 0) {
        setActionBanner({
          tone: 'danger',
          text: `Corrija ${validationRes.blockingIssues.length} pendência(s) antes de enviar.`,
        });
        return;
      }

      setApproveModalData({
        draft: validationRes.draft,
        validation: validationRes,
        deposits: depositsRes.items,
        defaultDepositId: depositsRes.defaultDepositId,
      });
    } catch (err) {
      setActionBanner({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Erro ao preparar envio.',
      });
    } finally {
      setPreparingApproval(false);
    }
  };

  const handleConfirmApprove = async (params: { depositId?: number; notes?: string }) => {
    if (!approveModalData) return;
    setApproving(true);
    setApproveError(null);
    try {
      const res = await apiClient.approveDraft(approveModalData.draft.id, {
        expectedVersion: approveModalData.validation.version,
        expectedDraftHash: approveModalData.validation.draftHash,
        depositId: params.depositId,
        notes: params.notes,
      });
      setApproveModalData(null);
      onOpenOperation(res.operationId);
    } catch (err) {
      setApproveError(
        err instanceof ApiClientError
          ? `${err.message} (${err.code})`
          : 'Erro ao enviar rascunho ao Bling.',
      );
    } finally {
      setApproving(false);
    }
  };

  const handleConfirmCancel = async () => {
    if (!draft) return;
    setCancelling(true);
    try {
      const updated = await apiClient.cancelDraft(draft.id, {
        expectedVersion: draft.version,
        reason: cancelReason.trim() || undefined,
      });
      applyLoadedDraft(updated);
      setShowCancelModal(false);
      setActionBanner({ tone: 'info', text: 'Rascunho cancelado.' });
    } catch (err) {
      setActionBanner({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Erro ao cancelar.',
      });
      setShowCancelModal(false);
    } finally {
      setCancelling(false);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <div className="empty-state">
          <RefreshCw size={20} className="spin" />
          <p style={{ marginTop: 8 }}>Carregando…</p>
        </div>
      </div>
    );
  }

  if (loadError || !draft || !form) {
    return (
      <div>
        <button type="button" className="btn btn-sm btn-ghost" onClick={onBack} style={{ marginBottom: 12 }}>
          <ArrowLeft size={14} />
          Voltar
        </button>
        <div className="banner banner-danger">
          <div className="banner-content">
            <AlertCircle size={15} />
            <span>{loadError ?? 'Rascunho não encontrado.'}</span>
          </div>
          <button type="button" className="btn btn-xs" onClick={() => void loadDraft()}>
            Tentar novamente
          </button>
        </div>
      </div>
    );
  }

  const approveDisabled =
    !isApprovable ||
    preparingApproval ||
    saving ||
    validationSummary.blockingIssues.length > 0 ||
    validationSummary.duplicateSkus.size > 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Compact Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onBack} style={{ padding: '4px 8px' }}>
            <ArrowLeft size={15} />
          </button>
          <h1 className="page-title" style={{ fontSize: 19 }}>{form.name || 'Sem nome'}</h1>
          <OperationStateBadge state={draft.state} />
          <span className="mono" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
            {form.sku} · v{draft.version}
          </span>
        </div>

        <div className="action-group" style={{ gap: 8 }}>
          <button type="button" className="btn btn-sm" onClick={() => onOpenOperation(draft.operationId)}>
            <Activity size={13} />
            Auditoria
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void loadDraft()} title="Recarregar">
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {!isEditable && (
        <div className="banner banner-info" role="status">
          <div className="banner-content">
            <Lock size={15} />
            <span>
              Edição bloqueada (<span className="mono">{draft.state}</span>)
              {draft.approvedBy ? ` · aprovado por ${draft.approvedBy} em ${formatDateTime(draft.approvedAt)}` : ''}
            </span>
          </div>
          <button type="button" className="btn btn-xs btn-primary" onClick={() => onOpenOperation(draft.operationId)}>
            Ver resultado
          </button>
        </div>
      )}

      {actionBanner && (
        <div className={`banner banner-${actionBanner.tone}`} role="status">
          <div className="banner-content">
            {actionBanner.tone === 'success' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
            <span>{actionBanner.text}</span>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            {actionBanner.showReload && (
              <button type="button" className="btn btn-xs" onClick={() => void loadDraft()}>
                Recarregar
              </button>
            )}
            <button type="button" className="btn btn-xs btn-ghost" onClick={() => setActionBanner(null)}>
              Fechar
            </button>
          </div>
        </div>
      )}

      {/* 2-Column Workspace */}
      <div className="review-layout">
        <div className="review-main">
          <ParentProductCard
            draft={draft}
            form={form}
            isEditable={isEditable}
            recalculating={recalculating}
            fieldErrors={validationSummary.fieldErrors}
            aggregatedVariationStock={aggregatedVariationStock}
            onUpdateForm={updateForm}
            onRecalculateSku={() => void handleRecalculateSku()}
          />

          <VariationsBatchTable
            form={form}
            isEditable={isEditable}
            duplicateSkus={validationSummary.duplicateSkus}
            fieldErrors={validationSummary.fieldErrors}
            onUpdateForm={updateForm}
          />
        </div>

        <WhatsAppContextSidebar
          draft={draft}
          form={form}
          blockingIssues={validationSummary.blockingIssues}
          warnings={validationSummary.warnings}
        />
      </div>

      {/* Sticky Footer Action Bar */}
      <div className="sticky-action-bar">
        <div className="sticky-action-inner">
          <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
            {isDirty ? (
              <strong style={{ color: 'var(--accent-brand)' }}>
                {changedCount} alteração(ões) não salva(s)
              </strong>
            ) : (
              <span>
                {form.productFormat === 'V'
                  ? `1 pai + ${form.variations.length} variações · ${aggregatedVariationStock} un`
                  : `Produto simples · ${parseIntegerInput(form.quantity) || 0} un`}
              </span>
            )}
          </div>

          <div className="action-group">
            {canCancel && (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={cancelling || saving || preparingApproval}
                onClick={() => setShowCancelModal(true)}
              >
                <Ban size={13} />
                Cancelar
              </button>
            )}

            {isEditable && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={!isDirty || saving || preparingApproval}
                onClick={() => void handleSave()}
              >
                <Save size={13} />
                {saving ? 'Salvando…' : 'Salvar'}
              </button>
            )}

            <button
              type="button"
              className="btn btn-approve"
              disabled={approveDisabled}
              onClick={() => void handlePrepareApproval()}
            >
              <Send size={14} />
              {preparingApproval ? 'Validando…' : 'PRONTO PARA ENVIAR AO BLING'}
            </button>
          </div>
        </div>
      </div>

      {approveModalData && (
        <ApproveConfirmModal
          draft={approveModalData.draft}
          validation={approveModalData.validation}
          deposits={approveModalData.deposits}
          defaultDepositId={approveModalData.defaultDepositId}
          blingStatus={blingStatus}
          submitting={approving}
          error={approveError}
          onClose={() => {
            if (!approving) setApproveModalData(null);
          }}
          onConfirm={handleConfirmApprove}
        />
      )}

      {showCancelModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget && !cancelling) setShowCancelModal(false);
          }}
        >
          <div className="modal-dialog" style={{ maxWidth: 440 }}>
            <div className="modal-header">
              <h2 className="card-title">Cancelar Rascunho</h2>
            </div>
            <div className="modal-body">
              <div className="field-group">
                <label htmlFor="cancel-reason" className="field-label">
                  Motivo (opcional)
                </label>
                <input
                  id="cancel-reason"
                  type="text"
                  className="input"
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" disabled={cancelling} onClick={() => setShowCancelModal(false)}>
                Voltar
              </button>
              <button
                type="button"
                className="btn btn-danger-solid"
                disabled={cancelling}
                onClick={() => void handleConfirmCancel()}
              >
                {cancelling ? 'Cancelando…' : 'Confirmar cancelamento'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
