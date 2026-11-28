import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { notFound } from '../../lib/errors.js';
import { publishedConfig } from '../../services/legal.js';
import { buildWhere, parseDateParam, serializeRecord } from '../../services/consents.js';
import { fail, loadSiteOrFail, ok, type ToolContext } from '../context.js';

const READ_ONLY = { readOnlyHint: true, idempotentHint: true } as const;
const siteId = z.string().min(1).describe('Site id (the `id` field from list_sites)');

export function registerConsentTools(server: McpServer, ctx: ToolContext): void {
  const { prisma } = ctx;

  server.registerTool(
    'list_consents',
    {
      description:
        'Aggregate view of recent consent records of a site: total, counts by method and by granted category, and the newest records. ' +
        'Records carry only id, time, revision, method, categories and services; personal fields are never returned. Prefer get_site_stats for numbers.',
      inputSchema: {
        siteId,
        from: z.string().optional().describe('Start date, YYYY-MM-DD'),
        to: z.string().optional().describe('End date (inclusive), YYYY-MM-DD'),
        revision: z.string().optional().describe('Only records collected under this revision'),
        method: z.string().optional().describe('accept_all, reject_all, custom, close or withdraw'),
        category: z.string().optional().describe('Only records where this category was granted'),
        limit: z.number().int().min(1).max(50).default(20).describe('Records to return (1-50)'),
      },
      annotations: READ_ONLY,
    },
    async ({ siteId, from, to, revision, method, category, limit }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const where = buildWhere(site.id, {
          from: parseDateParam(from, 'from'),
          to: parseDateParam(to, 'to', true),
          method,
          revision,
        });
        if (category) {
          where.AND = [
            ...((where.AND as Prisma.ConsentRecordWhereInput[] | undefined) ?? []),
            { categories: { path: [category], equals: true } },
          ];
        }
        // Category keys known to the site (draft and published config); each is counted in SQL with the same filter.
        const published = await publishedConfig(prisma, site);
        const catKeys = [
          ...new Set([
            ...Object.keys(((site.draftConfig ?? {}) as { categories?: Record<string, unknown> }).categories ?? {}),
            ...Object.keys(published?.categories ?? {}),
          ]),
        ];
        const [total, methods, catCounts, rows] = await Promise.all([
          prisma.consentRecord.count({ where }),
          prisma.consentRecord.groupBy({ by: ['method'], where, _count: { _all: true } }),
          Promise.all(
            catKeys.map((k) =>
              prisma.consentRecord.count({ where: { AND: [where, { categories: { path: [k], equals: true } }] } }),
            ),
          ),
          prisma.consentRecord.findMany({
            where,
            orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
            take: limit,
            select: { id: true, receivedAt: true, revision: true, method: true, categories: true, services: true },
          }),
        ]);
        const byMethod: Record<string, number> = {};
        for (const m of methods) byMethod[m.method] = m._count._all;
        const byCategory: Record<string, number> = {};
        catKeys.forEach((k, i) => {
          if (catCounts[i]! > 0) byCategory[k] = catCounts[i]!;
        });
        return ok({
          total,
          byMethod,
          byCategory,
          records: rows.map((r) => ({
            id: r.id,
            receivedAt: r.receivedAt.toISOString(),
            revision: r.revision,
            method: r.method,
            categories: r.categories,
            services: r.services,
          })),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'get_consent_record',
    {
      description: 'Get one full consent record (including personal fields) by its record id. Only when the user explicitly asks to see one proof of consent.',
      inputSchema: { siteId, recordId: z.string().min(1).describe('Record id (the `id` field from list_consents)') },
      annotations: READ_ONLY,
    },
    async ({ siteId, recordId }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const rec = await prisma.consentRecord.findFirst({ where: { id: recordId, siteId: site.id } });
        if (!rec) throw notFound('Consent record not found');
        return ok(serializeRecord(rec));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
