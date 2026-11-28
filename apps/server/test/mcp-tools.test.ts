import { beforeEach, describe, expect, it } from 'vitest';
import { adminClient, consentBody, createPublishedSite, makeApp, mcpClient, oauthToken, postConsent, resetDb } from './helpers.js';

async function setup() {
  const { app } = makeApp();
  const admin = await adminClient(app);
  const site = await createPublishedSite(admin);
  const client = await mcpClient(app, await oauthToken(app));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0].text;
    return { isError: !!r.isError, text, json: JSON.parse(text) };
  };
  return { app, admin, site, client, call };
}

describe('read-only MCP tools', () => {
  beforeEach(resetDb);

  it('marks every read tool read-only', async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const names = ['list_sites', 'get_site', 'get_draft', 'list_revisions', 'get_revision', 'get_site_stats', 'search_catalog', 'get_catalog_service', 'list_legal_documents', 'get_legal_document', 'get_integration'];
    for (const n of names) {
      const t = tools.find((x) => x.name === n);
      expect(t, n).toBeDefined();
      expect(t!.annotations?.readOnlyHint).toBe(true);
    }
    expect(tools.find((x) => x.name === 'get_site_stats')!.description?.toLowerCase()).toContain('use this for numbers');
  });

  it('sites, draft, revisions', async () => {
    const { site, call, admin } = await setup();
    const list = await call('list_sites');
    expect(list.json).toHaveLength(1);
    expect(list.json[0]).toMatchObject({ id: site.id, publicKey: site.publicKey });
    expect(list.json).toEqual(await (await admin.get('/sites')).json());

    const got = await call('get_site', { siteId: site.id });
    expect(got.json.id).toBe(site.id);
    expect(got.text).not.toContain('secretKey');

    const draft = await call('get_draft', { siteId: site.id });
    expect(draft.json).toHaveProperty('config');
    expect(draft.json).toHaveProperty('updatedAt');
    expect(Array.isArray(draft.json.issues)).toBe(true);

    const revs = await call('list_revisions', { siteId: site.id });
    expect(revs.json).toEqual(await (await admin.get(`/sites/${site.id}/revisions`)).json());
    expect(revs.json[0]).toMatchObject({ revision: 'r1', recordCount: 0 });

    const rev = await call('get_revision', { siteId: site.id, revision: 'r1' });
    expect(rev.json).toMatchObject({ revision: 'r1', note: 'first' });
    expect(rev.json.config).toBeDefined();
    expect((await call('get_revision', { siteId: site.id, revision: 'nope' })).json.error.code).toBe('not_found');
  });

  it('unknown site is not_found', async () => {
    const { call } = await setup();
    const r = await call('get_site', { siteId: 'nope' });
    expect(r.isError).toBe(true);
    expect(r.json.error.code).toBe('not_found');
  });

  it('stats', async () => {
    const { site, call, admin } = await setup();
    const r = await call('get_site_stats', { siteId: site.id });
    expect(r.json).toEqual(await (await admin.get(`/sites/${site.id}/stats?days=30`)).json());
    expect((await call('get_site_stats', { siteId: site.id, days: 7 })).isError).toBe(false);
  });

  it('catalog', async () => {
    const { call } = await setup();
    const s = await call('search_catalog', { query: 'analytics' });
    expect(s.json.map((e: { id: string }) => e.id)).toContain('ga4');
    expect(Object.keys(s.json[0]).sort()).toEqual(['category', 'group', 'id', 'label', 'provider']);
    const all = await call('search_catalog');
    expect(all.json.length).toBeGreaterThan(s.json.length);
    const grp = await call('search_catalog', { group: 'analytics' });
    expect(grp.json.length).toBeGreaterThan(0);
    expect(grp.json.every((e: { group: string }) => e.group === 'analytics')).toBe(true);
    const one = await call('get_catalog_service', { id: 'ga4' });
    expect(one.json).toMatchObject({ id: 'ga4' });
    expect(one.json.cookies).toBeDefined();
    expect((await call('get_catalog_service', { id: 'zzz' })).json.error.code).toBe('not_found');
  });

  it('legal documents', async () => {
    const { site, call, admin } = await setup();
    const list = await call('list_legal_documents', { siteId: site.id });
    expect(list.json).toEqual(await (await admin.get(`/sites/${site.id}/legal`)).json());
    const doc = await call('get_legal_document', { siteId: site.id, kind: 'cookie' });
    expect(doc.json).toMatchObject({ kind: 'cookie' });
    expect(typeof doc.json.placeholders).toBe('number');
  });

  it('get_integration', async () => {
    const { site, call, admin } = await setup();
    const r = await call('get_integration', { siteId: site.id });
    const base = `https://consent.test/v1/sites/${site.publicKey}`;
    expect(r.json).toMatchObject({
      publicKey: site.publicKey,
      endpoint: 'https://consent.test',
      urls: { embedJs: `${base}/embed.js`, headJs: `${base}/head.js`, configJson: `${base}/config.json` },
      published: true,
      legalPages: { cookie: null, privacy: null, terms: null },
    });
    expect(r.json.snippets.html).toContain(`${base}/embed.js`);
    expect(r.json.snippets.next).toContain('EasyCookieHeadRemote');
    expect(r.json.snippets.next).toContain('process.env.NEXT_PUBLIC_CONSENT_SITE_KEY');
    expect(r.json.snippets.next).toContain('process.env.NEXT_PUBLIC_CONSENT_ENDPOINT');
    expect(r.json.snippets.next).not.toContain(site.publicKey);
    expect(r.json.snippets.next).toContain('<html lang="it">'); // site default language, not hardcoded
    expect(r.json.snippets.react).toContain('EasyCookieProvider');

    const detail = await (await admin.get(`/sites/${site.id}/legal/cookie`)).json();
    const draft = JSON.stringify(detail.draft).replace(/\[\[[^\]]*\]\]/g, 'x');
    await admin.put(`/sites/${site.id}/legal/cookie/draft`, { draft: JSON.parse(draft) });
    expect((await admin.post(`/sites/${site.id}/legal/cookie/versions`, {})).status).toBe(201);
    const r2 = await call('get_integration', { siteId: site.id });
    expect(r2.json.legalPages.cookie).toBe(`https://consent.test/p/${site.publicKey}/cookie`);
    expect(r2.json.legalPages.privacy).toBeNull();
  });

  it('get_integration on an unpublished site', async () => {
    const { admin, call } = await setup();
    const res = await admin.post('/sites', { name: 'B', domain: 'b.com', origins: ['https://b.com'] });
    const b = (await res.json()) as { id: string };
    const r = await call('get_integration', { siteId: b.id });
    expect(r.json.published).toBe(false);
    expect(r.json.legalPages.cookie).toBeNull();
  });

  it('no read tool output contains secret material', async () => {
    const { site, call } = await setup();
    const outs = [
      await call('list_sites'),
      await call('get_site', { siteId: site.id }),
      await call('get_draft', { siteId: site.id }),
      await call('list_revisions', { siteId: site.id }),
      await call('get_revision', { siteId: site.id, revision: 'r1' }),
      await call('get_site_stats', { siteId: site.id }),
      await call('list_legal_documents', { siteId: site.id }),
      await call('get_legal_document', { siteId: site.id, kind: 'privacy' }),
      await call('get_integration', { siteId: site.id }),
    ];
    const all = outs.map((o) => o.text).join('\n');
    expect(all).not.toContain('sk_');
    expect(all).not.toContain('secretKeyHash');
    expect(all).not.toContain('ipHashSalt');
    expect(all).not.toContain(site.secretKey);
  });
});

