import {
  APPROVABLE_STATES,
  DEFAULT_BYJOYCE_DOMAIN_CONFIG,
  EDITABLE_STATES,
  type BlingOAuthStatusResponse,
  type DepositOption,
  type ProductDraft,
  type ValidateDraftResponse,
} from '@byjoyce/shared';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Info,
  Layers,
  Lock,
  MessageSquare,
  Package,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiClientError, apiClient } from '../api/client';
import {
  FISCAL_ORIGIN_OPTIONS,
  formatBRL,
  formatDateTime,
  safeExternalHttpUrl,
} from '../lib/format';
import {
  buildPatchDraftPayload,
  countChangedFields,
  draftToEditableForm,
  formatBlingVariationPreview,
  getParentFieldOrigin,
  getVariationFieldOrigin,
  parseIntegerInput,
  validateEditableDraft,
  type EditableDraftForm,
  type EditableVariation,
} from '../lib/validation';
import { ApproveConfirmModal } from './ApproveConfirmModal';
import { ConfidenceBadge, FieldOriginBadge, OperationStateBadge } from './StatusBadge';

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

function suggestNextVariationSku(parentSku: string, existingSkus: string[], index: number): string {
  const base = parentSku.trim() || 'PRD-001';
  const existingSet = new Set(existingSkus.map((s) => s.trim().toUpperCase()));
  let seq = index + 1;
  let candidate = `${base} V${seq}`;
  while (existingSet.has(candidate.toUpperCase())) {
    seq += 1;
    candidate = `${base} V${seq}`;
  }
  return candidate;
}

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

  const [fiscalExpanded, setFiscalExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [recalculating, setRecalculating] = useState(false);
  const [validating, setValidating] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [cancelReason, setCancelReason] = useState('');

  const [actionBanner, setActionBanner] = useState<{
    tone: 'success' | 'danger' | 'warning' | 'info';
    text: string;
    showReload?: boolean;
  } | null>(null);

  // Approval confirmation modal state
  const [preparingApproval, setPreparingApproval] = useState(false);
  const [approveModalData, setApproveModalData] = useState<{
    draft: ProductDraft;
    validation: ValidateDraftResponse;
    deposits: DepositOption[];
    defaultDepositId: number | null;
  } | null>(null);
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);

  const validationBoxRef = useRef<HTMLDivElement | null>(null);

  const applyLoadedDraft = useCallback((loaded: ProductDraft) => {
    setDraft(loaded);
    setForm(draftToEditableForm(loaded));
    const hasFiscalIssue =
      !loaded.ncm ||
      loaded.origin === null ||
      loaded.origin === undefined ||
      loaded.validationIssues.some((i) =>
        ['ncm', 'origin', 'cest', 'netWeightKg', 'grossWeightKg', 'dimensionsCm'].includes(i.field),
      );
    if (hasFiscalIssue) {
      setFiscalExpanded(true);
    }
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
    return form.variations.reduce((sum, v) => {
      const q = parseIntegerInput(v.quantity);
      return sum + (Number.isFinite(q) && q > 0 ? q : 0);
    }, 0);
  }, [form]);

  const updateForm = (updater: (prev: EditableDraftForm) => EditableDraftForm) => {
    setForm((prev) => (prev ? updater(prev) : prev));
  };

  const restoreParentDefault = (field: string) => {
    const cfg = DEFAULT_BYJOYCE_DOMAIN_CONFIG;
    updateForm((prev) => {
      const next = {
        ...prev,
        restoreInheritedFields: Array.from(new Set([...prev.restoreInheritedFields, field])),
      };
      switch (field) {
        case 'brand':
          next.brand = cfg.brand;
          break;
        case 'unit':
          next.unit = cfg.unit;
          break;
        case 'ncm':
          next.ncm = cfg.ncm;
          break;
        case 'cest':
          next.cest = cfg.cest;
          break;
        case 'origin':
          next.origin = String(cfg.origin);
          break;
        case 'netWeightKg':
          next.netWeightKg = String(cfg.defaultWeightKg);
          break;
        case 'grossWeightKg':
          next.grossWeightKg = String(cfg.defaultWeightKg);
          break;
        case 'dimensionsCm':
          next.widthCm = String(cfg.dimensionsCm.width);
          next.heightCm = String(cfg.dimensionsCm.height);
          next.depthCm = String(cfg.dimensionsCm.depth);
          break;
        case 'itemsPerBox':
          next.itemsPerBox = String(cfg.itemsPerBox);
          break;
        case 'volumes':
          next.volumes = String(cfg.volumes);
          break;
        case 'crossDockingDays':
          next.crossDockingDays = String(cfg.crossDockingDays);
          break;
        case 'freeShipping':
          next.freeShipping = cfg.freeShipping;
          break;
        case 'shortDescription':
          next.shortDescription = cfg.shortDescription;
          break;
      }
      return next;
    });
  };

  const updateVariation = (
    localKey: string,
    updater: (v: EditableVariation) => EditableVariation,
  ) => {
    updateForm((prev) => ({
      ...prev,
      variations: prev.variations.map((v) => (v.localKey === localKey ? updater(v) : v)),
    }));
  };

  const handleAddVariation = () => {
    if (!form || !isEditable) return;
    const nextSku = suggestNextVariationSku(
      form.sku,
      [form.sku, ...form.variations.map((v) => v.sku)],
      form.variations.length,
    );
    const suffix = nextSku.startsWith(form.sku.trim())
      ? nextSku.slice(form.sku.trim().length).trim() || `V${form.variations.length + 1}`
      : `V${form.variations.length + 1}`;
    const newVar: EditableVariation = {
      localKey: `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sku: nextSku,
      skuSuffix: suffix,
      skuOrigin: 'OPERATOR_OVERRIDE',
      attributeName: DEFAULT_BYJOYCE_DOMAIN_CONFIG.defaultVariationAttribute,
      attributeValue: '',
      attributes: { [DEFAULT_BYJOYCE_DOMAIN_CONFIG.defaultVariationAttribute]: '' },
      order: form.variations.length + 1,
      quantity: '1',
      price: form.price || '0',
      costPrice: form.costPrice || '0',
      netWeightKg: '',
      grossWeightKg: '',
      gtin: '',
      cloneParentInfo: true,
      inheritedFields: ['price', 'costPrice', 'cloneParentInfo'],
      overriddenFields: [],
      pendingFields: ['attributeValue'],
      restoreInheritedFields: [],
    };
    updateForm((prev) => ({
      ...prev,
      productFormat: 'V',
      quantity: '0',
      variations: [...prev.variations, newVar],
    }));
  };

  const handleRemoveVariation = (localKey: string) => {
    if (!isEditable) return;
    updateForm((prev) => ({
      ...prev,
      variations: prev.variations.filter((v) => v.localKey !== localKey),
    }));
  };

  const handleSave = async (): Promise<ProductDraft | null> => {
    if (!draft || !form || !isEditable) return null;
    setSaving(true);
    setActionBanner(null);
    try {
      const payload = buildPatchDraftPayload(draft, form);
      const updated = await apiClient.patchDraft(draft.id, payload);
      applyLoadedDraft(updated);
      setActionBanner({
        tone: 'success',
        text: `Alterações salvas com sucesso (revisão v${updated.version}).`,
      });
      return updated;
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        setActionBanner({
          tone: 'danger',
          text: `Conflito de versão ou estado bloqueado: ${err.message}`,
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

  const handleValidateServer = async () => {
    if (!draft || !form) return;
    setValidating(true);
    setActionBanner(null);
    try {
      let currentDraft = draft;
      if (isDirty && isEditable) {
        const saved = await handleSave();
        if (!saved) {
          return;
        }
        currentDraft = saved;
      }
      const res = await apiClient.validateDraft(currentDraft.id);
      applyLoadedDraft(res.draft);
      setActionBanner({
        tone: res.valid ? 'success' : 'warning',
        text: res.valid
          ? 'Validação concluída no servidor: rascunho pronto para aprovação e envio ao Bling.'
          : `Validação encontrou ${res.blockingIssues.length} erro(s) bloqueante(s) que precisam ser corrigidos.`,
      });
    } catch (err) {
      setActionBanner({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Erro ao revalidar rascunho.',
      });
    } finally {
      setValidating(false);
    }
  };

  const handleRecalculateSku = async () => {
    if (!draft || !form || !isEditable) return;
    setRecalculating(true);
    setActionBanner(null);
    try {
      let currentDraft = draft;
      if (isDirty) {
        const saved = await handleSave();
        if (!saved) {
          return;
        }
        currentDraft = saved;
      }
      const updated = await apiClient.recalculateSku(currentDraft.id, {
        expectedVersion: currentDraft.version,
        prefix: form.skuPrefix.trim().toUpperCase() || undefined,
        forceCatalogRescan: true,
      });
      applyLoadedDraft(updated);
      setActionBanner({
        tone: 'info',
        text: `SKUs recalculados a partir do catálogo Bling: novo SKU pai ${updated.sku}.`,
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
    if (validationSummary.blockingIssues.length > 0) {
      validationBoxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    setPreparingApproval(true);
    setActionBanner(null);
    setApproveError(null);

    try {
      let latestDraft = draft;
      if (isDirty && isEditable) {
        const saved = await handleSave();
        if (!saved) {
          return;
        }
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
          text: `Envio bloqueado pela validação do servidor: corrija ${validationRes.blockingIssues.length} pendência(s) antes de enviar.`,
        });
        validationBoxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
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
        text: err instanceof Error ? err.message : 'Erro ao preparar aprovação para o Bling.',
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
      if (err instanceof ApiClientError) {
        setApproveError(`${err.message} (${err.code})`);
      } else {
        setApproveError('Erro inesperado ao enviar rascunho ao Bling.');
      }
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
      setActionBanner({
        tone: 'info',
        text: 'Rascunho cancelado e reservas temporárias de SKU liberadas.',
      });
    } catch (err) {
      setActionBanner({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Erro ao cancelar rascunho.',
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
          <RefreshCw size={22} className="spin" />
          <p style={{ marginTop: 10 }}>Carregando rascunho…</p>
        </div>
      </div>
    );
  }

  if (loadError || !draft || !form) {
    return (
      <div>
        <button type="button" className="btn btn-sm btn-ghost" onClick={onBack} style={{ marginBottom: 14 }}>
          <ArrowLeft size={15} />
          Voltar aos rascunhos
        </button>
        <div className="banner banner-danger">
          <div className="banner-content">
            <AlertCircle size={16} />
            <span>{loadError ?? 'Rascunho não encontrado.'}</span>
          </div>
          <button type="button" className="btn btn-xs" onClick={() => void loadDraft()}>
            Tentar novamente
          </button>
        </div>
      </div>
    );
  }

  const approveDisabledReason = !isApprovable
    ? `Estado atual (${draft.state}) não permite aprovação.`
    : validationSummary.blockingIssues.length > 0
      ? `Corrija ${validationSummary.blockingIssues.length} erro(s) bloqueante(s) antes de enviar.`
      : validationSummary.duplicateSkus.size > 0
        ? 'Existem SKUs duplicados neste rascunho.'
        : null;

  const parentStockValue =
    form.productFormat === 'V' ? aggregatedVariationStock : parseIntegerInput(form.quantity) || 0;

  return (
    <div className="review-stack">
      {/* Top Bar */}
      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onBack}>
            <ArrowLeft size={15} />
            Voltar aos rascunhos
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onOpenOperation(draft.operationId)}
            >
              <Activity size={14} />
              Ver operação &amp; auditoria
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void loadDraft()}
              title="Recarregar do servidor"
            >
              <RefreshCw size={14} />
            </button>
          </div>
        </div>

        <div className="page-header" style={{ marginBottom: 0 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <h1 className="page-title">{form.name || 'Rascunho sem nome'}</h1>
              <OperationStateBadge state={draft.state} />
              <ConfidenceBadge confidence={draft.confidence} />
            </div>
            <p className="page-subtitle">
              SKU <span className="mono">{form.sku}</span> · Revisão{' '}
              <span className="mono">v{draft.version}</span> · Recebido em{' '}
              <span className="tabular">{formatDateTime(draft.createdAt)}</span>
              {draft.blingParentProductId ? (
                <>
                  {' '}
                  · Bling ID <span className="mono">#{draft.blingParentProductId}</span>
                </>
              ) : null}
            </p>
          </div>
        </div>
      </div>

      {/* Lock Banner when non-editable */}
      {!isEditable && (
        <div className="banner banner-info" role="status">
          <div className="banner-content">
            <Lock size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>Edição bloqueada:</strong> este rascunho está em estado{' '}
              <span className="mono">{draft.state}</span> e não pode mais ser alterado nesta tela.
              {draft.approvedBy && (
                <span>
                  {' '}
                  Aprovado por <strong>{draft.approvedBy}</strong> em{' '}
                  {formatDateTime(draft.approvedAt)}.
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            onClick={() => onOpenOperation(draft.operationId)}
          >
            Acompanhar resultado
          </button>
        </div>
      )}

      {/* Action feedback banner */}
      {actionBanner && (
        <div className={`banner banner-${actionBanner.tone}`} role="status">
          <div className="banner-content">
            {actionBanner.tone === 'success' ? (
              <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            ) : (
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            )}
            <span>{actionBanner.text}</span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            {actionBanner.showReload && (
              <button type="button" className="btn btn-xs" onClick={() => void loadDraft()}>
                Recarregar versão atual
              </button>
            )}
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setActionBanner(null)}
            >
              Fechar
            </button>
          </div>
        </div>
      )}

      {/* WhatsApp Context Card (strictly read-only, escaped text nodes) */}
      <section className="card" aria-label="Mensagem original do WhatsApp">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <MessageSquare size={16} />
              Contexto Original do WhatsApp (somente leitura)
            </h2>
            <p className="card-subtitle">
              Remetente: <strong>{draft.senderName ?? 'Sem nome'}</strong> (
              <span className="mono">{draft.senderJid}</span>) · Msg{' '}
              <span className="mono">{draft.whatsappMessageId}</span> · Motor:{' '}
              <span className="mono">{draft.parserEngine}</span>
            </p>
          </div>
        </div>
        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <pre className="whatsapp-snippet">{draft.rawMessageText}</pre>

          {draft.media.length > 0 && (
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              {draft.media.map((m, idx) => {
                const safeUrl = safeExternalHttpUrl(m.url);
                return (
                  <div
                    key={`${m.sha256 ?? idx}`}
                    style={{
                      padding: '6px 10px',
                      borderRadius: 'var(--radius-sm)',
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--bg-subtle)',
                      fontSize: 12,
                    }}
                  >
                    <span style={{ fontWeight: 600 }}>Anexo #{idx + 1}</span>
                    {m.mimetype ? ` (${m.mimetype})` : ''}
                    {m.caption ? ` — ${m.caption}` : ''}
                    {safeUrl && (
                      <>
                        {' · '}
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          style={{ textDecoration: 'underline' }}
                        >
                          Abrir mídia
                        </a>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Validation Issues Panel */}
      {(validationSummary.blockingIssues.length > 0 || validationSummary.warnings.length > 0) && (
        <div ref={validationBoxRef} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {validationSummary.blockingIssues.length > 0 && (
            <div className="banner banner-danger" role="alert">
              <div className="banner-content">
                <AlertCircle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>
                    {validationSummary.blockingIssues.length}{' '}
                    {validationSummary.blockingIssues.length === 1
                      ? 'erro bloqueante impede o envio ao Bling'
                      : 'erros bloqueantes impedem o envio ao Bling'}
                    :
                  </strong>
                  <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                    {validationSummary.blockingIssues.map((issue, idx) => (
                      <li key={`${issue.code}-${issue.field}-${idx}`} style={{ marginBottom: 2 }}>
                        <span className="mono" style={{ fontSize: 11.5 }}>
                          [{issue.field}]
                        </span>{' '}
                        {issue.message}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          )}

          {validationSummary.warnings.length > 0 && (
            <div className="banner banner-warning">
              <div className="banner-content">
                <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>
                    {validationSummary.warnings.length}{' '}
                    {validationSummary.warnings.length === 1
                      ? 'alerta para conferência'
                      : 'alertas para conferência'}
                    :
                  </strong>
                  <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                    {validationSummary.warnings.map((w, idx) => (
                      <li key={`${w.code}-${w.field}-${idx}`} style={{ marginBottom: 2 }}>
                        <span className="mono" style={{ fontSize: 11.5 }}>
                          [{w.field}]
                        </span>{' '}
                        {w.message}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ÁREA 1 — PRODUTO-PAI */}
      <section className="card" aria-label="Área 1 — Produto-Pai">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Package size={16} />
              Área 1 — Produto-Pai
            </h2>
            <p className="card-subtitle">
              Dados principais que serão cadastrados no Bling como produto{' '}
              {form.productFormat === 'V' ? 'pai (formato V)' : 'simples (formato S)'}.
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleRecalculateSku}
              disabled={!isEditable || recalculating}
              title="Reescaneia o catálogo Bling e calcula o próximo SKU livre"
            >
              <RefreshCw size={13} className={recalculating ? 'spin' : undefined} />
              {recalculating ? 'Recalculando…' : 'Recalcular SKU'}
            </button>
          </div>
        </div>

        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div className="form-grid">
            {/* Nome */}
            <div className="field-group col-6">
              <div className="field-label-row">
                <label htmlFor="parent-name" className="field-label">
                  Nome do produto *
                </label>
                <span className="field-hint tabular">{form.name.length}/120</span>
              </div>
              <input
                id="parent-name"
                type="text"
                maxLength={120}
                className={`input ${validationSummary.fieldErrors.has('name') ? 'has-error' : ''}`}
                value={form.name}
                disabled={!isEditable}
                onChange={(e) => updateForm((p) => ({ ...p, name: e.target.value }))}
              />
              {validationSummary.fieldErrors.get('name') && (
                <span className="field-error">{validationSummary.fieldErrors.get('name')}</span>
              )}
            </div>

            {/* SKU */}
            <div className="field-group col-3">
              <div className="field-label-row">
                <label htmlFor="parent-sku" className="field-label">
                  SKU Pai *
                </label>
                <span className="origin-tag inherited">{draft.skuOrigin === 'BLING_AUTO_SEQUENCE' ? 'Auto Bling' : 'Manual'}</span>
              </div>
              <input
                id="parent-sku"
                type="text"
                className={`input mono ${validationSummary.fieldErrors.has('sku') ? 'has-error' : ''}`}
                value={form.sku}
                disabled={!isEditable}
                onChange={(e) => updateForm((p) => ({ ...p, sku: e.target.value }))}
              />
              {validationSummary.fieldErrors.get('sku') && (
                <span className="field-error">{validationSummary.fieldErrors.get('sku')}</span>
              )}
            </div>

            {/* Formato */}
            <div className="field-group col-3">
              <label htmlFor="parent-format" className="field-label">
                Formato Bling
              </label>
              <select
                id="parent-format"
                className="select"
                value={form.productFormat}
                disabled={!isEditable}
                onChange={(e) => {
                  const fmt = e.target.value as 'S' | 'V';
                  updateForm((p) => ({
                    ...p,
                    productFormat: fmt,
                    quantity: fmt === 'V' ? '0' : p.quantity,
                  }));
                }}
              >
                <option value="S">Simples (S)</option>
                <option value="V">Com variações (V)</option>
              </select>
            </div>

            {/* Preço de venda */}
            <div className="field-group col-3">
              <label htmlFor="parent-price" className="field-label">
                Preço de venda (R$) *
              </label>
              <input
                id="parent-price"
                type="number"
                step="0.01"
                min="0"
                className={`input tabular ${validationSummary.fieldErrors.has('price') ? 'has-error' : ''}`}
                value={form.price}
                disabled={!isEditable}
                onChange={(e) => updateForm((p) => ({ ...p, price: e.target.value }))}
              />
              {validationSummary.fieldErrors.get('price') && (
                <span className="field-error">{validationSummary.fieldErrors.get('price')}</span>
              )}
            </div>

            {/* Preço de custo */}
            <div className="field-group col-3">
              <label htmlFor="parent-cost" className="field-label">
                Preço de custo (R$)
              </label>
              <input
                id="parent-cost"
                type="number"
                step="0.01"
                min="0"
                className={`input tabular ${validationSummary.fieldErrors.has('costPrice') ? 'has-error' : ''}`}
                value={form.costPrice}
                disabled={!isEditable}
                onChange={(e) => updateForm((p) => ({ ...p, costPrice: e.target.value }))}
              />
              {validationSummary.fieldErrors.get('costPrice') && (
                <span className="field-error">{validationSummary.fieldErrors.get('costPrice')}</span>
              )}
            </div>

            {/* Estoque */}
            <div className="field-group col-2">
              <label htmlFor="parent-stock" className="field-label">
                {form.productFormat === 'V' ? 'Estoque total' : 'Estoque inicial'}
              </label>
              {form.productFormat === 'V' ? (
                <input
                  id="parent-stock"
                  type="text"
                  className="input tabular"
                  value={`${aggregatedVariationStock} un`}
                  disabled
                  readOnly
                />
              ) : (
                <input
                  id="parent-stock"
                  type="number"
                  step="1"
                  min="0"
                  className={`input tabular ${validationSummary.fieldErrors.has('quantity') ? 'has-error' : ''}`}
                  value={form.quantity}
                  disabled={!isEditable}
                  onChange={(e) => updateForm((p) => ({ ...p, quantity: e.target.value }))}
                />
              )}
              {validationSummary.fieldErrors.get('quantity') && (
                <span className="field-error">{validationSummary.fieldErrors.get('quantity')}</span>
              )}
            </div>

            {/* Unidade */}
            <div className="field-group col-2">
              <div className="field-label-row">
                <label htmlFor="parent-unit" className="field-label">
                  Unidade
                </label>
                <FieldOriginBadge
                  origin={getParentFieldOrigin('unit', form, draft)}
                  onRestore={() => restoreParentDefault('unit')}
                  disabled={!isEditable}
                />
              </div>
              <input
                id="parent-unit"
                type="text"
                maxLength={6}
                className={`input ${validationSummary.fieldErrors.has('unit') ? 'has-error' : ''}`}
                value={form.unit}
                disabled={!isEditable}
                onChange={(e) => updateForm((p) => ({ ...p, unit: e.target.value }))}
              />
            </div>

            {/* Marca */}
            <div className="field-group col-2">
              <div className="field-label-row">
                <label htmlFor="parent-brand" className="field-label">
                  Marca
                </label>
                <FieldOriginBadge
                  origin={getParentFieldOrigin('brand', form, draft)}
                  onRestore={() => restoreParentDefault('brand')}
                  disabled={!isEditable}
                />
              </div>
              <input
                id="parent-brand"
                type="text"
                className={`input ${validationSummary.fieldErrors.has('brand') ? 'has-error' : ''}`}
                value={form.brand}
                disabled={!isEditable}
                onChange={(e) => updateForm((p) => ({ ...p, brand: e.target.value }))}
              />
            </div>
          </div>

          {form.productFormat === 'V' && (
            <div className="banner banner-info" style={{ padding: '10px 14px' }}>
              <div className="banner-content">
                <Info size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                <span style={{ fontSize: 12.5 }}>
                  <strong>Regra Bling API v3:</strong> para produtos com variações, o estoque é
                  lançado individualmente por variação na Área 2 abaixo. O saldo do produto-pai
                  permanece <strong>0</strong> (soma atual das variações:{' '}
                  <strong className="tabular">{aggregatedVariationStock} un</strong>).
                </span>
              </div>
            </div>
          )}

          {/* Collapsible Dados padrão / fiscais e logística */}
          <div>
            <button
              type="button"
              className="collapsible-trigger"
              onClick={() => setFiscalExpanded((prev) => !prev)}
              aria-expanded={fiscalExpanded}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <span>Dados padrão / fiscais e logística (NCM, Origem, CEST, Peso e Dimensões)</span>
                {(!form.ncm.trim() || form.origin.trim() === '') && (
                  <span className="origin-tag pending">Pendência fiscal</span>
                )}
              </span>
              {fiscalExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            </button>

            {fiscalExpanded && (
              <div className="collapsible-panel">
                <div className="form-grid">
                  {/* NCM */}
                  <div className="field-group col-3">
                    <div className="field-label-row">
                      <label htmlFor="fiscal-ncm" className="field-label">
                        NCM *
                      </label>
                      <FieldOriginBadge
                        origin={getParentFieldOrigin('ncm', form, draft)}
                        onRestore={() => restoreParentDefault('ncm')}
                        disabled={!isEditable}
                      />
                    </div>
                    <input
                      id="fiscal-ncm"
                      type="text"
                      placeholder="7117.90.00"
                      className={`input mono ${validationSummary.fieldErrors.has('ncm') ? 'has-error' : ''}`}
                      value={form.ncm}
                      disabled={!isEditable}
                      onChange={(e) => updateForm((p) => ({ ...p, ncm: e.target.value }))}
                    />
                    {validationSummary.fieldErrors.get('ncm') && (
                      <span className="field-error">{validationSummary.fieldErrors.get('ncm')}</span>
                    )}
                  </div>

                  {/* Origem */}
                  <div className="field-group col-6">
                    <div className="field-label-row">
                      <label htmlFor="fiscal-origin" className="field-label">
                        Origem fiscal *
                      </label>
                      <FieldOriginBadge
                        origin={getParentFieldOrigin('origin', form, draft)}
                        onRestore={() => restoreParentDefault('origin')}
                        disabled={!isEditable}
                      />
                    </div>
                    <select
                      id="fiscal-origin"
                      className={`select ${validationSummary.fieldErrors.has('origin') ? 'has-error' : ''}`}
                      value={form.origin}
                      disabled={!isEditable}
                      onChange={(e) => updateForm((p) => ({ ...p, origin: e.target.value }))}
                    >
                      <option value="">Selecione a origem…</option>
                      {FISCAL_ORIGIN_OPTIONS.map((opt) => (
                        <option key={opt.value} value={String(opt.value)}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    {validationSummary.fieldErrors.get('origin') && (
                      <span className="field-error">{validationSummary.fieldErrors.get('origin')}</span>
                    )}
                  </div>

                  {/* CEST */}
                  <div className="field-group col-3">
                    <div className="field-label-row">
                      <label htmlFor="fiscal-cest" className="field-label">
                        CEST
                      </label>
                      <FieldOriginBadge
                        origin={getParentFieldOrigin('cest', form, draft)}
                        onRestore={() => restoreParentDefault('cest')}
                        disabled={!isEditable}
                      />
                    </div>
                    <input
                      id="fiscal-cest"
                      type="text"
                      placeholder="28.058.00"
                      className="input mono"
                      value={form.cest}
                      disabled={!isEditable}
                      onChange={(e) => updateForm((p) => ({ ...p, cest: e.target.value }))}
                    />
                  </div>

                  {/* Peso Líquido */}
                  <div className="field-group col-3">
                    <div className="field-label-row">
                      <label htmlFor="fiscal-net-weight" className="field-label">
                        Peso líquido (kg)
                      </label>
                      <FieldOriginBadge
                        origin={getParentFieldOrigin('netWeightKg', form, draft)}
                        onRestore={() => restoreParentDefault('netWeightKg')}
                        disabled={!isEditable}
                      />
                    </div>
                    <input
                      id="fiscal-net-weight"
                      type="number"
                      step="0.001"
                      min="0"
                      className={`input tabular ${validationSummary.fieldErrors.has('netWeightKg') ? 'has-error' : ''}`}
                      value={form.netWeightKg}
                      disabled={!isEditable}
                      onChange={(e) => updateForm((p) => ({ ...p, netWeightKg: e.target.value }))}
                    />
                  </div>

                  {/* Peso Bruto */}
                  <div className="field-group col-3">
                    <div className="field-label-row">
                      <label htmlFor="fiscal-gross-weight" className="field-label">
                        Peso bruto (kg)
                      </label>
                      <FieldOriginBadge
                        origin={getParentFieldOrigin('grossWeightKg', form, draft)}
                        onRestore={() => restoreParentDefault('grossWeightKg')}
                        disabled={!isEditable}
                      />
                    </div>
                    <input
                      id="fiscal-gross-weight"
                      type="number"
                      step="0.001"
                      min="0"
                      className={`input tabular ${validationSummary.fieldErrors.has('grossWeightKg') ? 'has-error' : ''}`}
                      value={form.grossWeightKg}
                      disabled={!isEditable}
                      onChange={(e) => updateForm((p) => ({ ...p, grossWeightKg: e.target.value }))}
                    />
                  </div>

                  {/* Dimensões L x A x P */}
                  <div className="field-group col-6">
                    <div className="field-label-row">
                      <span className="field-label">Dimensões L × A × P (cm)</span>
                      <FieldOriginBadge
                        origin={getParentFieldOrigin('dimensionsCm', form, draft)}
                        onRestore={() => restoreParentDefault('dimensionsCm')}
                        disabled={!isEditable}
                      />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                      <input
                        type="number"
                        step="0.1"
                        min="0.1"
                        placeholder="Larg."
                        aria-label="Largura em cm"
                        className="input tabular"
                        value={form.widthCm}
                        disabled={!isEditable}
                        onChange={(e) => updateForm((p) => ({ ...p, widthCm: e.target.value }))}
                      />
                      <input
                        type="number"
                        step="0.1"
                        min="0.1"
                        placeholder="Alt."
                        aria-label="Altura em cm"
                        className="input tabular"
                        value={form.heightCm}
                        disabled={!isEditable}
                        onChange={(e) => updateForm((p) => ({ ...p, heightCm: e.target.value }))}
                      />
                      <input
                        type="number"
                        step="0.1"
                        min="0.1"
                        placeholder="Prof."
                        aria-label="Profundidade em cm"
                        className="input tabular"
                        value={form.depthCm}
                        disabled={!isEditable}
                        onChange={(e) => updateForm((p) => ({ ...p, depthCm: e.target.value }))}
                      />
                    </div>
                    {validationSummary.fieldErrors.get('dimensionsCm') && (
                      <span className="field-error">
                        {validationSummary.fieldErrors.get('dimensionsCm')}
                      </span>
                    )}
                  </div>

                  {/* Itens/caixa, Volumes, Cross-docking, GTIN */}
                  <div className="field-group col-3">
                    <div className="field-label-row">
                      <label htmlFor="fiscal-items-box" className="field-label">
                        Itens/caixa
                      </label>
                      <FieldOriginBadge
                        origin={getParentFieldOrigin('itemsPerBox', form, draft)}
                        onRestore={() => restoreParentDefault('itemsPerBox')}
                        disabled={!isEditable}
                      />
                    </div>
                    <input
                      id="fiscal-items-box"
                      type="number"
                      min="1"
                      className="input tabular"
                      value={form.itemsPerBox}
                      disabled={!isEditable}
                      onChange={(e) => updateForm((p) => ({ ...p, itemsPerBox: e.target.value }))}
                    />
                  </div>

                  <div className="field-group col-3">
                    <div className="field-label-row">
                      <label htmlFor="fiscal-volumes" className="field-label">
                        Volumes
                      </label>
                      <FieldOriginBadge
                        origin={getParentFieldOrigin('volumes', form, draft)}
                        onRestore={() => restoreParentDefault('volumes')}
                        disabled={!isEditable}
                      />
                    </div>
                    <input
                      id="fiscal-volumes"
                      type="number"
                      min="1"
                      className="input tabular"
                      value={form.volumes}
                      disabled={!isEditable}
                      onChange={(e) => updateForm((p) => ({ ...p, volumes: e.target.value }))}
                    />
                  </div>

                  <div className="field-group col-3">
                    <div className="field-label-row">
                      <label htmlFor="fiscal-crossdocking" className="field-label">
                        Cross-docking (dias)
                      </label>
                      <FieldOriginBadge
                        origin={getParentFieldOrigin('crossDockingDays', form, draft)}
                        onRestore={() => restoreParentDefault('crossDockingDays')}
                        disabled={!isEditable}
                      />
                    </div>
                    <input
                      id="fiscal-crossdocking"
                      type="number"
                      min="0"
                      className="input tabular"
                      value={form.crossDockingDays}
                      disabled={!isEditable}
                      onChange={(e) =>
                        updateForm((p) => ({ ...p, crossDockingDays: e.target.value }))
                      }
                    />
                  </div>

                  <div className="field-group col-3">
                    <label htmlFor="fiscal-gtin" className="field-label">
                      GTIN / EAN
                    </label>
                    <input
                      id="fiscal-gtin"
                      type="text"
                      maxLength={20}
                      className="input mono"
                      value={form.gtin}
                      disabled={!isEditable}
                      onChange={(e) => updateForm((p) => ({ ...p, gtin: e.target.value }))}
                    />
                  </div>

                  <div className="field-group col-12">
                    <label htmlFor="fiscal-obs" className="field-label">
                      Observações internas / Bling
                    </label>
                    <input
                      id="fiscal-obs"
                      type="text"
                      className="input"
                      value={form.observations}
                      disabled={!isEditable}
                      onChange={(e) => updateForm((p) => ({ ...p, observations: e.target.value }))}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* ÁREA 2 — VARIAÇÕES */}
      <section className="card" aria-label="Área 2 — Variações">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Layers size={16} />
              Área 2 — Variações ({form.variations.length})
            </h2>
            <p className="card-subtitle">
              Edite SKU, atributos (Cor, Tamanho etc.), preço, custo e estoque por variação.
              Valores idênticos ao produto-pai são marcados como <strong>Herdado</strong>.
            </p>
          </div>
          {isEditable && (
            <button type="button" className="btn btn-sm" onClick={handleAddVariation}>
              <Plus size={14} />
              Adicionar variação
            </button>
          )}
        </div>

        {form.variations.length === 0 ? (
          <div className="card-body">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <span style={{ color: 'var(--ink-secondary)', fontSize: 13 }}>
                {form.productFormat === 'S'
                  ? 'Este rascunho está configurado como Produto Simples (sem variações).'
                  : 'Nenhuma variação cadastrada. Adicione ao menos uma variação ou altere o formato para Simples (S).'}
              </span>
              {isEditable && (
                <button type="button" className="btn btn-sm" onClick={handleAddVariation}>
                  <Plus size={14} />
                  Criar primeira variação
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ minWidth: 165 }}>SKU da Variação</th>
                  <th style={{ minWidth: 240 }}>Atributos &amp; Nome Bling</th>
                  <th style={{ minWidth: 135 }}>Preço de venda</th>
                  <th style={{ minWidth: 135 }}>Preço de custo</th>
                  <th style={{ minWidth: 100 }}>Estoque</th>
                  <th style={{ minWidth: 110 }}>Herança</th>
                  {isEditable && <th style={{ width: 48 }} />}
                </tr>
              </thead>
              <tbody>
                {form.variations.map((v, idx) => {
                  const rowPrefix = `variations[${idx}]`;
                  const skuErr = validationSummary.fieldErrors.get(`${rowPrefix}.sku`);
                  const attrErr = validationSummary.fieldErrors.get(`${rowPrefix}.attributeValue`);
                  const priceErr = validationSummary.fieldErrors.get(`${rowPrefix}.price`);
                  const costErr = validationSummary.fieldErrors.get(`${rowPrefix}.costPrice`);
                  const qtyErr = validationSummary.fieldErrors.get(`${rowPrefix}.quantity`);
                  const rowHasError = Boolean(skuErr || attrErr || priceErr || costErr || qtyErr);

                  const priceOrigin = getVariationFieldOrigin('price', v, form);
                  const costOrigin = getVariationFieldOrigin('costPrice', v, form);
                  const attrEntries = Object.entries(v.attributes);
                  const safeAttrs =
                    attrEntries.length > 0
                      ? attrEntries
                      : [[v.attributeName || 'COR', v.attributeValue]];

                  return (
                    <tr key={v.localKey} className={rowHasError ? 'row-error' : undefined}>
                      {/* SKU */}
                      <td style={{ verticalAlign: 'top' }}>
                        <input
                          type="text"
                          aria-label={`SKU da variação ${idx + 1}`}
                          className={`input input-sm mono ${skuErr ? 'has-error' : ''}`}
                          value={v.sku}
                          disabled={!isEditable}
                          onChange={(e) =>
                            updateVariation(v.localKey, (curr) => ({
                              ...curr,
                              sku: e.target.value,
                              skuOrigin: 'OPERATOR_OVERRIDE',
                            }))
                          }
                        />
                        {skuErr && <div className="field-error" style={{ marginTop: 4 }}>{skuErr}</div>}
                      </td>

                      {/* Atributos inline (multi-atributo suportado!) */}
                      <td style={{ verticalAlign: 'top' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {safeAttrs.map(([attrKey, attrVal], attrIdx) => (
                            <div
                              key={`${v.localKey}-attr-${attrIdx}`}
                              style={{ display: 'grid', gridTemplateColumns: '90px 1fr auto', gap: 6 }}
                            >
                              <input
                                type="text"
                                className="input input-sm"
                                placeholder="COR"
                                aria-label="Nome do atributo"
                                value={attrKey}
                                disabled={!isEditable}
                                onChange={(e) => {
                                  const newKey = e.target.value;
                                  updateVariation(v.localKey, (curr) => {
                                    const entries = Object.entries(curr.attributes);
                                    const updatedEntries = entries.map(([k, val], i) =>
                                      i === attrIdx ? ([newKey, val] as [string, string]) : ([k, val] as [string, string]),
                                    );
                                    const nextAttrs = Object.fromEntries(updatedEntries);
                                    return {
                                      ...curr,
                                      attributeName: updatedEntries[0]?.[0] ?? 'COR',
                                      attributeValue: updatedEntries[0]?.[1] ?? '',
                                      attributes: nextAttrs,
                                    };
                                  });
                                }}
                              />
                              <input
                                type="text"
                                className={`input input-sm ${attrErr && attrIdx === 0 ? 'has-error' : ''}`}
                                placeholder="Valor (ex.: DOURADO, M)"
                                aria-label="Valor do atributo"
                                value={attrVal}
                                disabled={!isEditable}
                                onChange={(e) => {
                                  const newVal = e.target.value;
                                  updateVariation(v.localKey, (curr) => {
                                    const entries =
                                      Object.entries(curr.attributes).length > 0
                                        ? Object.entries(curr.attributes)
                                        : [[curr.attributeName || 'COR', curr.attributeValue]];
                                    const updatedEntries = entries.map(([k, val], i) =>
                                      i === attrIdx ? ([k, newVal] as [string, string]) : ([k, val] as [string, string]),
                                    );
                                    const nextAttrs = Object.fromEntries(updatedEntries);
                                    return {
                                      ...curr,
                                      attributeName: updatedEntries[0]?.[0] ?? 'COR',
                                      attributeValue: updatedEntries[0]?.[1] ?? '',
                                      attributes: nextAttrs,
                                    };
                                  });
                                }}
                              />
                              {isEditable && safeAttrs.length > 1 && (
                                <button
                                  type="button"
                                  className="btn btn-xs btn-ghost"
                                  title="Remover atributo"
                                  onClick={() =>
                                    updateVariation(v.localKey, (curr) => {
                                      const filtered = Object.entries(curr.attributes).filter(
                                        (_, i) => i !== attrIdx,
                                      );
                                      return {
                                        ...curr,
                                        attributeName: filtered[0]?.[0] ?? 'COR',
                                        attributeValue: filtered[0]?.[1] ?? '',
                                        attributes: Object.fromEntries(filtered),
                                      };
                                    })
                                  }
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </div>
                          ))}

                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                            }}
                          >
                            <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                              Bling: {formatBlingVariationPreview(v.attributeName, v.attributeValue, v.attributes)}
                            </span>
                            {isEditable && safeAttrs.length < 3 && (
                              <button
                                type="button"
                                className="restore-link"
                                onClick={() =>
                                  updateVariation(v.localKey, (curr) => ({
                                    ...curr,
                                    attributes: {
                                      ...curr.attributes,
                                      [curr.attributes['TAMANHO'] !== undefined ? 'MODELO' : 'TAMANHO']: '',
                                    },
                                  }))
                                }
                              >
                                + Atributo
                              </button>
                            )}
                          </div>
                          {attrErr && <div className="field-error">{attrErr}</div>}
                        </div>
                      </td>

                      {/* Preço de venda */}
                      <td style={{ verticalAlign: 'top' }}>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          aria-label={`Preço da variação ${idx + 1}`}
                          className={`input input-sm tabular ${priceErr ? 'has-error' : ''}`}
                          value={v.price}
                          disabled={!isEditable}
                          onChange={(e) =>
                            updateVariation(v.localKey, (curr) => ({
                              ...curr,
                              price: e.target.value,
                              restoreInheritedFields: curr.restoreInheritedFields.filter(
                                (f) => f !== 'price',
                              ),
                            }))
                          }
                        />
                        <div style={{ marginTop: 5 }}>
                          <FieldOriginBadge
                            origin={priceOrigin}
                            restoreLabel="Herdar do pai"
                            disabled={!isEditable}
                            onRestore={() =>
                              updateVariation(v.localKey, (curr) => ({
                                ...curr,
                                price: form.price,
                                restoreInheritedFields: Array.from(
                                  new Set([...curr.restoreInheritedFields, 'price']),
                                ),
                              }))
                            }
                          />
                        </div>
                        {priceErr && <div className="field-error">{priceErr}</div>}
                      </td>

                      {/* Preço de custo */}
                      <td style={{ verticalAlign: 'top' }}>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          aria-label={`Custo da variação ${idx + 1}`}
                          className={`input input-sm tabular ${costErr ? 'has-error' : ''}`}
                          value={v.costPrice}
                          disabled={!isEditable}
                          onChange={(e) =>
                            updateVariation(v.localKey, (curr) => ({
                              ...curr,
                              costPrice: e.target.value,
                              restoreInheritedFields: curr.restoreInheritedFields.filter(
                                (f) => f !== 'costPrice',
                              ),
                            }))
                          }
                        />
                        <div style={{ marginTop: 5 }}>
                          <FieldOriginBadge
                            origin={costOrigin}
                            restoreLabel="Herdar do pai"
                            disabled={!isEditable}
                            onRestore={() =>
                              updateVariation(v.localKey, (curr) => ({
                                ...curr,
                                costPrice: form.costPrice,
                                restoreInheritedFields: Array.from(
                                  new Set([...curr.restoreInheritedFields, 'costPrice']),
                                ),
                              }))
                            }
                          />
                        </div>
                        {costErr && <div className="field-error">{costErr}</div>}
                      </td>

                      {/* Estoque */}
                      <td style={{ verticalAlign: 'top' }}>
                        <input
                          type="number"
                          step="1"
                          min="0"
                          aria-label={`Estoque da variação ${idx + 1}`}
                          className={`input input-sm tabular ${qtyErr ? 'has-error' : ''}`}
                          value={v.quantity}
                          disabled={!isEditable}
                          onChange={(e) =>
                            updateVariation(v.localKey, (curr) => ({
                              ...curr,
                              quantity: e.target.value,
                            }))
                          }
                        />
                        {qtyErr && <div className="field-error" style={{ marginTop: 4 }}>{qtyErr}</div>}
                      </td>

                      {/* Clonar pai */}
                      <td style={{ verticalAlign: 'top' }}>
                        <label
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            fontSize: 12,
                            cursor: isEditable ? 'pointer' : 'default',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={v.cloneParentInfo}
                            disabled={!isEditable}
                            onChange={(e) =>
                              updateVariation(v.localKey, (curr) => ({
                                ...curr,
                                cloneParentInfo: e.target.checked,
                              }))
                            }
                          />
                          Clonar pai
                        </label>
                        {rowHasError && (
                          <div style={{ marginTop: 6 }}>
                            <span className="origin-tag pending">Erro</span>
                          </div>
                        )}
                      </td>

                      {isEditable && (
                        <td style={{ verticalAlign: 'top', textAlign: 'right' }}>
                          <button
                            type="button"
                            className="btn btn-xs btn-ghost"
                            onClick={() => handleRemoveVariation(v.localKey)}
                            title="Remover variação"
                            aria-label={`Remover variação ${idx + 1}`}
                          >
                            <Trash2 size={14} color="var(--status-danger-ink)" />
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Sticky Action Bar */}
      <div className="sticky-action-bar">
        <div className="sticky-action-inner">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
              <span className="tabular">
                <strong>{form.productFormat === 'V' ? form.variations.length : 0}</strong> variações ·{' '}
                <strong>{parentStockValue}</strong> un em estoque ·{' '}
                <strong>{formatBRL(Number(form.price.replace(',', '.')) || 0)}</strong>
              </span>
            </div>
            {isDirty && (
              <span className="badge badge-warning tabular">
                {changedCount} {changedCount === 1 ? 'campo alterado' : 'campos alterados'}
              </span>
            )}
            {approveDisabledReason && isApprovable && (
              <span style={{ fontSize: 12, color: 'var(--status-danger-ink)', fontWeight: 550 }}>
                {approveDisabledReason}
              </span>
            )}
          </div>

          <div className="action-group">
            {canCancel && (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => setShowCancelModal(true)}
                disabled={saving || preparingApproval}
              >
                <Ban size={14} />
                Cancelar rascunho
              </button>
            )}

            {isEditable && isDirty && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  applyLoadedDraft(draft);
                  setActionBanner(null);
                }}
                disabled={saving}
              >
                <RotateCcw size={14} />
                Descartar
              </button>
            )}

            {isEditable && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleValidateServer}
                disabled={validating || saving}
              >
                <ShieldCheck size={14} />
                {validating ? 'Validando…' : 'Validar'}
              </button>
            )}

            {isEditable && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSave()}
                disabled={!isDirty || saving}
              >
                <Save size={15} />
                {saving ? 'Salvando…' : 'Salvar alterações'}
              </button>
            )}

            {isApprovable && (
              <button
                type="button"
                className="btn btn-approve"
                onClick={handlePrepareApproval}
                disabled={Boolean(approveDisabledReason) || preparingApproval || saving}
                title={approveDisabledReason ?? 'Valida no servidor e abre confirmação final'}
              >
                <Send size={15} />
                {preparingApproval ? 'Validando…' : 'PRONTO PARA ENVIAR AO BLING'}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Approve Confirmation Modal */}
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
            if (!approving) {
              setApproveModalData(null);
              setApproveError(null);
            }
          }}
          onConfirm={handleConfirmApprove}
        />
      )}

      {/* Cancel Draft Confirmation Modal */}
      {showCancelModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cancel-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !cancelling) {
              setShowCancelModal(false);
            }
          }}
        >
          <div className="modal-dialog" style={{ maxWidth: 460 }}>
            <div className="modal-header">
              <h2 id="cancel-modal-title" className="card-title">
                <Ban size={16} />
                Cancelar rascunho
              </h2>
            </div>
            <div className="modal-body">
              <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)' }}>
                Tem certeza que deseja cancelar o rascunho <strong>{draft.name}</strong> (
                <span className="mono">{draft.sku}</span>)? Nenhum produto será enviado ao Bling e
                as reservas temporárias de SKU serão liberadas.
              </p>
              <div className="field-group">
                <label htmlFor="cancel-reason" className="field-label">
                  Motivo do cancelamento (opcional)
                </label>
                <input
                  id="cancel-reason"
                  type="text"
                  className="input"
                  maxLength={500}
                  placeholder="Ex.: Mensagem duplicada ou produto desistido"
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  disabled={cancelling}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn"
                onClick={() => setShowCancelModal(false)}
                disabled={cancelling}
              >
                Voltar
              </button>
              <button
                type="button"
                className="btn btn-danger-solid"
                onClick={handleConfirmCancel}
                disabled={cancelling}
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
