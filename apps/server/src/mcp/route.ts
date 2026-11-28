import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { ApiError, unauthorized } from '../lib/errors.js';
import { resolveAccessToken } from '../oauth/store.js';
import type { AppDeps, AppEnv } from '../types.js';
import { ConfirmStore } from './confirm.js';
import type { ToolContext } from './context.js';
import { buildMcpServer } from './server.js';

/** Remote MCP endpoint: stateless Streamable HTTP, OAuth bearer auth. */
export function mcpRoutes(deps: AppDeps) {
  const { prisma, config } = deps;
  const app = new Hono<AppEnv>();
  const confirm = new ConfirmStore();

  // Bearer auth, no cookies: a wildcard origin is safe.
  app.use(
    '/mcp',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Authorization', 'Content-Type', 'Mcp-Protocol-Version', 'Mcp-Session-Id'],
      exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'],
    }),
  );

  app.all('/mcp', async (c) => {
    if (!config.publicUrl) throw new ApiError(503, 'mcp_unavailable', 'Set PUBLIC_URL to use MCP and OAuth');

    const match = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
    const resolved = match ? await resolveAccessToken(prisma, match[1]) : null;
    if (!resolved) {
      c.header(
        'WWW-Authenticate',
        `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource"`,
      );
      throw unauthorized('A valid access token is required');
    }

    if (c.req.method !== 'POST') {
      c.header('Allow', 'POST');
      return c.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, 405);
    }

    const ctx: ToolContext = { prisma, config, admin: resolved.admin, baseUrl: config.publicUrl, confirm };
    const server = buildMcpServer(ctx);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally {
      await Promise.allSettled([transport.close(), server.close()]);
    }
  });

  return app;
}
