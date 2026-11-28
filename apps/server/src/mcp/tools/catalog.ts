import { CATALOG, CATALOG_GROUPS, findCatalogEntry } from '@easy-cookie/core/catalog';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import { fail, ok, type ToolContext } from '../context.js';

const READ_ONLY = { readOnlyHint: true, idempotentHint: true } as const;

export function registerCatalogTools(server: McpServer, _ctx: ToolContext): void {
  server.registerTool(
    'search_catalog',
    {
      description:
        'Search the catalog of ready-made third-party services (analytics, ads, embeds...) by id, label, provider or keyword. With no filter it returns every entry in summary form.',
      inputSchema: {
        query: z.string().optional().describe('Case-insensitive text matched on id, label, provider and keywords'),
        group: z.enum(CATALOG_GROUPS as [string, ...string[]]).optional().describe('Restrict to one catalog group'),
      },
      annotations: READ_ONLY,
    },
    async ({ query, group }) => {
      try {
        const q = query?.trim().toLowerCase();
        const hits = CATALOG.filter((e) => {
          if (group && e.group !== group) return false;
          if (!q) return true;
          return [e.id, e.label, e.provider, ...(e.keywords ?? [])].some((s) => s.toLowerCase().includes(q));
        });
        return ok(hits.map((e) => ({ id: e.id, label: e.label, provider: e.provider, group: e.group, category: e.category })));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'get_catalog_service',
    {
      description: 'Get the full catalog entry of one service: purpose, cookies, privacy URL and data transfers.',
      inputSchema: { id: z.string().min(1).describe('Catalog id, e.g. ga4') },
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      try {
        const entry = findCatalogEntry(id);
        if (!entry) throw notFound('Catalog service not found');
        return ok(entry);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
