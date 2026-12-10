import type { AuthUser, BlingOAuthStatusResponse } from '@byjoyce/shared';
import { AlertCircle, CheckCircle2, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ApiClientError, apiClient } from './api/client';
import { AppHeader } from './components/AppHeader';
import { DraftListView } from './components/DraftListView';
import { DraftReviewView } from './components/DraftReviewView';
import { LoginView } from './components/LoginView';
import { OperationResultView } from './components/OperationResultView';
import { OperationsListView } from './components/OperationsListView';
import { useAppRouter } from './lib/router';

export function App() {
  const { route, navigate } = useAppRouter();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [blingStatus, setBlingStatus] = useState<BlingOAuthStatusResponse | null>(null);
  const [globalBanner, setGlobalBanner] = useState<{
    tone: 'success' | 'danger' | 'warning';
    text: string;
  } | null>(null);

  const refreshBlingStatus = useCallback(async () => {
    try {
      const status = await apiClient.getBlingOAuthStatus();
      setBlingStatus(status);
    } catch {
      setBlingStatus(null);
    }
  }, []);

  // Inspect OAuth callback query parameters once on mount
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oauthResult = params.get('oauth') ?? params.get('bling_oauth') ?? params.get('bling');
    const oauthReason = params.get('reason') ?? params.get('error');
    if (oauthResult) {
      if (oauthResult === 'connected' || oauthResult === 'ok') {
        setGlobalBanner({
          tone: 'success',
          text: 'Conta Bling API v3 conectada com sucesso.',
        });
      } else {
        setGlobalBanner({
          tone: 'danger',
          text: oauthReason
            ? `Falha ao conectar conta Bling: ${oauthReason}`
            : 'Não foi possível concluir a autorização OAuth do Bling.',
        });
      }
      params.delete('oauth');
      params.delete('bling_oauth');
      params.delete('bling');
      params.delete('reason');
      params.delete('error');
      const remaining = params.toString();
      const nextUrl = `${window.location.pathname}${remaining ? `?${remaining}` : ''}`;
      window.history.replaceState({}, '', nextUrl);
    }
  }, []);

  // Restore operator session on boot
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const me = await apiClient.getMe();
        if (!active) return;
        setUser(me.user);
        await refreshBlingStatus();
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiClientError && err.status === 401) {
          setUser(null);
        } else {
          setUser(null);
        }
      } finally {
        if (active) setAuthChecking(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [refreshBlingStatus]);

  const handleAuthenticated = async (authenticatedUser: AuthUser) => {
    setUser(authenticatedUser);
    if (route.page === 'login') {
      navigate('/', { replace: true });
    }
    await refreshBlingStatus();
  };

  const handleLogout = async () => {
    await apiClient.logout();
    setUser(null);
    setBlingStatus(null);
    navigate('/login', { replace: true });
  };

  if (authChecking) {
    return (
      <div className="login-shell">
        <div style={{ textAlign: 'center', color: 'var(--ink-muted)' }}>
          <RefreshCw size={22} className="spin" />
          <p style={{ marginTop: 10 }}>Verificando sessão…</p>
        </div>
      </div>
    );
  }

  if (!user || route.page === 'login') {
    return (
      <>
        {globalBanner && (
          <div
            className={`banner banner-${globalBanner.tone}`}
            style={{ maxWidth: 480, margin: '16px auto 0' }}
            role="status"
          >
            <div className="banner-content">
              {globalBanner.tone === 'success' ? (
                <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              ) : (
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              )}
              <span>{globalBanner.text}</span>
            </div>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setGlobalBanner(null)}
            >
              Fechar
            </button>
          </div>
        )}
        <LoginView onAuthenticated={(u) => void handleAuthenticated(u)} />
      </>
    );
  }

  return (
    <div className="app-shell">
      <AppHeader
        user={user}
        blingStatus={blingStatus}
        route={route}
        onNavigate={(to) => navigate(to)}
        onLogout={handleLogout}
        onRefreshBlingStatus={refreshBlingStatus}
        onError={(msg) => setGlobalBanner({ tone: 'danger', text: msg })}
      />

      <main className="app-main">
        {globalBanner && (
          <div className={`banner banner-${globalBanner.tone}`} style={{ marginBottom: 18 }} role="status">
            <div className="banner-content">
              {globalBanner.tone === 'success' ? (
                <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              ) : (
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              )}
              <span>{globalBanner.text}</span>
            </div>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setGlobalBanner(null)}
            >
              Fechar
            </button>
          </div>
        )}

        {route.page === 'drafts' && (
          <DraftListView
            blingStatus={blingStatus}
            onOpenDraft={(id) => navigate(`/drafts/${encodeURIComponent(id)}`)}
            onOpenOperation={(id) => navigate(`/operations/${encodeURIComponent(id)}`)}
          />
        )}

        {route.page === 'draft-review' && (
          <DraftReviewView
            draftId={route.draftId}
            blingStatus={blingStatus}
            onBack={() => navigate('/')}
            onOpenOperation={(id) => navigate(`/operations/${encodeURIComponent(id)}`)}
          />
        )}

        {route.page === 'operations' && (
          <OperationsListView
            onOpenOperation={(id) => navigate(`/operations/${encodeURIComponent(id)}`)}
            onOpenDraft={(id) => navigate(`/drafts/${encodeURIComponent(id)}`)}
          />
        )}

        {route.page === 'operation-detail' && (
          <OperationResultView
            operationId={route.operationId}
            onBack={() => navigate('/operations')}
            onOpenDraft={(id) => navigate(`/drafts/${encodeURIComponent(id)}`)}
          />
        )}
      </main>
    </div>
  );
}
