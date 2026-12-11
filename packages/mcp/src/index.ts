import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const BASE_URL = (
  process.env.BYJOYCE_API_URL || 'https://projeto-pessoal-byjoyce-cadastro.yc044p.easypanel.host'
).replace(/\/+$/, '');
const USERNAME = process.env.BYJOYCE_USERNAME || 'admin';
const PASSWORD = process.env.BYJOYCE_PASSWORD || '';

class ByjoyceBackendClient {
  private sessionCookie = '';
  private csrfCookie = '';
  private csrfToken = '';

  private async login(): Promise<void> {
    if (!PASSWORD) {
      throw new Error('BYJOYCE_PASSWORD is not configured in MCP server environment.');
    }
    const res = await fetch(`${BASE_URL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Login failed (${res.status}): ${text}`);
    }
    const setCookies = res.headers.getSetCookie?.() ?? [];
    for (const raw of setCookies) {
      const pair = raw.split(';', 1)[0] || '';
      if (pair.startsWith('byjoyce_session=')) this.sessionCookie = pair;
      if (pair.startsWith('byjoyce_csrf=')) this.csrfCookie = pair;
    }
    const data = JSON.parse(text) as { csrfToken?: string };
    this.csrfToken = data.csrfToken || '';
  }

  private async ensureSession(): Promise<void> {
    if (!this.sessionCookie) {
      await this.login();
    }
  }

  public async request(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    opts: { body?: unknown; auth?: boolean } = {},
  ): Promise<{ status: number; data: unknown }> {
    const needsAuth = opts.auth ?? true;
    const exec = async () => {
      const headers: Record<string, string> = {};
      if (opts.body !== undefined) {
        headers['content-type'] = 'application/json';
      }
      if (needsAuth) {
        await this.ensureSession();
        const cookies = [this.sessionCookie, this.csrfCookie].filter(Boolean).join('; ');
        if (cookies) headers['cookie'] = cookies;
        if (method !== 'GET' && this.csrfToken) {
          headers['x-csrf-token'] = this.csrfToken;
        }
      }
      const res = await fetch(`${BASE_URL}${path}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // leave as text
      }
      return { status: res.status, data: parsed };
    };

    let result = await exec();
    if (needsAuth && result.status === 401) {
      this.sessionCookie = '';
      this.csrfCookie = '';
      this.csrfToken = '';
      result = await exec();
    }
    return result;
  }
}

const client = new ByjoyceBackendClient();

function toToolResult(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

const server = new McpServer({
  name: 'byjoyce-cadastro',
  version: '1.0.0',
});

server.tool(
  'byjoyce_health',
  'Check live health and readiness (SQLite WAL, Redis, Bling OAuth state) of the Byjoyce Cadastro backend.',
  {},
  async () => {
    const [health, ready] = await Promise.all([
      client.request('GET', '/api/v1/health', { auth: false }),
      client.request('GET', '/api/v1/ready', { auth: false }),
    ]);
    return toToolResult({ baseUrl: BASE_URL, health, ready });
  },
);

server.tool(
  'byjoyce_bling_status',
  'Check authenticated Bling API v3 OAuth connection status (connected, expiresAt, connectionState, lastError).',
  {},
  async () => {
    const res = await client.request('GET', '/api/v1/oauth/bling/status');
    return toToolResult(res, res.status >= 400);
  },
);

server.tool(
  'byjoyce_bling_authorize_url',
  'Generate a fresh Bling OAuth 2.0 authorization URL with a persisted CSRF state so the operator can connect Bling in 1 click.',
  {},
  async () => {
    const res = await client.request('GET', '/api/v1/oauth/bling/authorize');
    return toToolResult(res, res.status >= 400);
  },
);

server.tool(
  'byjoyce_list_deposits',
  'List active Bling deposits (IDs and names) via the Byjoyce backend.',
  {},
  async () => {
    const res = await client.request('GET', '/api/v1/deposits');
    return toToolResult(res, res.status >= 400);
  },
);

server.tool(
  'byjoyce_list_drafts',
  'List product drafts received from WhatsApp with optional state/search filters.',
  {
    state: z.string().optional().describe('Optional FSM state filter, e.g. NEEDS_REVIEW, COMPLETED'),
    search: z.string().optional().describe('Optional search text'),
    page: z.number().int().min(1).optional().default(1),
    pageSize: z.number().int().min(1).max(100).optional().default(20),
  },
  async ({ state, search, page, pageSize }) => {
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(pageSize),
    });
    if (state) params.set('state', state);
    if (search) params.set('search', search);
    const res = await client.request('GET', `/api/v1/drafts?${params.toString()}`);
    return toToolResult(res, res.status >= 400);
  },
);

server.tool(
  'byjoyce_get_draft',
  'Get full details of a product draft (parent, variations, SKUs, inherited/overridden/pending fields, validation issues).',
  {
    draftId: z.string().min(1),
  },
  async ({ draftId }) => {
    const res = await client.request('GET', `/api/v1/drafts/${encodeURIComponent(draftId)}`);
    return toToolResult(res, res.status >= 400);
  },
);

server.tool(
  'byjoyce_validate_draft',
  'Run server-side domain and fiscal validation on a draft without publishing to Bling.',
  {
    draftId: z.string().min(1),
  },
  async ({ draftId }) => {
    const res = await client.request('POST', `/api/v1/drafts/${encodeURIComponent(draftId)}/validate`, {
      body: {},
    });
    return toToolResult(res, res.status >= 400);
  },
);

server.tool(
  'byjoyce_list_operations',
  'List publish operations and their current FSM states.',
  {
    state: z.string().optional(),
    page: z.number().int().min(1).optional().default(1),
    pageSize: z.number().int().min(1).max(100).optional().default(20),
  },
  async ({ state, page, pageSize }) => {
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(pageSize),
    });
    if (state) params.set('state', state);
    const res = await client.request('GET', `/api/v1/operations?${params.toString()}`);
    return toToolResult(res, res.status >= 400);
  },
);

server.tool(
  'byjoyce_get_operation',
  'Get full operation status, Bling IDs, stock consistency report, and append-only audit trail.',
  {
    operationId: z.string().min(1),
  },
  async ({ operationId }) => {
    const [opRes, auditRes] = await Promise.all([
      client.request('GET', `/api/v1/operations/${encodeURIComponent(operationId)}`),
      client.request('GET', `/api/v1/operations/${encodeURIComponent(operationId)}/audit`),
    ]);
    return toToolResult(
      { operation: opRes.data, audit: auditRes.data },
      opRes.status >= 400 || auditRes.status >= 400,
    );
  },
);

server.tool(
  'byjoyce_get_metrics',
  'Fetch operational counters and metrics from the Byjoyce backend.',
  {},
  async () => {
    const res = await client.request('GET', '/api/v1/metrics');
    return toToolResult(res, res.status >= 400);
  },
);

server.tool(
  'byjoyce_list_parent_skus',
  'Scan Bling GET /produtos and list all existing parent SKUs with prefix summary.',
  {},
  async () => {
    const res = await client.request('GET', '/api/v1/catalog/parent-skus');
    return toToolResult(res, res.status >= 400);
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Fatal MCP error:', err);
  process.exit(1);
});
