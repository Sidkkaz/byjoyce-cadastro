import type {
  AuditActorType,
  AuditEventType,
  ConfidenceLevel,
  OperationState,
  StockSyncStatus,
} from '@byjoyce/shared';

export type BadgeTone = 'success' | 'info' | 'warning' | 'danger' | 'neutral';

export const IN_PROGRESS_OPERATION_STATES: ReadonlySet<OperationState> = new Set<OperationState>([
  'RECEIVED',
  'PARSING',
  'APPROVED',
  'COMMITTING',
  'PRODUCTS_CREATED',
  'STOCK_SYNCING',
  'STOCK_VERIFYING',
]);

export const OPERATION_STATE_META: Record<OperationState, { label: string; tone: BadgeTone }> = {
  RECEIVED: { label: 'Recebido', tone: 'neutral' },
  PARSING: { label: 'Interpretando', tone: 'info' },
  DRAFT_READY: { label: 'Pronto p/ revisão', tone: 'success' },
  NEEDS_REVIEW: { label: 'Revisão pendente', tone: 'warning' },
  APPROVED: { label: 'Aprovado', tone: 'info' },
  COMMITTING: { label: 'Enviando ao Bling', tone: 'info' },
  PRODUCTS_CREATED: { label: 'Produto criado', tone: 'info' },
  STOCK_SYNCING: { label: 'Lançando estoque', tone: 'info' },
  STOCK_VERIFYING: { label: 'Conferindo estoque', tone: 'info' },
  COMPLETED: { label: 'Publicado no Bling', tone: 'success' },
  FAILED: { label: 'Falhou', tone: 'danger' },
  PARTIAL_SUCCESS: { label: 'Sucesso parcial', tone: 'warning' },
  CANCELLED: { label: 'Cancelado', tone: 'neutral' },
  EXPIRED: { label: 'Expirado', tone: 'neutral' },
  NEEDS_MANUAL_INTERVENTION: { label: 'Intervenção manual', tone: 'danger' },
};

export const STOCK_STATUS_META: Record<StockSyncStatus, { label: string; tone: BadgeTone }> = {
  PENDING: { label: 'Pendente', tone: 'neutral' },
  POSTED: { label: 'Lançado', tone: 'info' },
  VERIFIED: { label: 'Conferido', tone: 'success' },
  MISMATCH: { label: 'Divergência', tone: 'danger' },
  FAILED: { label: 'Falha', tone: 'danger' },
  SKIPPED: { label: 'Sem estoque', tone: 'neutral' },
};

export const CONFIDENCE_META: Record<ConfidenceLevel, { label: string; tone: BadgeTone }> = {
  HIGH: { label: 'Confiança alta', tone: 'success' },
  MEDIUM: { label: 'Confiança média', tone: 'warning' },
  LOW: { label: 'Confiança baixa', tone: 'danger' },
};

export const FISCAL_ORIGIN_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: '0 — Nacional' },
  { value: 1, label: '1 — Estrangeira (Importação direta)' },
  { value: 2, label: '2 — Estrangeira (Adquirida no mercado interno)' },
  { value: 3, label: '3 — Nacional (Conteúdo de importação > 40%)' },
  { value: 4, label: '4 — Nacional (Processos produtivos básicos)' },
  { value: 5, label: '5 — Nacional (Conteúdo de importação <= 40%)' },
  { value: 6, label: '6 — Estrangeira (Importação direta sem similar)' },
  { value: 7, label: '7 — Estrangeira (Mercado interno sem similar)' },
  { value: 8, label: '8 — Nacional (Conteúdo de importação > 70%)' },
];

export const AUDIT_ACTOR_LABELS: Record<AuditActorType, string> = {
  system: 'Sistema',
  n8n: 'n8n',
  whatsapp: 'WhatsApp',
  operator: 'Operador',
  bling: 'Bling',
};

export const AUDIT_EVENT_LABELS: Record<AuditEventType, string> = {
  INGEST_RECEIVED: 'Mensagem recebida',
  INGEST_DUPLICATE_IGNORED: 'Duplicata ignorada',
  INGEST_REJECTED_AUTH: 'Rejeitado (autenticação)',
  INGEST_REJECTED_SENDER: 'Rejeitado (remetente)',
  PARSE_STARTED: 'Interpretação iniciada',
  PARSE_COMPLETED: 'Interpretação concluída',
  PARSE_FAILED: 'Falha na interpretação',
  SKU_SCAN_STARTED: 'Varredura de SKUs iniciada',
  SKU_RESERVED: 'SKU reservado',
  SKU_RECALCULATED: 'SKU recalculado',
  SKU_RESERVATION_RELEASED: 'Reserva de SKU liberada',
  DRAFT_CREATED: 'Rascunho criado',
  DRAFT_EDITED: 'Rascunho editado',
  DRAFT_APPROVED: 'Aprovado pelo operador',
  DRAFT_CANCELLED: 'Rascunho cancelado',
  DRAFT_EXPIRED: 'Rascunho expirado',
  BLING_OAUTH_CONNECTED: 'Bling conectado',
  BLING_OAUTH_REFRESHED: 'Token Bling renovado',
  BLING_OAUTH_FAILED: 'Erro OAuth Bling',
  BLING_OAUTH_DISCONNECTED: 'Bling desconectado',
  COMMIT_STARTED: 'Envio ao Bling iniciado',
  BLING_PRODUCT_CREATE_REQUESTED: 'Criação de produto solicitada',
  BLING_PRODUCT_CREATED: 'Produto criado no Bling',
  BLING_PRODUCT_CREATE_FAILED: 'Falha ao criar produto',
  BLING_STOCK_SYNC_STARTED: 'Sincronização de estoque iniciada',
  BLING_STOCK_POSTED: 'Estoque lançado no Bling',
  BLING_STOCK_POST_FAILED: 'Falha ao lançar estoque',
  BLING_STOCK_VERIFIED: 'Estoque conferido',
  BLING_STOCK_MISMATCH: 'Divergência de estoque',
  OPERATION_COMPLETED: 'Operação concluída',
  OPERATION_PARTIAL_SUCCESS: 'Sucesso parcial',
  OPERATION_FAILED: 'Operação falhou',
  OPERATION_NEEDS_MANUAL_INTERVENTION: 'Intervenção manual necessária',
  OPERATION_RETRIED: 'Operação retomada',
  OPERATION_RECONCILED: 'Operação reconciliada',
  STATE_TRANSITION: 'Transição de estado',
};

const brlFormatter = new Intl.NumberFormat('pt-BR', {
  style: 'currency',
  currency: 'BRL',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const dateTimeFormatter = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const dateTimeSecondsFormatter = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export function formatBRL(value: number): string {
  if (!Number.isFinite(value)) return 'R$ 0,00';
  return brlFormatter.format(value);
}

export function formatDateTime(iso: string | null | undefined, withSeconds = false): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return withSeconds ? dateTimeSecondsFormatter.format(date) : dateTimeFormatter.format(date);
}

export function formatWeightKg(kg: number | null | undefined): string {
  if (kg === null || kg === undefined || !Number.isFinite(kg)) return '—';
  return `${kg.toFixed(3).replace('.', ',')} kg`;
}

export function safeExternalHttpUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}
