import crypto from 'node:crypto';
import type { AuthUser } from '@byjoyce/shared';
import type { EnvConfig } from '../config/env.js';
import type {
  OperatorSessionRecord,
  OperatorSessionsRepository,
} from '../storage/repositories.js';
import { timingSafeEqualStrings } from './hmac.js';

export const SESSION_COOKIE_NAME = 'byjoyce_session';
export const CSRF_COOKIE_NAME = 'byjoyce_csrf';

export function hashPasswordScrypt(password: string, saltHex?: string): string {
  const salt = saltHex ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const salt = parts[1]!;
  const expectedHex = parts[2]!;
  const derivedHex = crypto.scryptSync(password, salt, 64).toString('hex');
  return timingSafeEqualStrings(derivedHex, expectedHex);
}

export function hashSessionToken(rawToken: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawToken, 'utf8').digest('hex');
}

export interface AuthenticatedSession {
  sessionId: string;
  user: AuthUser;
  csrfToken: string;
  expiresAt: string;
}

export class OperatorAuthService {
  private readonly adminUsername: string;
  private readonly adminPasswordHash: string;
  private readonly sessionSecret: string;
  private readonly sessionTtlHours: number;

  constructor(
    env: EnvConfig,
    private readonly sessionsRepo: OperatorSessionsRepository,
  ) {
    this.adminUsername = env.OPERATOR_ADMIN_USERNAME;
    this.adminPasswordHash = env.OPERATOR_ADMIN_PASSWORD.startsWith('scrypt$')
      ? env.OPERATOR_ADMIN_PASSWORD
      : hashPasswordScrypt(env.OPERATOR_ADMIN_PASSWORD);
    this.sessionSecret = env.OPERATOR_SESSION_SECRET;
    this.sessionTtlHours = env.OPERATOR_SESSION_TTL_HOURS;
  }

  public login(
    username: string,
    password: string,
  ): {
    rawSessionToken: string;
    session: AuthenticatedSession;
  } | null {
    const userMatches = timingSafeEqualStrings(username.trim(), this.adminUsername);
    const passMatches = verifyPasswordScrypt(password, this.adminPasswordHash);
    if (!userMatches || !passMatches) {
      return null;
    }

    const rawSessionToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashSessionToken(rawSessionToken, this.sessionSecret);
    const csrfToken = crypto.randomBytes(24).toString('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.sessionTtlHours * 3600 * 1000).toISOString();

    const record: OperatorSessionRecord = {
      id: crypto.randomUUID(),
      tokenHash,
      csrfToken,
      username: this.adminUsername,
      role: 'admin',
      expiresAt,
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
    };

    this.sessionsRepo.create(record);

    return {
      rawSessionToken,
      session: {
        sessionId: record.id,
        user: { username: record.username, role: record.role },
        csrfToken: record.csrfToken,
        expiresAt: record.expiresAt,
      },
    };
  }

  public verifySessionCookie(rawSessionToken: string | undefined): AuthenticatedSession | null {
    if (!rawSessionToken || !rawSessionToken.trim()) {
      return null;
    }
    const tokenHash = hashSessionToken(rawSessionToken.trim(), this.sessionSecret);
    const record = this.sessionsRepo.getByTokenHash(tokenHash);
    if (!record) return null;

    this.sessionsRepo.touch(tokenHash);
    return {
      sessionId: record.id,
      user: { username: record.username, role: record.role },
      csrfToken: record.csrfToken,
      expiresAt: record.expiresAt,
    };
  }

  public verifyCsrf(params: {
    session: AuthenticatedSession;
    csrfCookie: string | undefined;
    csrfHeader: string | undefined;
  }): boolean {
    if (!params.csrfCookie || !params.csrfHeader) {
      return false;
    }
    return (
      timingSafeEqualStrings(params.csrfHeader, params.csrfCookie) &&
      timingSafeEqualStrings(params.csrfHeader, params.session.csrfToken)
    );
  }

  public logout(rawSessionToken: string | undefined): void {
    if (!rawSessionToken) return;
    const tokenHash = hashSessionToken(rawSessionToken.trim(), this.sessionSecret);
    this.sessionsRepo.deleteByTokenHash(tokenHash);
  }
}
