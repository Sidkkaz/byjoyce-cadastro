-- Migration 001: Initial durable schema for Byjoyce Cadastro (SQLite WAL)

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY,
  correlation_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  source_channel TEXT NOT NULL CHECK (source_channel IN ('whatsapp', 'manual')),
  source_message_id TEXT,
  state TEXT NOT NULL,
  draft_id TEXT,
  bling_parent_product_id INTEGER,
  last_error_code TEXT,
  last_error_message TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  stock_report_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_operations_state ON operations(state);
CREATE INDEX IF NOT EXISTS idx_operations_correlation_id ON operations(correlation_id);
CREATE INDEX IF NOT EXISTS idx_operations_source_message_id ON operations(source_message_id);
CREATE INDEX IF NOT EXISTS idx_operations_created_at ON operations(created_at DESC);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL,
  draft_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  sku TEXT NOT NULL,
  sku_prefix TEXT NOT NULL,
  product_format TEXT NOT NULL CHECK (product_format IN ('S', 'V')),
  price REAL NOT NULL,
  cost_price REAL NOT NULL,
  total_quantity INTEGER NOT NULL DEFAULT 0,
  variation_count INTEGER NOT NULL DEFAULT 0,
  blocking_issue_count INTEGER NOT NULL DEFAULT 0,
  warning_issue_count INTEGER NOT NULL DEFAULT 0,
  confidence TEXT NOT NULL,
  sender_name TEXT,
  bling_parent_product_id INTEGER,
  approved_by TEXT,
  approved_at TEXT,
  expires_at TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drafts_state ON drafts(state);
CREATE INDEX IF NOT EXISTS idx_drafts_sku ON drafts(sku);
CREATE INDEX IF NOT EXISTS idx_drafts_updated_at ON drafts(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_drafts_expires_at ON drafts(expires_at);

CREATE TABLE IF NOT EXISTS draft_revisions (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL,
  draft_hash TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  changes_json TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(draft_id, version)
);

CREATE INDEX IF NOT EXISTS idx_draft_revisions_draft_id ON draft_revisions(draft_id, version DESC);

CREATE TABLE IF NOT EXISTS operation_steps (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  step_type TEXT NOT NULL,
  target_key TEXT NOT NULL,
  status TEXT NOT NULL,
  bling_id INTEGER,
  payload_json TEXT,
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(operation_id, step_type, target_key)
);

CREATE INDEX IF NOT EXISTS idx_operation_steps_operation_id ON operation_steps(operation_id);

CREATE TABLE IF NOT EXISTS sku_reservations (
  sku TEXT PRIMARY KEY,
  sku_upper TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  sequence_number INTEGER,
  draft_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RESERVED', 'COMMITTED', 'RELEASED')),
  reserved_at TEXT NOT NULL,
  expires_at TEXT,
  committed_at TEXT,
  released_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sku_reservations_draft_id ON sku_reservations(draft_id);
CREATE INDEX IF NOT EXISTS idx_sku_reservations_prefix_status ON sku_reservations(prefix, status);

CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  correlation_id TEXT NOT NULL,
  operation_id TEXT,
  draft_id TEXT,
  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  previous_state TEXT,
  next_state TEXT,
  summary TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_operation_id ON audit_events(operation_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_audit_events_correlation_id ON audit_events(correlation_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_audit_events_draft_id ON audit_events(draft_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_audit_events_created_at ON audit_events(created_at DESC);

-- Strictly append-only enforcement for audit_events
CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is strictly append-only; UPDATE is prohibited');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is strictly append-only; DELETE is prohibited');
END;

-- Bling OAuth2 encrypted tokens (TEXT supports arbitrarily large JWT ciphertexts >= 4096 chars)
CREATE TABLE IF NOT EXISTS bling_tokens (
  account_key TEXT PRIMARY KEY DEFAULT 'default',
  connection_state TEXT NOT NULL,
  access_token_ciphertext TEXT NOT NULL,
  refresh_token_ciphertext TEXT NOT NULL,
  token_type TEXT NOT NULL DEFAULT 'Bearer',
  scope TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  refresh_expires_at TEXT,
  last_refreshed_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires_at ON oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS ingest_dedup (
  message_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  instance TEXT NOT NULL,
  operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  draft_id TEXT,
  payload_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_nonces (
  nonce TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ingest_nonces_expires_at ON ingest_nonces(expires_at);

CREATE TABLE IF NOT EXISTS operator_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  username TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'operator')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_operator_sessions_expires_at ON operator_sessions(expires_at);
