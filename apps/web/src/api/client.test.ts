import { CSRF_HEADER } from '@byjoyce/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError, apiClient, setCsrfToken } from './client';

describe('apiClient contract & security', () => {
  afterEach(() => {
    setCsrfToken(null);
    vi.restoreAllMocks();
  });

  it('attaches credentials=include and x-csrf-token on mutating calls after login', async () => {
    const fetchMock = vi.fn<typeof fetch>();

    // 1. Login response returns csrfToken
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          user: { username: 'joyce', role: 'admin' },
          csrfToken: 'csrf-secret-token',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    // 2. Mutating POST /drafts/:id/validate receives CSRF header
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: 'DRAFT_NOT_FOUND',
            message: 'Rascunho não encontrado',
            correlationId: 'corr-1',
            retryable: false,
          },
        }),
        { status: 404, headers: { 'content-type': 'application/json' } },
      ),
    );

    vi.stubGlobal('fetch', fetchMock);

    const loginRes = await apiClient.login({ username: 'joyce', password: 'secret' });
    expect(loginRes.user.username).toBe('joyce');

    await expect(apiClient.validateDraft('missing-id')).rejects.toThrow(ApiClientError);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [secondUrl, secondInit] = fetchMock.mock.calls[1]!;
    expect(secondUrl).toBe('/api/v1/drafts/missing-id/validate');
    expect(secondInit?.credentials).toBe('include');
    const headers = secondInit?.headers as Record<string, string>;
    expect(headers[CSRF_HEADER]).toBe('csrf-secret-token');
  });
});
