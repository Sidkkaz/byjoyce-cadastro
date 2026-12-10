import type { AuthUser } from '@byjoyce/shared';
import { AlertCircle, Lock, LogIn } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { ApiClientError, apiClient } from '../api/client';

interface LoginViewProps {
  onAuthenticated: (user: AuthUser) => void;
}

export function LoginView({ onAuthenticated }: LoginViewProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setError('Informe usuário e senha para entrar.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiClient.login({
        username: trimmedUser,
        password,
      });
      onAuthenticated(res.user);
    } catch (err) {
      if (err instanceof ApiClientError) {
        if (err.status === 401) {
          setError('Usuário ou senha inválidos.');
        } else {
          setError(err.message);
        }
      } else {
        setError('Erro inesperado ao autenticar.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-shell">
      <div className="login-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18 }}>
          <span className="brand-mark">BJ</span>
          <div>
            <div style={{ fontWeight: 700, fontSize: 16, letterSpacing: '-0.02em' }}>
              Byjoyce Cadastro
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
              Painel interno de revisão e envio ao Bling
            </div>
          </div>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {error && (
            <div className="banner banner-danger" role="alert">
              <div className="banner-content">
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{error}</span>
              </div>
            </div>
          )}

          <div className="field-group">
            <label htmlFor="login-username" className="field-label">
              Usuário ou e-mail do operador
            </label>
            <input
              id="login-username"
              type="text"
              className="input"
              autoComplete="username"
              placeholder="operador"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              disabled={submitting}
              autoFocus
            />
          </div>

          <div className="field-group">
            <label htmlFor="login-password" className="field-label">
              Senha
            </label>
            <input
              id="login-password"
              type="password"
              className="input"
              autoComplete="current-password"
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={submitting}
            />
          </div>

          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', padding: '10px 14px', marginTop: 4 }}
            disabled={submitting}
          >
            <LogIn size={16} />
            {submitting ? 'Entrando…' : 'Entrar no painel'}
          </button>

          <div
            style={{
              marginTop: 6,
              paddingTop: 12,
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 11.5,
              color: 'var(--ink-muted)',
            }}
          >
            <Lock size={12} />
            <span>Nenhuma alteração é enviada ao Bling sem aprovação humana explícita.</span>
          </div>
        </form>
      </div>
    </div>
  );
}
