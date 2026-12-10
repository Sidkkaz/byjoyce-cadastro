import {
  RECOVERABLE_STATES,
  type AuditActorType,
  type AuditEvent,
  type OperationDetailResponse,
  type OperationState,
} from '@byjoyce/shared';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  GitCompare,
  PackageCheck,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { ApiClientError, apiClient } from '../api/client';
import {
  AUDIT_ACTOR_LABELS,
  AUDIT_EVENT_LABELS,
  IN_PROGRESS_OPERATION_STATES,
  OPERATION_STATE_META,
  formatDateTime,
} from '../lib/format';
import { OperationStateBadge, StockStatusBadge } from './StatusBadge';

interface OperationResultViewProps {
  operationId: string;
  onBack: () => void;
  onOpenDraft: (draftId: string) => void;
}

const PROGRESS_STEPS: ReadonlyArray<{ key: string; label: string; states: OperationState[] }> = [
  { key: 'draft', label: 'Rascunho', states: ['RECEIVED', 'PARSING', 'DRAFT_READY', 'NEEDS_REVIEW'] },
  { key: 'approved', label: 'Aprovado', states: ['APPROVED', 'COMMITTING'] },
  { key: 'products', label: 'Produtos Bling', states: ['PRODUCTS_CREATED'] },
  { key: 'stock', label: 'Estoque', states: ['STOCK_SYNCING'] },
  { key: 'verify', label: 'Conferência', states: ['STOCK_VERIFYING'] },
  { key: 'done', label: 'Concluído', states: ['COMPLETED'] },
];

function getStepIndex(state: OperationState): number {
  switch (state) {
    case 'RECEIVED':
    case 'PARSING':
    case 'DRAFT_READY':
    case 'NEEDS_REVIEW':
      return 0;
    case 'APPROVED':
    case 'COMMITTING':
      return 1;
    case 'PRODUCTS_CREATED':
      return 2;
    case 'STOCK_SYNCING':
      return 3;
    case 'STOCK_VERIFYING':
      return 4;
    case 'COMPLETED':
      return 5;
    default:
      return -1;
  }
}

function extractMetaField(meta: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const val = meta[k];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return null;
}