describe('write MCP tools', () => {
  beforeEach(resetDb);

  it('create_site strips the secret key and adds the note', async () => {
    const { call, client } = await setup();
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === 'create_site')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    const r = await call('create_site', { name: 'B', domain: 'b.com', origins: ['https://b.com'] });
    expect(r.isError).toBe(false);
    expect(r.json.site.name).toBe('B');
    expect(r.json.note).toContain('rotating it in the console');
    expect(r.text).not.toMatch(/sk_[0-9A-Za-z]{32}/);
    expect(r.text).not.toContain('secretKey');
  });

  it('create_site with an invalid origin fails', async () => {
    const { call } = await setup();
    const r = await call('create_site', { name: 'B', domain: 'b.com', origins: ['nope'] });
    expect(r.isError).toBe(true);
    expect(r.json.error.code).toBe('invalid_site');
  });

  it('update_site', async () => {
    const { call, site } = await setup();
    const r = await call('update_site', { siteId: site.id, name: 'Renamed', consentRetentionMonths: 12 });
    expect(r.json).toMatchObject({ name: 'Renamed', consentRetentionMonths: 12 });
    expect((await call('update_site', { siteId: site.id, consentRetentionMonths: null })).json.consentRetentionMonths).toBeNull();
    expect((await call('update_site', { siteId: site.id, origins: ['x'] })).json.error.code).toBe('invalid_site');
  });

  it('update_draft replaces the draft', async () => {
    const { call, site } = await setup();
    const cur = (await call('get_draft', { siteId: site.id })).json.config;
    const r = await call('update_draft', { siteId: site.id, config: { ...cur, revision: 'zz' } });
    expect(r.json.config.revision).toBe('zz');
    expect(Array.isArray(r.json.issues)).toBe(true);
  });

  it('patch_draft adds then removes a catalog service', async () => {
    const { call, site } = await setup();
    const a = await call('patch_draft', { siteId: site.id, ops: [{ op: 'add_catalog_service', id: 'ga4' }] });
    expect(a.json.config.services.ga4).toBeDefined();
    expect(Array.isArray(a.json.issues)).toBe(true);
    expect((await call('patch_draft', { siteId: site.id, ops: [{ op: 'add_catalog_service', id: 'ga4' }] })).json.error.code).toBe('service_exists');
    const b = await call('patch_draft', { siteId: site.id, ops: [{ op: 'remove_service', key: 'ga4' }] });
    expect(b.json.config.services?.ga4).toBeUndefined();
    expect((await call('patch_draft', { siteId: site.id, ops: [{ op: 'remove_service', key: 'ga4' }] })).json.error.code).toBe('not_found');
    expect((await call('patch_draft', { siteId: site.id, ops: [{ op: 'add_catalog_service', id: 'zzz' }] })).json.error.code).toBe('not_found');
    expect((await call('patch_draft', { siteId: site.id, ops: [{ op: 'add_catalog_service', id: 'ga4', category: 'nope' }] })).json.error.code).toBe('invalid_op');
  });

  it('patch_draft with a failing second op saves nothing', async () => {
    const { call, site } = await setup();
    const before = (await call('get_draft', { siteId: site.id })).json;
    const r = await call('patch_draft', {
      siteId: site.id,
      ops: [{ op: 'add_catalog_service', id: 'ga4' }, { op: 'remove_service', key: 'missing' }],
    });
    expect(r.isError).toBe(true);
    const after = (await call('get_draft', { siteId: site.id })).json;
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.config.services?.ga4).toBeUndefined();
  });

  it('patch_draft set_texts', async () => {
    const { call, site } = await setup();
    const r = await call('patch_draft', { siteId: site.id, ops: [{ op: 'set_texts', lang: 'it', path: 'banner.title', value: 'Ciao' }] });
    expect(r.json.config.texts.it.banner.title).toBe('Ciao');
    for (const path of ['__proto__.x', 'a.constructor', 'a..b']) {
      const bad = await call('patch_draft', { siteId: site.id, ops: [{ op: 'set_texts', lang: 'it', path, value: 'x' }] });
      expect(bad.json.error.code).toBe('invalid_op');
    }
  });

  it('update_legal_draft sets one translation', async () => {
    const { call, site } = await setup();
    const r = await call('update_legal_draft', { siteId: site.id, kind: 'cookie', lang: 'it', title: 'Cookie', body: 'Corpo nuovo' });
    expect(r.isError).toBe(false);
    const doc = await call('get_legal_document', { siteId: site.id, kind: 'cookie' });
    expect(doc.json.draft.translations.it).toEqual({ title: 'Cookie', body: 'Corpo nuovo' });
  });
});

