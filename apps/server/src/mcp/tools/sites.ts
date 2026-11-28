import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { validateConfig } from '@easy-cookie/core/shared';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { notFound } from '../../lib/errors.js';
import { createSite, listRevisions, parseSiteInput, serializeRevision, serializeSite, totals30d } from '../../services/sites.js';
import { siteStats } from '../../services/stats.js';
import { applyDraftOps } from '../draft-ops.js';
import { fail, loadSiteOrFail, ok, type ToolContext } from '../context.js';

const READ_ONLY = { readOnlyHint: true, idempotentHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false } as const;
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

  const saveDraft = async (id: string, config: unknown) => {
    const site = await prisma.site.update({
      where: { id },
      data: { draftConfig: config as Prisma.InputJsonValue, draftUpdatedAt: new Date() },
    });
    return { config: site.draftConfig, updatedAt: site.draftUpdatedAt.toISOString(), issues: validateConfig(site.draftConfig) };
  };

  server.registerTool(
    'create_site',
    {
      description: 'Create a site with a starter draft. The secret key is not returned; the user generates one by rotating it in the console.',
      inputSchema: {
        name: z.string().describe('Site name'),
        domain: z.string().describe('Primary domain, e.g. example.com'),
        origins: z.array(z.string()).describe('Allowed origins, e.g. https://example.com'),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    async (args) => {
      try {
        const input = parseSiteInput(args, false) as { name: string; domain: string; origins: string[] };
        const { site } = await createSite(prisma, input);
        return ok({
          site: serializeSite(site),
          note: 'The secret key is not shown here. Generate one by rotating it in the console (Keys).',
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'update_site',
    {
      description: 'Update a site name, domain, allowed origins or consent retention (months, or null for the default). Only the given fields change.',
      inputSchema: {
        siteId,
        name: z.string().optional(),
        domain: z.string().optional(),
        origins: z.array(z.string()).optional(),
        consentRetentionMonths: z.number().nullable().optional(),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ siteId, ...fields }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const data = parseSiteInput(fields, true);
        const updated = await prisma.site.update({ where: { id: site.id }, data });
        const totals = await totals30d(prisma, [site.id]);
        return ok(serializeSite(updated, totals.get(site.id) ?? 0));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'update_draft',
    {
      description: 'Replace the whole draft banner configuration of a site. Not published until you publish. Returns the stored config and validation issues.',
      inputSchema: { siteId, config: z.record(z.string(), z.unknown()).describe('Complete EasyCookieConfig object') },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ siteId, config }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        return ok(await saveDraft(site.id, config));
      } catch (e) {
        return fail(e);
      }
    },
  );

  const opsSchema = z.discriminatedUnion('op', [
    z.object({
      op: z.literal('add_catalog_service'),
      id: z.string().describe('Catalog id, see search_catalog'),
      key: z.string().optional().describe('Service key in the config (default: the catalog id)'),
      category: z.string().optional().describe('Override the catalog category (must exist in the config)'),
    }),
    z.object({ op: z.literal('remove_service'), key: z.string() }),
    z.object({
      op: z.literal('set_texts'),
      lang: z.string(),
      path: z.string().describe('Dotted path under texts[lang], e.g. banner.title'),
      value: z.string(),
    }),
  ]);

  server.registerTool(
    'patch_draft',
    {
      description:
        'Apply small edits to the draft in order: add a catalog service, remove a service, set a banner text. All ops succeed or nothing is saved.',
      inputSchema: { siteId, ops: z.array(opsSchema).min(1).max(50) },
      annotations: { ...WRITE, idempotentHint: false },
    },
    async ({ siteId, ops }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        return ok(await saveDraft(site.id, applyDraftOps(site.draftConfig, ops)));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
