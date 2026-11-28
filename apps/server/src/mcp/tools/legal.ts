import { LEGAL_KINDS, type LegalKind } from '@easy-cookie/policy';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { documentDetail, ensureDocument, legalSummaries, parseContent } from '../../services/legal.js';
import { fail, loadSiteOrFail, ok, type ToolContext } from '../context.js';

const READ_ONLY = { readOnlyHint: true, idempotentHint: true } as const;
const siteId = z.string().min(1).describe('Site id (the `id` field from list_sites)');

export function registerLegalTools(server: McpServer, ctx: ToolContext): void {
  const { prisma } = ctx;

  server.registerTool(
    'list_legal_documents',
    {
      description:
        'List the legal documents of a site (cookie policy, privacy policy, terms) with title, languages, published version and open placeholders.',
      inputSchema: { siteId },
      annotations: READ_ONLY,
    },
    async ({ siteId }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        return ok(await legalSummaries(prisma, site));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'get_legal_document',
    {
      description:
        'Get one legal document of a site: the draft in every language, the published version and the count of [[placeholders]] still to fill.',
      inputSchema: { siteId, kind: z.enum(LEGAL_KINDS as unknown as [string, ...string[]]).describe('cookie, privacy or terms') },
      annotations: READ_ONLY,
    },
    async ({ siteId, kind }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const doc = await ensureDocument(prisma, site, kind as LegalKind);
        return ok(await documentDetail(prisma, doc));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'update_legal_draft',
    {
      description:
        'Set one language of a legal document draft (body in Markdown, optional title); other languages are kept. Not published until you publish.',
      inputSchema: {
        siteId,
        kind: z.enum(LEGAL_KINDS as unknown as [string, ...string[]]).describe('cookie, privacy or terms'),
        lang: z.string().min(1).describe('Language code, e.g. it'),
        title: z.string().optional(),
        body: z.string(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ siteId, kind, lang, title, body }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const doc = await ensureDocument(prisma, site, kind as LegalKind);
        const current = (doc.draft ?? { translations: {} }) as { translations?: Record<string, { title?: string; body?: string }> };
        const translations = { ...(current.translations ?? {}) };
        translations[lang] = { ...translations[lang], ...(title !== undefined ? { title } : {}), body };
        const draft = parseContent({ translations });
        const updated = await prisma.legalDocument.update({
          where: { id: doc.id },
          data: { draft: draft as unknown as Prisma.InputJsonValue, draftUpdatedAt: new Date() },
        });
        return ok(await documentDetail(prisma, updated));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