describe('consent MCP tools', () => {
  beforeEach(resetDb);

  async function seed() {
    const ctx = await setup();
    const extra = [
      { method: 'accept_all', categories: { necessary: true, measurement: true, marketing: true } },
      { method: 'reject_all', categories: { necessary: true, measurement: false, marketing: false } },
      { method: 'accept_all', categories: { necessary: true, measurement: true, marketing: false } },
    ];
    for (const e of extra) {
      const res = await postConsent(
        ctx.app,
        ctx.site.publicKey,
        consentBody({ ...e, subjectId: 'user-SECRET-42', pageUrl: 'https://www.example.com/checkout?email=a%40b.c' }),
        { ua: 'UA-DISTINCT-777' },
      );
      expect(res.status).toBeLessThan(300);
    }
    return ctx;
  }

  it('list_consents exposes no personal fields and no q', async () => {
    const { call, site, client } = await seed();
    const r = await call('list_consents', { siteId: site.id });
    expect(r.json.total).toBe(3);
    expect(r.json.byMethod).toEqual({ accept_all: 2, reject_all: 1 });
    expect(r.json.byCategory).toEqual({ necessary: 3, measurement: 2, marketing: 1 });
    expect(r.json.records).toHaveLength(3);
    for (const rec of r.json.records) {
      expect(Object.keys(rec).sort()).toEqual(['categories', 'id', 'method', 'receivedAt', 'revision', 'services']);
    }
    for (const bad of ['consentId', 'subjectId', 'pageUrl', 'userAgent', 'ipHash', 'user-SECRET-42', 'checkout', 'a%40b.c', 'UA-DISTINCT-777']) {
      expect(r.text).not.toContain(bad);
    }
    const { tools } = await client.listTools();
    const props = Object.keys((tools.find((t) => t.name === 'list_consents')!.inputSchema as any).properties);
    expect(props).not.toContain('q');
    expect(props).not.toContain('consentId');
    expect(props).not.toContain('subjectId');
    expect(tools.find((t) => t.name === 'list_consents')!.annotations?.readOnlyHint).toBe(true);
    const g = tools.find((t) => t.name === 'get_consent_record')!;
    expect(g.annotations?.readOnlyHint).toBe(true);
    expect(g.description).toContain('Only when the user explicitly asks to see one proof of consent.');
  });

  it('list_consents counts categories within the filtered set', async () => {
    const { call, site } = await seed();
    const m = await call('list_consents', { siteId: site.id, category: 'measurement' });
    expect(m.json.total).toBe(2);
    expect(m.json.byCategory).toEqual({ necessary: 2, measurement: 2, marketing: 1 });
    const r = await call('list_consents', { siteId: site.id, method: 'reject_all' });
    expect(r.json.byCategory).toEqual({ necessary: 1 });
  });

  it('list_consents filters and limits', async () => {
    const { call, site, client } = await seed();
    const m = await call('list_consents', { siteId: site.id, method: 'reject_all' });
    expect(m.json.total).toBe(1);
    const c = await call('list_consents', { siteId: site.id, category: 'marketing' });
    expect(c.json.total).toBe(1);
    const l = await call('list_consents', { siteId: site.id, limit: 2 });
    expect(l.json.records).toHaveLength(2);
    expect(l.json.total).toBe(3);
    const over = await client.callTool({ name: 'list_consents', arguments: { siteId: site.id, limit: 51 } });
    expect(over.isError).toBe(true);
    expect((await call('list_consents', { siteId: site.id, from: 'garbage' })).isError).toBe(true);
    const future = await call('list_consents', { siteId: site.id, from: '2999-01-01' });
    expect(future.json.total).toBe(0);
    expect((await call('list_consents', { siteId: 'nope' })).json.error.code).toBe('not_found');
  });

  it('get_consent_record returns one record by id, scoped to the site', async () => {
    const { call, site, admin } = await seed();
    const list = await call('list_consents', { siteId: site.id });
    const id = list.json.records[0].id;
    const r = await call('get_consent_record', { siteId: site.id, recordId: id });
    expect(r.json.id).toBe(id);
    expect(r.json.subjectId).toBe('user-SECRET-42');
    const other = (await (await admin.post('/sites', { name: 'Other', domain: 'other.com', origins: ['https://other.com'] })).json()) as { id: string };
    const bad = await call('get_consent_record', { siteId: other.id, recordId: id });
    expect(bad.isError).toBe(true);
    expect(bad.json.error.code).toBe('not_found');
  });
});
