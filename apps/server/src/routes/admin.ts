import { CATALOG } from '@easy-cookie/core/catalog';
import { validateConfig, type EasyCookieConfig } from '@easy-cookie/core/shared';
import { isLegalKind, legalTemplate, renderLegalDocument, type LegalKind } from '@easy-cookie/policy';
import type { Prisma, Site } from '@prisma/client';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { stream } from 'hono/streaming';
import { randomToken, safeEqual, verifyPassword } from '../lib/crypto.js';
import { ApiError, badRequest, forbidden, notFound, unauthorized } from '../lib/errors.js';
import { clientIp } from '../lib/http.js';
import { isObject, isoDate } from '../lib/util.js';
import { redirectMatches } from '../oauth/redirects.js';
import { createAuthCode, listActiveTokens, revokeTokenById } from '../oauth/store.js';
import {
  csvHeader,
  csvRow,
  filtersFromQuery,
  iterateConsents,
  listConsents,
  parseLimit,
  serializeRecord,
} from '../services/consents.js';
import {
  parseSiteInput,
  publishRevision,
  rotateSecret,
  createSite,
  serializeRevision,
  serializeSite,
  totals30d,
} from '../services/sites.js';
import {
  documentDetail,
  ensureDocument,
  ensureDocuments,
  parseContent,
  publishDocument,
  serializeSummary,
  siteDefaultLanguage,
} from '../services/legal.js';
import { siteStats } from '../services/stats.js';
import type { AppDeps, AppEnv } from '../types.js';

export const SESSION_COOKIE = 'ec_admin';
const SESSION_TTL_MS = 7 * 86_400_000;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw badRequest('Body must be JSON', 'invalid_json');
  }
  if (!isObject(body)) throw badRequest('Body must be a JSON object');
  return body;
}

