import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { validateConfig } from '@easy-cookie/core/shared';
import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import { listRevisions, serializeRevision, serializeSite, totals30d } from '../../services/sites.js';
import { siteStats } from '../../services/stats.js';
import { fail, loadSiteOrFail, ok, type ToolContext } from '../context.js';

const READ_ONLY = { readOnlyHint: true, idempotentHint: true } as const;
const siteId = z.string().min(1).describe('Site id (the `id` field from list_sites)');

export function registerSiteTools(server: McpServer, ctx: ToolContext): void {
  const { prisma } = ctx;

  server.registerTool(
    'list_sites',
    {
      description: 'List all sites with their public key, origins, published revision and consent total for the last 30 days.',
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const sites = await prisma.site.findMany({ orderBy: { createdAt: 'desc' } });
        const totals = await totals30d(prisma, sites.map((s) => s.id));
        return ok(sites.map((s) => serializeSite(s, totals.get(s.id) ?? 0)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'get_site',
    {
      description: 'Get one site: name, domain, allowed origins, public key and published revision. Never includes the secret key.',
      inputSchema: { siteId },
      annotations: READ_ONLY,
    },
    async ({ siteId }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const totals = await totals30d(prisma, [site.id]);
        return ok(serializeSite(site, totals.get(site.id) ?? 0));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'get_draft',
    {
      description: 'Get the unpublished draft banner configuration of a site, with its last update time and any validation issues.',
      inputSchema: { siteId },
      annotations: READ_ONLY,
    },
    async ({ siteId }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        return ok({
          config: site.draftConfig,
          updatedAt: site.draftUpdatedAt.toISOString(),
          issues: validateConfig(site.draftConfig),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'list_revisions',
    {
      description: 'List the published configuration revisions of a site, newest first, with how many consent records each collected.',
      inputSchema: { siteId },
      annotations: READ_ONLY,
    },
    async ({ siteId }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        return ok(await listRevisions(prisma, site.id));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'get_revision',
    {
      description: 'Get one published revision of a site, including the full configuration that was published.',
      inputSchema: { siteId, revision: z.string().min(1).describe('Revision name, e.g. 2026-11-28') },
      annotations: READ_ONLY,
    },
    async ({ siteId, revision }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const v = await prisma.policyVersion.findUnique({ where: { siteId_revision: { siteId: site.id, revision } } });
        if (!v) throw notFound('Revision not found');
        return ok(serializeRevision(v));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'get_site_stats',
    {
      description:
        'Aggregate consent statistics for a site over the last N days: totals, breakdown by method and by day. Use this for numbers instead of reading individual records.',
      inputSchema: { siteId, days: z.number().int().min(1).max(365).default(30).describe('Window in days (1-365)') },
      annotations: READ_ONLY,
    },
    async ({ siteId, days }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        return ok(await siteStats(prisma, site, days));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