export function OperationResultView({
  operationId,
  onBack,
  onOpenDraft,
}: OperationResultViewProps) {
  const [detail, setDetail] = useState<OperationDetailResponse | null>(null);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [retrying, setRetrying] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [checkingStock, setCheckingStock] = useState(false);
  const [adjustingStock, setAdjustingStock] = useState(false);
  const [stockAdjustTarget, setStockAdjustTarget] = useState<{
    sku: string;
    blingProductId: number;
    operacao: 'E' | 'S' | 'B';
    quantidade: string;
    observacoes: string;
  } | null>(null);
  const [actionMessage, setActionMessage] = useState<{
    tone: 'success' | 'info' | 'warning' | 'danger';
    text: string;
    findings?: string[];
  } | null>(null);

  // Audit filters
  const [auditSearch, setAuditSearch] = useState('');
  const [actorFilter, setActorFilter] = useState<AuditActorType | 'ALL'>('ALL');
  const [eventFilter, setEventFilter] = useState<string>('ALL');
  const [expandedAuditIds, setExpandedAuditIds] = useState<Set<string>>(new Set());

  const fetchOperationAndAudit = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [opRes, auditRes] = await Promise.all([
          apiClient.getOperation(operationId),
          apiClient.getOperationAudit(operationId).catch(() => null),
        ]);
        setDetail(opRes);
        setAuditEvents(auditRes ? auditRes.items : opRes.auditEvents);
        setError(null);
      } catch (err) {
        if (!silent) {
          setError(
            err instanceof ApiClientError ? err.message : 'Erro ao carregar detalhes da operação.',
          );
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [operationId],
  );

  useEffect(() => {
    void fetchOperationAndAudit(false);
  }, [fetchOperationAndAudit]);

  const isPolling = detail ? IN_PROGRESS_OPERATION_STATES.has(detail.operation.state) : false;

  useEffect(() => {
    if (!isPolling) return;
    const interval = window.setInterval(() => {
      void fetchOperationAndAudit(true);
    }, 2500);
    return () => window.clearInterval(interval);
  }, [isPolling, fetchOperationAndAudit]);

  const handleRetry = async () => {
    setRetrying(true);
    setActionMessage(null);
    try {
      await apiClient.retryOperation(operationId, {
        reason: 'Retomada manual pelo operador no painel web',
      });
      await fetchOperationAndAudit(true);
      setActionMessage({
        tone: 'info',
        text: 'Retomada executada com segurança (apenas etapas pendentes foram processadas).',
      });
    } catch (err) {
      setActionMessage({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Erro ao retomar operação.',
      });
    } finally {
      setRetrying(false);
    }
  };

  const handleReconcile = async () => {
    setReconciling(true);
    setActionMessage(null);
    try {
      const res = await apiClient.reconcileOperation(operationId);
      await fetchOperationAndAudit(true);
      setActionMessage({
        tone: res.nextState === 'COMPLETED' ? 'success' : 'info',
        text: `Reconciliação concluída: ${OPERATION_STATE_META[res.previousState].label} → ${OPERATION_STATE_META[res.nextState].label}.`,
        findings: res.findings,
      });
    } catch (err) {
      setActionMessage({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Erro ao reconciliar com o Bling.',
      });
    } finally {
      setReconciling(false);
    }
  };

  const handleCheckStock = async () => {
    setCheckingStock(true);
    setActionMessage(null);
    try {
      const res = await apiClient.checkOperationStock(operationId);
      await fetchOperationAndAudit(true);
      setActionMessage({
        tone: res.allVerified ? 'success' : 'warning',
        text: res.allVerified
          ? `Estoque conferido via GET no Bling (Depósito #${res.depositId}): todos os ${res.stockReport.items.length} SKU(s) estão exatos.`
          : `Conferência via GET concluída (Depósito #${res.depositId}): ${res.divergencesFound} divergência(s) encontrada(s).`,
        findings: res.stockReport.items
          .filter((i) => i.status === 'MISMATCH' || i.status === 'FAILED')
          .map((i) => `${i.sku}: esperado ${i.expected}, encontrado ${i.actual ?? '—'}`),
      });
    } catch (err) {
      setActionMessage({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Erro ao conferir estoque no Bling.',
      });
    } finally {
      setCheckingStock(false);
    }
  };

  const handleFixDivergences = async () => {
    if (!detail?.draft) return;
    const d = detail.draft;
    const divergentItems: Array<{
      sku: string;
      blingProductId: number;
      operacao: 'B';
      quantidade: number;
    }> = [];

    if (d.productFormat === 'S' && d.blingParentProductId) {
      const reportItem = detail.stockReport?.items.find((i) => i.sku === d.sku);
      const actual = reportItem?.actual ?? d.simpleStockVerifiedQuantity;
      if (
        d.simpleStockStatus === 'MISMATCH' ||
        d.simpleStockStatus === 'FAILED' ||
        (actual !== null && actual !== d.quantity)
      ) {
        divergentItems.push({
          sku: d.sku,
          blingProductId: d.blingParentProductId,
          operacao: 'B',
          quantidade: d.quantity,
        });
      }
    } else if (d.productFormat === 'V') {
      for (const v of d.variations) {
        if (!v.blingProductId) continue;
        const reportItem = detail.stockReport?.items.find((i) => i.sku === v.sku);
        const actual = reportItem?.actual ?? v.stockVerifiedQuantity;
        if (
          v.stockStatus === 'MISMATCH' ||
          v.stockStatus === 'FAILED' ||
          (actual !== null && actual !== v.quantity)
        ) {
          divergentItems.push({
            sku: v.sku,
            blingProductId: v.blingProductId,
            operacao: 'B',
            quantidade: v.quantity,
          });
        }
      }
    }

    if (divergentItems.length === 0) return;

    setAdjustingStock(true);
    setActionMessage(null);
    try {
      const res = await apiClient.adjustOperationStock(operationId, { items: divergentItems });
      await fetchOperationAndAudit(true);
      setActionMessage({
        tone: res.stockReport.allVerified ? 'success' : 'warning',
        text: `Ajuste via POST enviado para ${divergentItems.length} SKU(s) e reconferido via GET: ${res.stockReport.divergencesFound} divergência(s) restante(s).`,
        findings: res.results.map(
          (r) =>
            `${r.sku}: ${r.error ? `falhou (${r.error})` : `saldo atual no Bling = ${r.actualAfter ?? '—'}`}`,
        ),
      });
    } catch (err) {
      setActionMessage({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Erro ao corrigir divergências de estoque.',
      });
    } finally {
      setAdjustingStock(false);
    }
  };

  const handleSubmitRowAdjust = async () => {
    if (!stockAdjustTarget) return;
    const qty = Number(stockAdjustTarget.quantidade);
    if (!Number.isFinite(qty) || qty < 0) {
      setActionMessage({
        tone: 'danger',
        text: 'Informe uma quantidade válida (maior ou igual a 0).',
      });
      return;
    }
    setAdjustingStock(true);
    setActionMessage(null);
    try {
      const res = await apiClient.adjustOperationStock(operationId, {
        items: [
          {
            sku: stockAdjustTarget.sku,
            blingProductId: stockAdjustTarget.blingProductId,
            operacao: stockAdjustTarget.operacao,
            quantidade: qty,
            ...(stockAdjustTarget.observacoes.trim()
              ? { observacoes: stockAdjustTarget.observacoes.trim() }
              : {}),
          },
        ],
      });
      await fetchOperationAndAudit(true);
      const r = res.results[0];
      setStockAdjustTarget(null);
      setActionMessage({
        tone: r?.error ? 'danger' : 'success',
        text: r?.error
          ? `Falha ao ajustar ${r.sku}: ${r.error}`
          : `Estoque de ${r?.sku} ajustado via POST (${r?.operacao}=${r?.quantidade}) e confirmado via GET: saldo atual = ${r?.actualAfter ?? '—'}.`,
      });
    } catch (err) {
      setActionMessage({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Erro ao ajustar estoque no Bling.',
      });
    } finally {
      setAdjustingStock(false);
    }
  };

  const toggleAuditRow = (id: string) => {
    setExpandedAuditIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const metrics = useMemo(() => {
    if (!detail) return null;
    const { operation, draft, stockReport } = detail;

    const parentCreated = Boolean(operation.blingParentProductId || draft?.blingParentProductId);
    const totalVariations = draft?.productFormat === 'V' ? draft.variations.length : 0;
    const createdVariations =
      draft?.productFormat === 'V'
        ? draft.variations.filter((v) => v.blingProductId !== null).length
        : 0;

    let stockPostedCount = 0;
    let stockVerifiedCount = 0;
    let divergencesCount = 0;
    let correctionsCount = 0;
    let failuresCount = 0;

    if (stockReport) {
      stockPostedCount = stockReport.items.filter(
        (i) => i.status === 'VERIFIED' || i.status === 'CORRECTED' || i.status === 'MISMATCH',
      ).length;
      stockVerifiedCount = stockReport.items.filter(
        (i) => i.status === 'VERIFIED' || i.status === 'CORRECTED',
      ).length;
      divergencesCount = stockReport.divergencesFound;
      correctionsCount = stockReport.correctionsApplied;
      failuresCount = stockReport.items.filter(
        (i) => i.status === 'FAILED' || i.status === 'MISMATCH',
      ).length;
    } else if (draft) {
      const statuses =
        draft.productFormat === 'V'
          ? draft.variations.map((v) => v.stockStatus)
          : [draft.simpleStockStatus];
      stockPostedCount = statuses.filter((s) => s === 'POSTED' || s === 'VERIFIED').length;
      stockVerifiedCount = statuses.filter((s) => s === 'VERIFIED').length;
      divergencesCount = statuses.filter((s) => s === 'MISMATCH').length;
      failuresCount = statuses.filter((s) => s === 'FAILED' || s === 'MISMATCH').length;
      correctionsCount = auditEvents.filter(
        (ev) =>
          ev.eventType === 'OPERATION_RECONCILED' ||
          (ev.eventType === 'BLING_STOCK_POSTED' && ev.summary.toLowerCase().includes('corre')),
      ).length;
    }

    if (operation.lastErrorMessage && failuresCount === 0 && RECOVERABLE_STATES.has(operation.state)) {
      failuresCount = 1;
    }

    return {
      parentCreated,
      totalVariations,
      createdVariations,
      stockPostedCount,
      stockVerifiedCount,
      divergencesCount,
      correctionsCount,
      failuresCount,
    };
  }, [detail, auditEvents]);

  const distinctEventTypes = useMemo(() => {
    const set = new Set<string>();
    for (const ev of auditEvents) set.add(ev.eventType);
    return Array.from(set);
  }, [auditEvents]);

  const filteredAudit = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    return auditEvents.filter((ev) => {
      if (actorFilter !== 'ALL' && ev.actorType !== actorFilter) return false;
      if (eventFilter !== 'ALL' && ev.eventType !== eventFilter) return false;
      if (!q) return true;
      const haystack = [
        ev.summary,
        ev.eventType,
        AUDIT_EVENT_LABELS[ev.eventType] ?? '',
        ev.actorId,
        ev.correlationId,
        JSON.stringify(ev.metadata ?? {}),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [auditEvents, actorFilter, eventFilter, auditSearch]);

  if (loading) {
    return (
      <div className="card">
        <div className="empty-state">
          <RefreshCw size={22} className="spin" />
          <p style={{ marginTop: 10 }}>Carregando resultado e trilha de auditoria…</p>
        </div>
      </div>
    );
  }

  if (error || !detail || !metrics) {
    return (
      <div>
        <button type="button" className="btn btn-sm btn-ghost" onClick={onBack} style={{ marginBottom: 14 }}>
          <ArrowLeft size={15} />
          Voltar
        </button>
        <div className="banner banner-danger">
          <div className="banner-content">
            <AlertCircle size={16} />
            <span>{error ?? 'Operação não encontrada.'}</span>
          </div>
          <button type="button" className="btn btn-xs" onClick={() => void fetchOperationAndAudit(false)}>
            Tentar novamente
          </button>
        </div>
      </div>
    );
  }

  const { operation, draft, stockReport } = detail;
  const isRecoverable = RECOVERABLE_STATES.has(operation.state);
  const currentStepIdx = getStepIndex(operation.state);

  return (
    <div className="review-stack">
      {/* Top Navigation & Header */}
      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onBack}>
            <ArrowLeft size={15} />
            Voltar às operações
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {draft && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onOpenDraft(draft.id)}
              >
                <FileText size={14} />
                Abrir rascunho
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void fetchOperationAndAudit(false)}
            >
              <RefreshCw size={14} className={isPolling ? 'spin' : undefined} />
              {isPolling ? 'Atualizando ao vivo…' : 'Atualizar'}
            </button>
          </div>
        </div>

        <div className="page-header" style={{ marginBottom: 0 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <h1 className="page-title">
                {draft ? draft.name : `Operação ${operation.id}`}
              </h1>
              <OperationStateBadge state={operation.state} />
            </div>
            <p className="page-subtitle">
              Operação <span className="mono">{operation.id}</span> · Correlação{' '}
              <span className="mono">{operation.correlationId}</span> · Atualizada em{' '}
              <span className="tabular">{formatDateTime(operation.updatedAt, true)}</span>
            </p>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {draft?.blingParentProductId && (
              <button
                type="button"
                className="btn"
                onClick={handleCheckStock}
                disabled={checkingStock || adjustingStock || reconciling || retrying}
              >
                <PackageCheck size={15} />
                {checkingStock ? 'Conferindo GET…' : 'Conferir estoque (GET)'}
              </button>
            )}
            {draft?.blingParentProductId && metrics && metrics.divergencesCount > 0 && (
              <button
                type="button"
                className="btn btn-approve"
                onClick={handleFixDivergences}
                disabled={adjustingStock || checkingStock || reconciling || retrying}
              >
                <SlidersHorizontal size={15} />
                {adjustingStock ? 'Corrigindo POST…' : 'Corrigir divergências (POST)'}
              </button>
            )}
            {isRecoverable && (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={handleReconcile}
                  disabled={reconciling || retrying || checkingStock || adjustingStock}
                >
                  <GitCompare size={15} />
                  {reconciling ? 'Reconciliando…' : 'Reconciliar com Bling'}
                </button>
                {(operation.state === 'PARTIAL_SUCCESS' || operation.state === 'FAILED') && (
                  <button
                    type="button"
                    className="btn btn-approve"
                    onClick={handleRetry}
                    disabled={retrying || reconciling || checkingStock || adjustingStock}
                  >
                    <Play size={15} />
                    {retrying ? 'Retomando…' : 'Retomar operação'}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Live Progress Stepper */}
      <div className="card" style={{ padding: '14px 18px' }}>
        <div className="stepper" aria-label="Progresso da operação">
          {PROGRESS_STEPS.map((step, idx) => {
            let cls = 'step-item';
            if (currentStepIdx > idx || operation.state === 'COMPLETED') {
              cls += ' done';
            } else if (currentStepIdx === idx) {
              cls += ' current';
            } else if (
              idx === 5 &&
              (operation.state === 'FAILED' ||
                operation.state === 'PARTIAL_SUCCESS' ||
                operation.state === 'NEEDS_MANUAL_INTERVENTION')
            ) {
              cls += ' error';
            }
            return (
              <div key={step.key} className={cls}>
                <span>{idx + 1}.</span>
                <span>{step.label}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Error / Manual Intervention / Action Feedback Banners */}
      {operation.lastErrorMessage && (
        <div
          className={`banner ${
            operation.state === 'NEEDS_MANUAL_INTERVENTION' || operation.state === 'FAILED'
              ? 'banner-danger'
              : 'banner-warning'
          }`}
          role="alert"
        >
          <div className="banner-content">
            {operation.state === 'NEEDS_MANUAL_INTERVENTION' ? (
              <ShieldAlert size={17} style={{ flexShrink: 0, marginTop: 2 }} />
            ) : (
              <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
            )}
            <div>
              <strong>
                {operation.state === 'NEEDS_MANUAL_INTERVENTION'
                  ? 'Intervenção manual necessária'
                  : 'Pendência / Falha registrada'}
                {operation.lastErrorCode ? ` (${operation.lastErrorCode})` : ''}:
              </strong>{' '}
              {operation.lastErrorMessage}
            </div>
          </div>
        </div>
      )}

      {actionMessage && (
        <div className={`banner banner-${actionMessage.tone}`} role="status">
          <div className="banner-content">
            <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <div>{actionMessage.text}</div>
              {actionMessage.findings && actionMessage.findings.length > 0 && (
                <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                  {actionMessage.findings.map((f, idx) => (
                    <li key={idx}>{f}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Summary KPI Cards */}
      <div className="kpi-grid" style={{ marginBottom: 0 }}>
        <div className="kpi-card">
          <div className="kpi-label">Produto-pai</div>
          <div className="kpi-value">{metrics.parentCreated ? '1 / 1' : '0 / 1'}</div>
          <div className="kpi-sub mono">
            {operation.blingParentProductId ? `Bling #${operation.blingParentProductId}` : 'Não criado'}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Variações cadastradas</div>
          <div className="kpi-value">
            {metrics.createdVariations} / {metrics.totalVariations}
          </div>
          <div className="kpi-sub">
            {draft?.productFormat === 'V' ? 'Produto com variações' : 'Produto simples'}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Estoque publicado</div>
          <div className="kpi-value">{metrics.stockPostedCount}</div>
          <div className="kpi-sub">SKU(s) com lançamento</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Estoque conferido</div>
          <div className="kpi-value" style={{ color: 'var(--status-success-ink)' }}>
            {metrics.stockVerifiedCount}
          </div>
          <div className="kpi-sub">Validados via GET /saldos</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Divergências</div>
          <div
            className="kpi-value"
            style={{
              color: metrics.divergencesCount > 0 ? 'var(--status-danger-ink)' : undefined,
            }}
          >
            {metrics.divergencesCount}
          </div>
          <div className="kpi-sub">Correções: {metrics.correctionsCount}</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Falhas / Pendências</div>
          <div
            className="kpi-value"
            style={{
              color: metrics.failuresCount > 0 ? 'var(--status-danger-ink)' : undefined,
            }}
          >
            {metrics.failuresCount}
          </div>
          <div className="kpi-sub">Tentativas: {operation.retryCount}</div>
        </div>
      </div>

      {/* SKUs, Bling IDs & Stock Consistency Table */}
      {draft && (
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">SKUs Utilizados, IDs no Bling e Conferência de Estoque</h2>
              <p className="card-subtitle">
                Mapeamento autoritativo salvo em SQLite e conferido contra o saldo real no Bling.
                {stockReport ? ` Depósito #${stockReport.depositId}.` : ''}
              </p>
            </div>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Tipo</th>
                  <th>SKU</th>
                  <th>Descrição / Variação</th>
                  <th>Bling ID</th>
                  <th>Status Estoque</th>
                  <th className="num-col">Esperado</th>
                  <th className="num-col">Conferido</th>
                  <th>Movimento / Detalhe</th>
                  <th style={{ width: 96 }}>Ações</th>
                </tr>
              </thead>
              <tbody>
                {/* Parent row */}
                <tr>
                  <td>
                    <span className="badge badge-neutral">Pai</span>
                  </td>
                  <td className="mono" style={{ fontWeight: 600 }}>
                    {draft.sku}
                  </td>
                  <td>{draft.name}</td>
                  <td className="mono">
                    {draft.blingParentProductId ? `#${draft.blingParentProductId}` : '—'}
                  </td>
                  <td>
                    {draft.productFormat === 'V' ? (
                      <span className="badge badge-neutral">Por variação</span>
                    ) : (
                      <StockStatusBadge status={draft.simpleStockStatus} />
                    )}
                  </td>
                  <td className="num-col tabular">
                    {draft.productFormat === 'V' ? 0 : draft.quantity}
                  </td>
                  <td className="num-col tabular">
                    {draft.productFormat === 'V'
                      ? '—'
                      : draft.simpleStockVerifiedQuantity !== null
                        ? draft.simpleStockVerifiedQuantity
                        : '—'}
                  </td>
                  <td style={{ fontSize: 12 }}>
                    {draft.simpleStockError ? (
                      <span style={{ color: 'var(--status-danger-ink)' }}>
                        {draft.simpleStockError}
                      </span>
                    ) : draft.simpleStockMovementId ? (
                      <span className="mono">Mov #{draft.simpleStockMovementId}</span>
                    ) : (
                      <span style={{ color: 'var(--ink-muted)' }}>—</span>
                    )}
                  </td>
                  <td>
                    {draft.productFormat === 'S' && draft.blingParentProductId ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          setStockAdjustTarget({
                            sku: draft.sku,
                            blingProductId: draft.blingParentProductId!,
                            operacao: 'E',
                            quantidade: '1',
                            observacoes: '',
                          })
                        }
                        disabled={adjustingStock}
                      >
                        Ajustar
                      </button>
                    ) : (
                      <span style={{ color: 'var(--ink-muted)', fontSize: 12 }}>—</span>
                    )}
                  </td>
                </tr>

                {draft.productFormat === 'S' &&
                  stockAdjustTarget &&
                  stockAdjustTarget.blingProductId === draft.blingParentProductId && (
                    <tr>
                      <td colSpan={9} style={{ background: 'var(--bg-subtle, #f7f7f5)', padding: '10px 14px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span className="mono" style={{ fontWeight: 600, fontSize: 12 }}>
                            {stockAdjustTarget.sku}
                          </span>
                          <select
                            className="input"
                            style={{ width: 'auto', minWidth: 165, padding: '5px 8px', fontSize: 12.5 }}
                            value={stockAdjustTarget.operacao}
                            onChange={(e) =>
                              setStockAdjustTarget({
                                ...stockAdjustTarget,
                                operacao: e.target.value as 'E' | 'S' | 'B',
                              })
                            }
                          >
                            <option value="E">Inserir no estoque (+E)</option>
                            <option value="S">Remover do estoque (-S)</option>
                            <option value="B">Definir saldo exato (=B)</option>
                          </select>
                          <input
                            type="number"
                            min={0}
                            step={1}
                            className="input"
                            style={{ width: 90, padding: '5px 8px', fontSize: 12.5 }}
                            value={stockAdjustTarget.quantidade}
                            onChange={(e) =>
                              setStockAdjustTarget({ ...stockAdjustTarget, quantidade: e.target.value })
                            }
                            aria-label="Quantidade"
                          />
                          <input
                            type="text"
                            className="input"
                            style={{ flex: 1, minWidth: 160, padding: '5px 8px', fontSize: 12.5 }}
                            placeholder="Observação opcional"
                            value={stockAdjustTarget.observacoes}
                            onChange={(e) =>
                              setStockAdjustTarget({ ...stockAdjustTarget, observacoes: e.target.value })
                            }
                          />
                          <button
                            type="button"
                            className="btn btn-sm btn-approve"
                            onClick={handleSubmitRowAdjust}
                            disabled={adjustingStock}
                          >
                            {adjustingStock ? 'Enviando…' : 'Aplicar (POST)'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={() => setStockAdjustTarget(null)}
                            disabled={adjustingStock}
                          >
                            Cancelar
                          </button>
                        </div>
                      </td>
                    </tr>
                  )}

                {/* Variations */}
                {draft.variations.map((v) => {
                  const reportItem = stockReport?.items.find((i) => i.sku === v.sku);
                  const actualQty = reportItem?.actual ?? v.stockVerifiedQuantity;
                  const errText = reportItem?.error ?? v.stockError;
                  return (
                    <Fragment key={v.id}>
                      <tr
                        className={
                          v.stockStatus === 'MISMATCH' || v.stockStatus === 'FAILED'
                            ? 'row-error'
                            : undefined
                        }
                      >
                      <td>
                        <span className="badge badge-info">Variação</span>
                      </td>
                      <td className="mono" style={{ fontWeight: 600 }}>
                        {v.sku}
                      </td>
                      <td>{v.blingVariationName}</td>
                      <td className="mono">{v.blingProductId ? `#${v.blingProductId}` : '—'}</td>
                      <td>
                        <StockStatusBadge status={v.stockStatus} />
                        {reportItem?.corrected && (
                          <span className="badge badge-warning" style={{ marginLeft: 6 }}>
                            Corrigido
                          </span>
                        )}
                      </td>
                      <td className="num-col tabular">{v.quantity}</td>
                      <td className="num-col tabular">
                        {actualQty !== null && actualQty !== undefined ? actualQty : '—'}
                      </td>
                      <td style={{ fontSize: 12 }}>
                        {errText ? (
                          <span style={{ color: 'var(--status-danger-ink)' }}>{errText}</span>
                        ) : v.stockMovementId ? (
                          <span className="mono">Mov #{v.stockMovementId}</span>
                        ) : (
                          <span style={{ color: 'var(--ink-muted)' }}>—</span>
                        )}
                      </td>
                      <td>
                        {v.blingProductId ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              setStockAdjustTarget({
                                sku: v.sku,
                                blingProductId: v.blingProductId!,
                                operacao: 'E',
                                quantidade: '1',
                                observacoes: '',
                              })
                            }
                            disabled={adjustingStock}
                          >
                            Ajustar
                          </button>
                        ) : (
                          <span style={{ color: 'var(--ink-muted)', fontSize: 12 }}>—</span>
                        )}
                      </td>
                    </tr>
                    {stockAdjustTarget && stockAdjustTarget.blingProductId === v.blingProductId && (
                      <tr key={`${v.id}-adjust`}>
                        <td colSpan={9} style={{ background: 'var(--bg-subtle, #f7f7f5)', padding: '10px 14px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span className="mono" style={{ fontWeight: 600, fontSize: 12 }}>
                              {stockAdjustTarget.sku}
                            </span>
                            <select
                              className="input"
                              style={{ width: 'auto', minWidth: 165, padding: '5px 8px', fontSize: 12.5 }}
                              value={stockAdjustTarget.operacao}
                              onChange={(e) =>
                                setStockAdjustTarget({
                                  ...stockAdjustTarget,
                                  operacao: e.target.value as 'E' | 'S' | 'B',
                                })
                              }
                            >
                              <option value="E">Inserir no estoque (+E)</option>
                              <option value="S">Remover do estoque (-S)</option>
                              <option value="B">Definir saldo exato (=B)</option>
                            </select>
                            <input
                              type="number"
                              min={0}
                              step={1}
                              className="input"
                              style={{ width: 90, padding: '5px 8px', fontSize: 12.5 }}
                              value={stockAdjustTarget.quantidade}
                              onChange={(e) =>
                                setStockAdjustTarget({ ...stockAdjustTarget, quantidade: e.target.value })
                              }
                              aria-label="Quantidade"
                            />
                            <input
                              type="text"
                              className="input"
                              style={{ flex: 1, minWidth: 160, padding: '5px 8px', fontSize: 12.5 }}
                              placeholder="Observação opcional"
                              value={stockAdjustTarget.observacoes}
                              onChange={(e) =>
                                setStockAdjustTarget({ ...stockAdjustTarget, observacoes: e.target.value })
                              }
                            />
                            <button
                              type="button"
                              className="btn btn-sm btn-approve"
                              onClick={handleSubmitRowAdjust}
                              disabled={adjustingStock}
                            >
                              {adjustingStock ? 'Enviando…' : 'Aplicar (POST)'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={() => setStockAdjustTarget(null)}
                              disabled={adjustingStock}
                            >
                              Cancelar
                            </button>
                          </div>
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Histórico Completo de Auditoria */}
      <section className="card" aria-label="Histórico Completo de Auditoria">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              Histórico Completo de Auditoria ({filteredAudit.length}
              {filteredAudit.length !== auditEvents.length ? ` de ${auditEvents.length}` : ''})
            </h2>
            <p className="card-subtitle">
              Trilha imutável (append-only) com timestamp, evento, ator, SKU/Bling ID e detalhes
              sanitizados.
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="search-box" style={{ minWidth: 210 }}>
              <Search size={14} />
              <input
                type="search"
                className="input input-sm"
                placeholder="Filtrar por SKU, Bling ID, texto…"
                value={auditSearch}
                onChange={(e) => setAuditSearch(e.target.value)}
                aria-label="Buscar na auditoria"
              />
            </div>

            <select
              className="select input-sm"
              style={{ width: 'auto' }}
              value={actorFilter}
              onChange={(e) => setActorFilter(e.target.value as AuditActorType | 'ALL')}
              aria-label="Filtrar por ator"
            >
              <option value="ALL">Todos os atores</option>
              {(Object.keys(AUDIT_ACTOR_LABELS) as AuditActorType[]).map((actor) => (
                <option key={actor} value={actor}>
                  {AUDIT_ACTOR_LABELS[actor]}
                </option>
              ))}
            </select>

            <select
              className="select input-sm"
              style={{ width: 'auto', maxWidth: 220 }}
              value={eventFilter}
              onChange={(e) => setEventFilter(e.target.value)}
              aria-label="Filtrar por tipo de evento"
            >
              <option value="ALL">Todos os eventos</option>
              {distinctEventTypes.map((et) => (
                <option key={et} value={et}>
                  {AUDIT_EVENT_LABELS[et as keyof typeof AUDIT_EVENT_LABELS] ?? et}
                </option>
              ))}
            </select>
          </div>
        </div>

        {filteredAudit.length === 0 ? (
          <div className="empty-state">
            <p style={{ margin: 0 }}>Nenhum evento de auditoria corresponde aos filtros atuais.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: 32 }} />
                  <th>Horário</th>
                  <th>Evento</th>
                  <th>Ator</th>
                  <th>SKU / Bling ID</th>
                  <th>Resumo</th>
                </tr>
              </thead>
              <tbody>
                {filteredAudit.map((ev) => {
                  const expanded = expandedAuditIds.has(ev.id);
                  const meta = ev.metadata ?? {};
                  const skuVal = extractMetaField(meta, ['sku', 'parentSku', 'codigo']);
                  const blingIdVal = extractMetaField(meta, [
                    'blingProductId',
                    'blingParentProductId',
                    'productId',
                    'movementId',
                  ]);
                  const hasMeta = Object.keys(meta).length > 0;

                  return (
                    <tr
                      key={ev.id}
                      className={hasMeta ? 'clickable' : undefined}
                      onClick={() => hasMeta && toggleAuditRow(ev.id)}
                    >
                      <td style={{ verticalAlign: 'top' }}>
                        {hasMeta &&
                          (expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}
                      </td>
                      <td className="tabular" style={{ whiteSpace: 'nowrap', fontSize: 12.5, verticalAlign: 'top' }}>
                        {formatDateTime(ev.createdAt, true)}
                      </td>
                      <td style={{ verticalAlign: 'top' }}>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>
                          {AUDIT_EVENT_LABELS[ev.eventType] ?? ev.eventType}
                        </div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                          {ev.eventType}
                        </div>
                      </td>
                      <td style={{ verticalAlign: 'top', whiteSpace: 'nowrap' }}>
                        <span className="badge badge-neutral">
                          {AUDIT_ACTOR_LABELS[ev.actorType]}: {ev.actorId}
                        </span>
                      </td>
                      <td className="mono" style={{ verticalAlign: 'top', fontSize: 12 }}>
                        {skuVal && <div>{skuVal}</div>}
                        {blingIdVal && (
                          <div style={{ color: 'var(--ink-muted)' }}>Bling #{blingIdVal}</div>
                        )}
                        {!skuVal && !blingIdVal && <span style={{ color: 'var(--ink-muted)' }}>—</span>}
                      </td>
                      <td style={{ verticalAlign: 'top' }}>
                        <div>{ev.summary}</div>
                        {(ev.previousState || ev.nextState) && (
                          <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 2 }}>
                            {ev.previousState ?? '—'} → {ev.nextState ?? '—'}
                          </div>
                        )}
                        {expanded && hasMeta && (
                          <pre className="audit-meta-pre">{JSON.stringify(meta, null, 2)}</pre>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