/** Admin API for the console, mounted at /admin/api. */
export function adminRoutes(deps: AppDeps) {
  const { prisma, config } = deps;
  const app = new Hono<AppEnv>();
  const secureCookie = config.publicUrl.startsWith('https://');

  app.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  // ---- auth -----------------------------------------------------------------

  app.post('/auth/login', async (c) => {
    const retry = deps.loginLimiter.hit(clientIp(c, config.trustProxy));
    if (retry) {
      c.header('Retry-After', String(retry));
      throw new ApiError(429, 'rate_limited', 'Too many login attempts');
    }
    const body = await jsonBody(c);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const user = email ? await prisma.adminUser.findUnique({ where: { email } }) : null;
    if (!user || !(await verifyPassword(password, user.passwordHash)))
      throw new ApiError(401, 'invalid_credentials', 'Wrong email or password');

    await prisma.adminSession.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    const session = await prisma.adminSession.create({
      data: {
        id: randomToken(32),
        userId: user.id,
        csrfToken: randomToken(32),
        expiresAt: new Date(Date.now() + SESSION_TTL_MS),
      },
    });
    setCookie(c, SESSION_COOKIE, session.id, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: secureCookie,
      path: '/admin',
      maxAge: SESSION_TTL_MS / 1000,
    });
    return c.json({ user: { id: user.id, email: user.email }, csrfToken: session.csrfToken });
  });

  // Session + CSRF for everything below.
  app.use(
    '*',
    createMiddleware<AppEnv>(async (c, next) => {
      const sid = getCookie(c, SESSION_COOKIE);
      const session = sid
        ? await prisma.adminSession.findUnique({ where: { id: sid }, include: { user: true } })
        : null;
      if (!session || session.expiresAt < new Date()) {
        if (session) await prisma.adminSession.delete({ where: { id: session.id } }).catch(() => {});
        throw unauthorized('Not signed in');
      }
      if (MUTATING.has(c.req.method)) {
        const token = c.req.header('x-csrf-token') ?? '';
        if (!safeEqual(token, session.csrfToken)) throw forbidden('Missing or invalid CSRF token', 'csrf');
      }
      c.set('session', session);
      c.set('admin', { id: session.user.id, email: session.user.email });
      await next();
    }),
  );

  app.get('/auth/me', (c) => c.json({ user: c.get('admin'), csrfToken: c.get('session').csrfToken }));

  app.post('/auth/logout', async (c) => {
    await prisma.adminSession.delete({ where: { id: c.get('session').id } }).catch(() => {});
    deleteCookie(c, SESSION_COOKIE, { path: '/admin', secure: secureCookie });
    return c.body(null, 204);
  });

  // ---- sites ----------------------------------------------------------------

  const loadSite = async (c: Context<AppEnv>): Promise<Site> => {
    const site = await prisma.site.findUnique({ where: { id: c.req.param('id') } });
    if (!site) throw notFound('Site not found');
    return site;
  };

  app.get('/sites', async (c) => {
    const sites = await prisma.site.findMany({ orderBy: { createdAt: 'desc' } });
    const totals = await totals30d(prisma, sites.map((s) => s.id));
    return c.json(sites.map((s) => serializeSite(s, totals.get(s.id) ?? 0)));
  });

  app.post('/sites', async (c) => {
    const input = parseSiteInput(await jsonBody(c), false) as { name: string; domain: string; origins: string[] };
    const { site, secretKey } = await createSite(prisma, input);
    return c.json({ ...serializeSite(site), secretKey }, 201);
  });

  app.get('/sites/:id', async (c) => {
    const site = await loadSite(c);
    const totals = await totals30d(prisma, [site.id]);
    return c.json(serializeSite(site, totals.get(site.id) ?? 0));
  });

  app.patch('/sites/:id', async (c) => {
    const site = await loadSite(c);
    const data = parseSiteInput(await jsonBody(c), true);
    const updated = await prisma.site.update({ where: { id: site.id }, data });
    const totals = await totals30d(prisma, [site.id]);
    return c.json(serializeSite(updated, totals.get(site.id) ?? 0));
  });

  app.delete('/sites/:id', async (c) => {
    const site = await loadSite(c);
    await prisma.site.delete({ where: { id: site.id } }); // cascades versions + records
    return c.body(null, 204);
  });

  app.post('/sites/:id/rotate-secret', async (c) => {
    const site = await loadSite(c);
    return c.json({ secretKey: await rotateSecret(prisma, site.id) });
  });

  // ---- draft / revisions ----------------------------------------------------

  const draftResponse = (site: Site) => ({
    config: site.draftConfig,
    updatedAt: site.draftUpdatedAt.toISOString(),
    issues: validateConfig(site.draftConfig),
  });

  app.get('/sites/:id/draft', async (c) => c.json(draftResponse(await loadSite(c))));

  app.put('/sites/:id/draft', async (c) => {
    const site = await loadSite(c);
    const body = await jsonBody(c);
    if (body.config === undefined || body.config === null) throw badRequest('Body must be { config }');
    const updated = await prisma.site.update({
      where: { id: site.id },
      data: { draftConfig: body.config as Prisma.InputJsonValue, draftUpdatedAt: new Date() },
    });
    return c.json(draftResponse(updated));
  });

  app.get('/sites/:id/revisions', async (c) => {
    const site = await loadSite(c);
    const [versions, counts] = await Promise.all([
      prisma.policyVersion.findMany({ where: { siteId: site.id }, orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }] }),
      prisma.consentRecord.groupBy({ by: ['revision'], where: { siteId: site.id }, _count: { _all: true } }),
    ]);
    const byRev = new Map(counts.map((r) => [r.revision, r._count._all]));
    return c.json(
      versions.map((v) => ({
        revision: v.revision,
        note: v.note,
        publishedAt: v.publishedAt.toISOString(),
        publishedBy: v.publishedBy,
        recordCount: byRev.get(v.revision) ?? 0,
      })),
    );
  });

  app.post('/sites/:id/revisions', async (c) => {
    const site = await loadSite(c);
    const body = await jsonBody(c).catch(() => ({}) as Record<string, unknown>);
    if (body.revision !== undefined && body.revision !== null && typeof body.revision !== 'string')
      throw badRequest('revision: string');
    const v = await publishRevision(prisma, site, site.draftConfig, {
      revision: (body.revision as string | null | undefined) || undefined,
      note: (body.note as string | undefined) ?? null,
      publishedBy: c.get('admin').email,
    });
    return c.json(serializeRevision(v), 201);
  });

  app.get('/sites/:id/revisions/:revision', async (c) => {
    const site = await loadSite(c);
    const v = await prisma.policyVersion.findUnique({
      where: { siteId_revision: { siteId: site.id, revision: c.req.param('revision') } },
    });
    if (!v) throw notFound('Revision not found');
    return c.json(serializeRevision(v));
  });

  // ---- consents -------------------------------------------------------------

  app.get('/sites/:id/consents', async (c) => {
    const site = await loadSite(c);
    const q = c.req.query();
    const page = await listConsents(prisma, site.id, filtersFromQuery(adminFilters(q)), parseLimit(q.limit), q.cursor);
    return c.json({ items: page.items.map(serializeRecord), nextCursor: page.nextCursor });
  });

  app.get('/sites/:id/consents.csv', async (c) => {
    const site = await loadSite(c);
    const filters = filtersFromQuery(adminFilters(c.req.query()));
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="consents-${site.id}-${isoDate(new Date())}.csv"`);
    return stream(c, async (s) => {
      await s.write('﻿' + csvHeader()); // BOM so Excel reads UTF-8
      for await (const r of iterateConsents(prisma, site.id, filters)) await s.write(csvRow(r));
    });
  });

  app.get('/sites/:id/consents/:recordId', async (c) => {
    const site = await loadSite(c);
    const rec = await prisma.consentRecord.findFirst({ where: { id: c.req.param('recordId'), siteId: site.id } });
    if (!rec) throw notFound('Record not found');
    const history = await prisma.consentRecord.findMany({
      where: { siteId: site.id, consentId: rec.consentId },
      orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
      take: 500,
    });
    return c.json({ ...serializeRecord(rec), history: history.map(serializeRecord) });
  });

  app.get('/sites/:id/stats', async (c) => {
    const site = await loadSite(c);
    const days = c.req.query('days') ? Number(c.req.query('days')) : 30;
    if (!Number.isInteger(days) || days < 1 || days > 366) throw badRequest('days: integer between 1 and 366');
    return c.json(await siteStats(prisma, site, days));
  });

  // ---- service catalog / legal documents -------------------------------------

  app.get('/catalog', (c) => c.json(CATALOG));

  const kindParam = (c: Context): LegalKind => {
    const kind = c.req.param('kind');
    if (!isLegalKind(kind)) throw notFound('Unknown document kind (cookie, privacy, terms)');
    return kind;
  };

  app.get('/legal-templates/:kind', async (c) => {
    const kind = kindParam(c);
    const lang = c.req.query('lang') || 'it';
    const siteId = c.req.query('siteId');
    let site: Site | null = null;
    if (siteId) {
      site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) throw notFound('Site not found');
    }
    return c.json(legalTemplate(kind, lang, site ? { name: site.name, domain: site.domain } : undefined));
  });

  app.get('/sites/:id/legal', async (c) => {
    const site = await loadSite(c);
    const docs = await ensureDocuments(prisma, site);
    const published = await prisma.legalDocumentVersion.findMany({
      where: { OR: docs.filter((d) => d.publishedVersion).map((d) => ({ documentId: d.id, version: d.publishedVersion! })) },
    });
    return c.json(docs.map((d) => serializeSummary(d, site, published.find((v) => v.documentId === d.id) ?? null)));
  });

  app.get('/sites/:id/legal/:kind', async (c) => {
    const site = await loadSite(c);
    const doc = await ensureDocument(prisma, site, kindParam(c));
    return c.json(await documentDetail(prisma, doc));
  });

  app.put('/sites/:id/legal/:kind/draft', async (c) => {
    const site = await loadSite(c);
    const kind = kindParam(c);
    const body = await jsonBody(c);
    const draft = parseContent(body.draft);
    const doc = await ensureDocument(prisma, site, kind);
    const updated = await prisma.legalDocument.update({
      where: { id: doc.id },
      data: { draft: draft as unknown as Prisma.InputJsonValue, draftUpdatedAt: new Date() },
    });
    return c.json(await documentDetail(prisma, updated));
  });

  app.post('/sites/:id/legal/:kind/versions', async (c) => {
    const site = await loadSite(c);
    const kind = kindParam(c);
    const body = await jsonBody(c).catch(() => ({}) as Record<string, unknown>);
    if (body.version !== undefined && body.version !== null && typeof body.version !== 'string')
      throw badRequest('version: string', 'invalid_version');
    const doc = await ensureDocument(prisma, site, kind);
    const v = await publishDocument(prisma, doc, {
      version: (body.version as string | null | undefined) || undefined,
      note: (body.note as string | undefined) ?? null,
      publishedBy: c.get('admin').email,
    });
    return c.json({ version: v.version, note: v.note, publishedAt: v.publishedAt.toISOString() }, 201);
  });

  app.get('/sites/:id/legal/:kind/versions/:version', async (c) => {
    const site = await loadSite(c);
    const doc = await ensureDocument(prisma, site, kindParam(c));
    const v = await prisma.legalDocumentVersion.findUnique({
      where: { documentId_version: { documentId: doc.id, version: c.req.param('version') } },
    });
    if (!v) throw notFound('Version not found');
    return c.json({ version: v.version, note: v.note, publishedAt: v.publishedAt.toISOString(), content: v.content });
  });

  app.post('/sites/:id/legal/:kind/render', async (c) => {
    const site = await loadSite(c);
    kindParam(c);
    const body = await jsonBody(c);
    const content = parseContent(body.content);
    const lang = typeof body.lang === 'string' && body.lang ? body.lang : siteDefaultLanguage(site);
    const issues = validateConfig(site.draftConfig);
    const r = renderLegalDocument(content, lang, {
      // A broken draft config cannot build tables: preview without them.
      config: issues.length ? null : (site.draftConfig as unknown as EasyCookieConfig),
      site: { name: site.name, domain: site.domain },
    });
    return c.json({ title: r.title, html: r.html, lang: r.lang });
  });

  // ---- OAuth consent + connected apps ---------------------------------------

  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const oauthError = (code: string, message: string) => new ApiError(400, code, message);

  /** Validates authorize params. Throws 400 before anything can be redirected. */
  const validateAuthorize = async (p: Record<string, unknown>) => {
    const client = str(p.client_id)
      ? await prisma.oAuthClient.findUnique({ where: { clientId: str(p.client_id) } })
      : null;
    if (!client) throw oauthError('invalid_client', 'Unknown client');
    const redirectUri = str(p.redirect_uri);
    if (!redirectUri || !redirectMatches(client.redirectUris, redirectUri))
      throw oauthError('invalid_redirect_uri', 'redirect_uri is not registered for this client');
    let redirectHost: string;
    try {
      redirectHost = new URL(redirectUri).host;
    } catch {
      throw oauthError('invalid_redirect_uri', 'redirect_uri is not a valid URL');
    }
    if (str(p.response_type) !== 'code') throw oauthError('invalid_request', 'response_type must be code');
    const challenge = str(p.code_challenge);
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge))
      throw oauthError('invalid_request', 'code_challenge must be 43-128 base64url characters');
    if (str(p.code_challenge_method) !== 'S256')
      throw oauthError('invalid_request', 'code_challenge_method must be S256');
    if (p.scope !== undefined && p.scope !== '' && p.scope !== 'easy-cookie')
      throw oauthError('invalid_request', 'Unsupported scope');
    return { client, redirectUri, redirectHost, challenge, state: str(p.state) };
  };

  app.get('/oauth/authorize-info', async (c) => {
    const v = await validateAuthorize(c.req.query());
    return c.json({ clientName: v.client.name, redirectHost: v.redirectHost, adminEmail: c.get('admin').email });
  });

  app.post('/oauth/authorize', async (c) => {
    const body = await jsonBody(c);
    const v = await validateAuthorize(body);
    if (body.decision !== 'allow' && body.decision !== 'deny')
      throw oauthError('invalid_request', "decision must be 'allow' or 'deny'");
    const target = new URL(v.redirectUri);
    if (body.decision === 'allow') {
      target.searchParams.set(
        'code',
        await createAuthCode(prisma, {
          clientId: v.client.clientId,
          userId: c.get('admin').id,
          redirectUri: v.redirectUri,
          codeChallenge: v.challenge,
          scope: 'easy-cookie',
        }),
      );
    } else {
      target.searchParams.set('error', 'access_denied');
    }
    if (v.state) target.searchParams.set('state', v.state);
    return c.json({ redirectTo: target.toString() });
  });

  app.get('/oauth/tokens', async (c) => c.json(await listActiveTokens(prisma)));

  app.delete('/oauth/tokens/:id', async (c) => {
    if (!(await revokeTokenById(prisma, c.req.param('id')))) throw notFound('Token not found');
    return c.body(null, 204);
  });

  app.all('*', () => {
    throw notFound();
  });

  return app;
}

const adminFilters = (q: Record<string, string>) => ({
  from: q.from,
  to: q.to,
  method: q.method,
  revision: q.revision,
  q: q.q,
});
