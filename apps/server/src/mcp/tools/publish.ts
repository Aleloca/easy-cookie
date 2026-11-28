import { LEGAL_KINDS, countPlaceholders, type LegalDocContent, type LegalKind } from '@easy-cookie/policy';
import { validateConfig } from '@easy-cookie/core/shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ApiError } from '../../lib/errors.js';
import { stableStringify } from '../../lib/util.js';
import { defaultVersion, ensureDocument, publishDocument, publishedConfig } from '../../services/legal.js';
import { defaultRevision, publishRevision, serializeRevision } from '../../services/sites.js';
import { fail, loadSiteOrFail, ok, type ToolContext } from '../context.js';
import { hashDraft, type ConfirmKey } from '../confirm.js';

const PREVIEW = { readOnlyHint: true } as const;
const PUBLISH = { readOnlyHint: false, destructiveHint: true, idempotentHint: false } as const;
const CONFIRM_NOTE =
  'Call the matching preview tool first, show its summary to the user, and call this only after the user explicitly confirms.';
const siteId = z.string().min(1).describe('Site id (the `id` field from list_sites)');
const kindSchema = z.enum(LEGAL_KINDS as unknown as [string, ...string[]]).describe('cookie, privacy or terms');
const confirmToken = z.string().min(1).describe('The confirmToken returned by the matching preview tool');
const EXPIRES_IN_SECONDS = 600;

type Keyed = Record<string, unknown>;
const keysOf = (v: unknown): string[] => Object.keys((v ?? {}) as Keyed);

function diffConfigs(published: unknown, draft: unknown) {
  const pub = (published ?? {}) as { services?: Keyed; categories?: Keyed };
  const dr = (draft ?? {}) as { services?: Keyed; categories?: Keyed };
  const ps = pub.services ?? {};
  const ds = dr.services ?? {};
  const pc = keysOf(pub.categories);
  const dc = keysOf(dr.categories);
  return {
    servicesAdded: keysOf(ds).filter((k) => !(k in ps)),
    servicesRemoved: keysOf(ps).filter((k) => !(k in ds)),
    servicesChanged: keysOf(ds).filter((k) => k in ps && stableStringify(ps[k]) !== stableStringify(ds[k])),
    categoriesAdded: dc.filter((k) => !pc.includes(k)),
    categoriesRemoved: pc.filter((k) => !dc.includes(k)),
  };
}

export function registerPublishTools(server: McpServer, ctx: ToolContext): void {
  const { prisma, confirm } = ctx;

  /** Throws unless `token` is a fresh preview token for exactly this admin/site/target/requested/draft. */
  const requireConfirmation = (token: string, key: ConfirmKey) => {
    const r = confirm.consume(token, key);
    if (r === 'stale')
      throw new ApiError(409, 'preview_stale', 'The draft changed after the preview; preview again and show the user the new summary');
    if (r === 'invalid')
      throw new ApiError(403, 'confirmation_required', 'Call the preview tool first and publish only after the user confirms');
  };

  server.registerTool(
    'preview_publish_revision',
    {
      description:
        'Preview publishing the draft banner configuration as a new revision. Publishing re-prompts every visitor of the site for consent. Returns what changes versus the published config and a confirmToken. Show this summary to the user and ask for confirmation before calling publish_revision.',
      inputSchema: {
        siteId,
        revision: z.string().optional().describe("Explicit revision id (default: today's date)"),
        note: z.string().max(2000).optional(),
      },
      annotations: PREVIEW,
    },
    async ({ siteId, revision }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const issues = validateConfig(site.draftConfig);
        const diff = diffConfigs(await publishedConfig(prisma, site), site.draftConfig);
        const out = { revision: revision ?? (await defaultRevision(prisma, site.id)), willReprompt: true, issues, diff };
        if (issues.length) return ok(out);
        const token = confirm.issue({
          adminId: ctx.admin.id,
          siteId: site.id,
          target: 'revision',
          draftHash: hashDraft(site.draftConfig),
          baseline: site.publishedRevision,
          requested: revision,
        });
        return ok({ ...out, confirmToken: token, expiresInSeconds: EXPIRES_IN_SECONDS });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'publish_revision',
    {
      description: `Publish the draft banner configuration as a new revision; every visitor is asked for consent again. ${CONFIRM_NOTE}`,
      inputSchema: {
        siteId,
        confirmToken,
        revision: z.string().optional().describe('Must match the revision given to the preview, if any'),
        note: z.string().max(2000).optional(),
      },
      annotations: PUBLISH,
    },
    async ({ siteId, confirmToken, revision, note }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        requireConfirmation(confirmToken, {
          adminId: ctx.admin.id,
          siteId: site.id,
          target: 'revision',
          draftHash: hashDraft(site.draftConfig),
          baseline: site.publishedRevision,
          requested: revision,
        });
        const v = await publishRevision(prisma, site, site.draftConfig, { revision, note: note ?? null, publishedBy: ctx.admin.email });
        return ok(serializeRevision(v));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'preview_publish_legal_document',
    {
      description:
        'Preview publishing a legal document draft as a new version. Returns the languages, the version and the count of [[placeholders]] left; with placeholders left it cannot be published and no confirmToken is returned. Show this summary to the user and ask for confirmation before calling publish_legal_document.',
      inputSchema: {
        siteId,
        kind: kindSchema,
        version: z.string().optional().describe("Explicit version id (default: today's date)"),
        note: z.string().max(2000).optional(),
      },
      annotations: PREVIEW,
    },
    async ({ siteId, kind, version }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const doc = await ensureDocument(prisma, site, kind as LegalKind);
        const content = (doc.draft ?? { translations: {} }) as unknown as LegalDocContent;
        const placeholders = countPlaceholders(content);
        const out = {
          kind,
          languages: Object.keys(content.translations ?? {}),
          version: version ?? (await defaultVersion(prisma, doc.id)),
          placeholders,
        };
        if (placeholders > 0) return ok(out);
        const token = confirm.issue({
          adminId: ctx.admin.id,
          siteId: site.id,
          target: `legal:${kind as LegalKind}`,
          draftHash: hashDraft(doc.draft),
          baseline: doc.publishedVersion,
          requested: version,
        });
        return ok({ ...out, confirmToken: token, expiresInSeconds: EXPIRES_IN_SECONDS });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'publish_legal_document',
    {
      description: `Publish a legal document draft as a new immutable version. ${CONFIRM_NOTE}`,
      inputSchema: {
        siteId,
        kind: kindSchema,
        confirmToken,
        version: z.string().optional().describe('Must match the version given to the preview, if any'),
        note: z.string().max(2000).optional(),
      },
      annotations: PUBLISH,
    },
    async ({ siteId, kind, confirmToken, version, note }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const doc = await ensureDocument(prisma, site, kind as LegalKind);
        requireConfirmation(confirmToken, {
          adminId: ctx.admin.id,
          siteId: site.id,
          target: `legal:${kind as LegalKind}`,
          draftHash: hashDraft(doc.draft),
          baseline: doc.publishedVersion,
          requested: version,
        });
        const v = await publishDocument(prisma, doc, { version, note: note ?? null, publishedBy: ctx.admin.email });
        return ok({ version: v.version, note: v.note, publishedAt: v.publishedAt.toISOString() });
      } catch (e) {
        return fail(e);
      }
    },
  );
}
