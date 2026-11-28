import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { PrismaClient, Site } from '@prisma/client';
import type { ServerConfig } from '../env.js';
import { ApiError, notFound } from '../lib/errors.js';
import type { AdminPrincipal } from '../types.js';
import type { ConfirmStore } from './confirm.js';

export interface ToolContext {
  prisma: PrismaClient;
  config: ServerConfig;
  admin: AdminPrincipal;
  /** Public base URL of this server (PUBLIC_URL, never empty here). */
  baseUrl: string;
  /** Preview tokens for publishing; one store per app. */
  confirm: ConfirmStore;
}

export function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

/**
 * Maps ApiError to an MCP tool error carrying the usual error JSON. Anything else is logged and
 * reported as a generic internal error, so internals (e.g. Prisma messages) never reach the client.
 */
export function fail(err: unknown): CallToolResult {
  if (err instanceof ApiError) return { isError: true, content: [{ type: 'text', text: JSON.stringify(err.toJSON()) }] };
  console.error(err);
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: { code: 'internal', message: 'Internal server error' } }) }],
  };
}

export async function loadSiteOrFail(ctx: ToolContext, siteId: string): Promise<Site> {
  const site = await ctx.prisma.site.findUnique({ where: { id: siteId } });
  if (!site) throw notFound('Site not found');
  return site;
}
