import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmStore, type ConfirmKey } from '../src/mcp/confirm.js';
import { stableStringify } from '../src/lib/util.js';
import { adminClient, createPublishedSite, makeApp, mcpClient, oauthToken, prisma, resetDb } from './helpers.js';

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

const addGa4 = (siteId: string) => ({ siteId, ops: [{ op: 'add_catalog_service', id: 'ga4' }] });

describe('stableStringify', () => {
  it('sorts object keys recursively and keeps array order', () => {
    expect(stableStringify({ b: 1, a: { d: [2, 1], c: 0 } })).toBe(stableStringify({ a: { c: 0, d: [2, 1] }, b: 1 }));
    expect(stableStringify({ a: [2, 1] })).not.toBe(stableStringify({ a: [1, 2] }));
  });
});

describe('ConfirmStore', () => {
  const key: ConfirmKey = { adminId: 'a', siteId: 's', target: 'revision', draftHash: 'h1', baseline: null };
  it('is single-use and detects stale, mismatches and expiry', () => {
    vi.useFakeTimers();
    try {
      const store = new ConfirmStore();
      const t = store.issue(key);
      expect(store.consume(t, key)).toBe('ok');
      expect(store.consume(t, key)).toBe('invalid');
      expect(store.consume(store.issue(key), { ...key, draftHash: 'h2' })).toBe('stale');
      expect(store.consume(store.issue(key), { ...key, baseline: 'r1' })).toBe('stale');
      expect(store.consume(store.issue(key), { ...key, siteId: 'other' })).toBe('invalid');
      expect(store.consume(store.issue(key), { ...key, requested: 'x' })).toBe('invalid');
      const old = store.issue(key);
      vi.setSystemTime(Date.now() + 601_000);
      expect(store.consume(old, key)).toBe('invalid');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('MCP preview and confirmed publishing', () => {
  beforeEach(resetDb);

  it('annotates tools and describes the confirmation rule', async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const by = (n: string) => tools.find((t) => t.name === n)!;
    for (const n of ['preview_publish_revision', 'preview_publish_legal_document']) expect(by(n).annotations?.readOnlyHint).toBe(true);
    for (const n of ['publish_revision', 'publish_legal_document']) {
      expect(by(n).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
      expect(by(n).description).toContain(
        'Call the matching preview tool first, show its summary to the user, and call this only after the user explicitly confirms.',
      );
    }
  });

  it('refuses to publish without a token', async () => {
    const { site, call } = await setup();
    const r = await call('publish_revision', { siteId: site.id, confirmToken: 'nope' });
    expect(r.isError).toBe(true);
    expect(r.json.error.code).toBe('confirmation_required');
    expect(await prisma.policyVersion.count({ where: { siteId: site.id } })).toBe(1);
  });

  it('preview then publish creates a revision by the admin; the token is single-use', async () => {
    const { site, call } = await setup();
    const p = await call('preview_publish_revision', { siteId: site.id, revision: 'r2' });
    expect(p.json).toMatchObject({ revision: 'r2', willReprompt: true, expiresInSeconds: 600, issues: [] });
    const pub = await call('publish_revision', { siteId: site.id, confirmToken: p.json.confirmToken, revision: 'r2', note: 'go' });
    expect(pub.isError).toBe(false);
    expect(pub.json).toMatchObject({ revision: 'r2', note: 'go' });
    const row = await prisma.policyVersion.findFirstOrThrow({ where: { siteId: site.id, revision: 'r2' } });
    expect(row.publishedBy).toBe('admin@example.com');
    const again = await call('publish_revision', { siteId: site.id, confirmToken: p.json.confirmToken, revision: 'r2' });
    expect(again.json.error.code).toBe('confirmation_required');
  });

  it('refuses when the draft changed after the preview', async () => {
    const { site, call } = await setup();
    const p = await call('preview_publish_revision', { siteId: site.id });
    await call('patch_draft', addGa4(site.id));
    const r = await call('publish_revision', { siteId: site.id, confirmToken: p.json.confirmToken });
    expect(r.isError).toBe(true);
    expect(r.json.error.code).toBe('preview_stale');
    expect(await prisma.policyVersion.count({ where: { siteId: site.id } })).toBe(1);
  });

  it('refuses when another publish happened after the preview', async () => {
    const { site, call, admin } = await setup();
    const p = await call('preview_publish_revision', { siteId: site.id });
    const res = await admin.post(`/sites/${site.id}/revisions`, { revision: 'console-1' });
    expect(res.status).toBeLessThan(300);
    const r = await call('publish_revision', { siteId: site.id, confirmToken: p.json.confirmToken });
    expect(r.isError).toBe(true);
    expect(r.json.error.code).toBe('preview_stale');
  });

  it('refuses a different explicit revision than the previewed one', async () => {
    const { site, call } = await setup();
    const p = await call('preview_publish_revision', { siteId: site.id, revision: 'r2' });
    const r = await call('publish_revision', { siteId: site.id, confirmToken: p.json.confirmToken, revision: 'r3' });
    expect(r.json.error.code).toBe('confirmation_required');
    expect(await prisma.policyVersion.count({ where: { siteId: site.id } })).toBe(1);
  });

  it('refuses an expired token', async () => {
    const { site, call } = await setup();
    const p = await call('preview_publish_revision', { siteId: site.id });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 601_000);
      const r = await call('publish_revision', { siteId: site.id, confirmToken: p.json.confirmToken });
      expect(r.json.error.code).toBe('confirmation_required');
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists added services in the preview diff', async () => {
    const { site, call } = await setup();
    await call('patch_draft', addGa4(site.id));
    const p = await call('preview_publish_revision', { siteId: site.id });
    expect(p.json.diff.servicesAdded).toContain('ga4');
    expect(p.json.diff.servicesRemoved).toEqual([]);
  });

  it('a token for site A cannot publish site B', async () => {
    const { site, call, admin } = await setup();
    const res = await admin.post('/sites', { name: 'B', domain: 'b.example.com', origins: ['https://b.example.com'] });
    const b = (await res.json()) as { id: string };
    const p = await call('preview_publish_revision', { siteId: site.id });
    const r = await call('publish_revision', { siteId: b.id, confirmToken: p.json.confirmToken });
    expect(r.json.error.code).toBe('confirmation_required');
    expect(await prisma.policyVersion.count({ where: { siteId: b.id } })).toBe(0);
  });

  it('legal preview on a template draft has placeholders and no token', async () => {
    const { site, call } = await setup();
    const p = await call('preview_publish_legal_document', { siteId: site.id, kind: 'cookie' });
    expect(p.json.placeholders).toBeGreaterThan(0);
    expect(p.json.confirmToken).toBeUndefined();
    expect(p.json.languages.length).toBeGreaterThan(0);
  });

  it('publishes a legal document after preview once placeholders are filled', async () => {
    const { site, call } = await setup();
    const doc = await call('get_legal_document', { siteId: site.id, kind: 'cookie' });
    for (const [lang, t] of Object.entries(doc.json.draft.translations as Record<string, { body: string }>)) {
      await call('update_legal_draft', { siteId: site.id, kind: 'cookie', lang, body: t.body.replace(/\[\[[^\]]*\]\]/g, 'Acme') });
    }
    const p = await call('preview_publish_legal_document', { siteId: site.id, kind: 'cookie', version: 'v1' });
    expect(p.json.placeholders).toBe(0);
    expect((await call('publish_legal_document', { siteId: site.id, kind: 'privacy', confirmToken: p.json.confirmToken, version: 'v1' })).json.error.code).toBe(
      'confirmation_required',
    );
    const p2 = await call('preview_publish_legal_document', { siteId: site.id, kind: 'cookie', version: 'v1' });
    const pub = await call('publish_legal_document', { siteId: site.id, kind: 'cookie', confirmToken: p2.json.confirmToken, version: 'v1' });
    expect(pub.isError).toBe(false);
    expect(pub.json.version).toBe('v1');
    const row = await prisma.legalDocumentVersion.findFirstOrThrow({ where: { version: 'v1' } });
    expect(row.publishedBy).toBe('admin@example.com');
  });
});
