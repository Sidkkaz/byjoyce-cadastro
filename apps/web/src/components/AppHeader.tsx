import type { AuthUser, BlingOAuthStatusResponse } from '@byjoyce/shared';
import { Activity, ExternalLink, Inbox, LogOut, RefreshCw, Unlink } from 'lucide-react';
import { useState } from 'react';
import { apiClient } from '../api/client';
import type { AppRoute } from '../lib/router';

interface AppHeaderProps {
  user: AuthUser;
  blingStatus: BlingOAuthStatusResponse | null;
  route: AppRoute;
  onNavigate: (to: string) => void;
  onLogout: () => Promise<void>;
  onRefreshBlingStatus: () => Promise<void>;
  onError: (msg: string) => void;
}

export function AppHeader({
  user,
  blingStatus,
  route,
  onNavigate,
  onLogout,
  onRefreshBlingStatus,
  onError,
}: AppHeaderProps) {
  const [connecting, setConnecting] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [showBlingMenu, setShowBlingMenu] = useState(false);

  const isConnected = blingStatus?.connected === true && blingStatus.connectionState === 'CONNECTED';
  const needsReauth = blingStatus?.connectionState === 'NEEDS_REAUTH';

  const handleConnectBling = async () => {
    setConnecting(true);
    try {
      const { authorizeUrl } = await apiClient.getBlingAuthorizeUrl();
      window.location.assign(authorizeUrl);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Erro ao iniciar conexão OAuth com o Bling.');
      setConnecting(false);
    }
  };

  const handleDisconnectBling = async () => {
    setShowBlingMenu(false);
    try {
      await apiClient.disconnectBling();
      await onRefreshBlingStatus();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Erro ao desconectar Bling.');
    }
  };

  const handleLogoutClick = async () => {
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <header className="app-header">
      <div className="app-header-inner">
        <div className="brand-group">
          <a
            href="/"
            className="brand-link"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('/');
            }}
          >
            <span className="brand-mark">BJ</span>
            <span>Byjoyce Cadastro</span>
            <span className="brand-sub">· Bling v3</span>
          </a>

          <nav className="nav-links" aria-label="Navegação principal">
            <button
              type="button"
              className={`nav-tab ${route.page === 'drafts' || route.page === 'draft-review' ? 'active' : ''}`}
              onClick={() => onNavigate('/')}
            >
              <Inbox size={15} />
              Rascunhos
            </button>
            <button
              type="button"
              className={`nav-tab ${route.page === 'operations' || route.page === 'operation-detail' ? 'active' : ''}`}
              onClick={() => onNavigate('/operations')}
            >
              <Activity size={15} />
              Operações &amp; Auditoria
            </button>
          </nav>
        </div>

        <div className="header-actions">
          <div style={{ position: 'relative' }}>
            {isConnected ? (
              <button
                type="button"
                className="bling-badge-btn connected"
                onClick={() => setShowBlingMenu((prev) => !prev)}
                title="Conexão ativa com o Bling API v3"
              >
                <span className="status-dot" />
                Bling conectado
              </button>
            ) : (
              <button
                type="button"
                className="bling-badge-btn disconnected"
                onClick={handleConnectBling}
                disabled={connecting}
                title={blingStatus?.lastError ?? 'Clique para autorizar o Bling API v3'}
              >
                <span className="status-dot" />
                {connecting
                  ? 'Redirecionando…'
                  : needsReauth
                    ? 'Reconectar Bling'
                    : 'Conectar Bling'}
                <ExternalLink size={12} />
              </button>
            )}

            {showBlingMenu && isConnected && (
              <div
                className="card"
                style={{
                  position: 'absolute',
                  right: 0,
                  top: 'calc(100% + 8px)',
                  minWidth: 240,
                  padding: 12,
                  boxShadow: 'var(--shadow-sm)',
                  zIndex: 40,
                }}
              >
                <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginBottom: 10 }}>
                  <div>
                    <strong>Status:</strong> Conectado (JWT v3)
                  </div>
                  {blingStatus?.expiresAt && (
                    <div className="tabular" style={{ marginTop: 3 }}>
                      Token válido até {new Date(blingStatus.expiresAt).toLocaleString('pt-BR')}
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={async () => {
                      setShowBlingMenu(false);
                      await onRefreshBlingStatus();
                    }}
                  >
                    <RefreshCw size={12} />
                    Atualizar
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => {
                      setShowBlingMenu(false);
                      void handleConnectBling();
                    }}
                  >
                    <ExternalLink size={12} />
                    Reconectar
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    onClick={handleDisconnectBling}
                  >
                    <Unlink size={12} />
                    Desconectar
                  </button>
                </div>
              </div>
            )}
          </div>

          <span className="operator-pill" title={`Perfil: ${user.role}`}>
            {user.username}
          </span>

          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={handleLogoutClick}
            disabled={loggingOut}
            title="Sair"
          >
            <LogOut size={15} />
            Sair
          </button>
        </div>
      </div>
    </header>
  );
}
