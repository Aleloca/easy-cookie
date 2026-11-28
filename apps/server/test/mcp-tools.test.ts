import { beforeEach, describe, expect, it } from 'vitest';
import { adminClient, createPublishedSite, makeApp, mcpClient, oauthToken, resetDb } from './helpers.js';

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
    expect(r.json.snippets.next).toContain(site.publicKey);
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
