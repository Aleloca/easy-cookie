import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { isAllowedRedirect, redirectMatches } from '../src/oauth/redirects.js';
import { createAuthCode } from '../src/oauth/store.js';
import { createAdmin } from '../src/services/admins.js';
import { ADMIN, adminClient, freshIp, makeApp, prisma, resetDb } from './helpers.js';

describe('isAllowedRedirect', () => {
  it('accepts Claude callbacks, loopback and extra prefixes', () => {
    for (const u of [
      'https://claude.ai/api/mcp/auth_callback',
      'https://claude.com/api/mcp/auth_callback',
      'http://localhost:53682/callback',
      'http://127.0.0.1/cb',
    ])
      expect(isAllowedRedirect(u, [])).toBe(true);
    expect(isAllowedRedirect('https://app.example.org/cb?x=1', ['https://app.example.org/'])).toBe(true);
  });
  it('matches extra prefixes by origin and path segment', () => {
    const p = ['https://a.com'];
    expect(isAllowedRedirect('https://a.com/cb', p)).toBe(true);
    expect(isAllowedRedirect('https://a.com.evil.net/cb', p)).toBe(false);
    expect(isAllowedRedirect('https://a.com@evil.net/cb', p)).toBe(false);
    expect(isAllowedRedirect('https://a.com:8443@evil.net/', p)).toBe(false);
    expect(isAllowedRedirect('https://user:pw@a.com/cb', p)).toBe(false);
    expect(isAllowedRedirect('https://a.com:8443/cb', p)).toBe(false);
    expect(isAllowedRedirect('http://a.com/cb', p)).toBe(false);
    const q = ['https://a.com/cb'];
    expect(isAllowedRedirect('https://a.com/cb', q)).toBe(true);
    expect(isAllowedRedirect('https://a.com/cb/x', q)).toBe(true);
    expect(isAllowedRedirect('https://a.com/cbevil', q)).toBe(false);
    expect(isAllowedRedirect('https://a.com/cb', ['not a url', ''])).toBe(false);
  });
  it('rejects look-alikes', () => {
    for (const u of [
      'https://evil.example/cb',
      'http://localhost.evil.com/cb',
      'https://claude.ai.evil.com/api/mcp/auth_callback',
      'not a url',
    ])
      expect(isAllowedRedirect(u, [])).toBe(false);
  });
});

describe('redirectMatches', () => {
  it('ignores the port for loopback only', () => {
    expect(redirectMatches(['http://localhost:1234/cb'], 'http://localhost:9999/cb')).toBe(true);
    expect(redirectMatches(['http://localhost:1234/cb'], 'http://localhost:9999/other')).toBe(false);
    expect(
      redirectMatches(['https://claude.ai/api/mcp/auth_callback'], 'https://claude.ai/api/mcp/auth_callback'),
    ).toBe(true);
    expect(redirectMatches(['https://claude.ai/a'], 'https://claude.ai/b')).toBe(false);
  });
});

const form = (o: Record<string, string>) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': freshIp() },
  body: new URLSearchParams(o).toString(),
});

describe('oauth endpoints', () => {
  beforeEach(resetDb);

  it('serves metadata', async () => {
    const { app } = makeApp();
    const pr = await app.request('/.well-known/oauth-protected-resource');
    expect(pr.headers.get('access-control-allow-origin')).toBe('*');
    expect(await pr.json()).toEqual({
      resource: 'https://consent.test/mcp',
      authorization_servers: ['https://consent.test'],
      scopes_supported: ['easy-cookie'],
      bearer_methods_supported: ['header'],
    });
    expect((await app.request('/.well-known/oauth-protected-resource/mcp')).status).toBe(200);
    const meta = (await (await app.request('/.well-known/oauth-authorization-server')).json()) as any;
    expect(meta).toMatchObject({
      issuer: 'https://consent.test',
      authorization_endpoint: 'https://consent.test/admin/oauth/authorize',
      token_endpoint: 'https://consent.test/oauth/token',
      registration_endpoint: 'https://consent.test/oauth/register',
      revocation_endpoint: 'https://consent.test/oauth/revoke',
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
    const pre = await app.request('/oauth/token', { method: 'OPTIONS' });
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('is 503 without PUBLIC_URL', async () => {
    const { app } = makeApp({ publicUrl: '' });
    const res = await app.request('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe('mcp_unavailable');
  });

  it('refuses a non-allowlisted redirect on register', async () => {
    const { app } = makeApp();
    const res = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': freshIp() },
      body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toBe('invalid_redirect_uri');
  });

  it('runs register, token, refresh and revoke', async () => {
    const { app } = makeApp();
    const redirect = 'https://claude.ai/api/mcp/auth_callback';
    const reg = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': freshIp() },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect] }),
    });
    expect(reg.status).toBe(201);
    const client = (await reg.json()) as any;
    expect(client).toMatchObject({
      client_name: 'Claude',
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });

    const user = await createAdmin(prisma, ADMIN.email, ADMIN.password);
    const verifier = 'v'.repeat(50);
    const code = await createAuthCode(prisma, {
      clientId: client.client_id,
      userId: user.id,
      redirectUri: redirect,
      codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      scope: 'easy-cookie',
    });
    const tok = await app.request(
      '/oauth/token',
      form({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirect,
        client_id: client.client_id,
        code_verifier: verifier,
      }),
    );
    expect(tok.status).toBe(200);
    expect(tok.headers.get('cache-control')).toBe('no-store');
    const t = (await tok.json()) as any;
    expect(t).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'easy-cookie' });

    const ref = await app.request(
      '/oauth/token',
      form({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: client.client_id }),
    );
    expect(ref.status).toBe(200);
    const t2 = (await ref.json()) as any;

    const rev = await app.request('/oauth/revoke', form({ token: t2.refresh_token }));
    expect(rev.status).toBe(200);
    const again = await app.request(
      '/oauth/token',
      form({ grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: client.client_id }),
    );
    expect(again.status).toBe(400);
    expect(((await again.json()) as any).error).toBe('invalid_grant');
  });

  it('token errors use the RFC 6749 shape', async () => {
    const { app } = makeApp();
    const bad = await app.request('/oauth/token', form({ grant_type: 'password' }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toBe('unsupported_grant_type');
    const missing = await app.request('/oauth/token', form({ grant_type: 'authorization_code' }));
    expect(((await missing.json()) as any).error).toBe('invalid_request');
    const json = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(((await json.json()) as any).error).toBe('invalid_request');
    const grant = await app.request(
      '/oauth/token',
      form({ grant_type: 'refresh_token', refresh_token: 'nope', client_id: 'x' }),
    );
    expect(((await grant.json()) as any).error).toBe('invalid_grant');
  });
});

describe('admin consent API', () => {
  beforeEach(resetDb);
  const redirect = 'https://claude.ai/api/mcp/auth_callback';
  const verifier = 'v'.repeat(50);
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  async function setup() {
    const { app } = makeApp();
    const admin = await adminClient(app);
    const reg = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': freshIp() },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect] }),
    });
    const client = (await reg.json()) as any;
    const params: Record<string, string> = {
      client_id: client.client_id,
      redirect_uri: redirect,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'st 1&x',
      scope: 'easy-cookie',
    };
    const qs = (o: Record<string, string>) => `/oauth/authorize-info?${new URLSearchParams(o)}`;
    return { app, admin, client, params, qs };
  }

  const exchange = (app: any, code: string, clientId: string) =>
    app.request(
      '/oauth/token',
      form({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirect,
        client_id: clientId,
        code_verifier: verifier,
      }),
    );

  it('authorize-info returns client name and redirect host', async () => {
    const { admin, params, qs } = await setup();
    const res = await admin.get(qs(params));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ clientName: 'Claude', redirectHost: 'claude.ai', adminEmail: ADMIN.email });
  });

  it('refuses bad requests with 400 and never a redirectTo', async () => {
    const { admin, params, qs } = await setup();
    const noMethod = { ...params };
    delete noMethod.code_challenge_method;
    const cases: [Record<string, string>, string][] = [
      [{ ...params, redirect_uri: 'https://evil.example/cb' }, 'invalid_redirect_uri'],
      [{ ...params, redirect_uri: 'https://claude.ai/api/mcp/other' }, 'invalid_redirect_uri'],
      [{ ...params, redirect_uri: 'https://claude.com/api/mcp/auth_callback' }, 'invalid_redirect_uri'],
      [{ ...params, client_id: 'nope' }, 'invalid_client'],
      [{ ...params, code_challenge_method: 'plain' }, 'invalid_request'],
      [noMethod, 'invalid_request'],
      [{ ...params, code_challenge: 'short' }, 'invalid_request'],
      [{ ...params, response_type: 'token' }, 'invalid_request'],
      [{ ...params, scope: 'admin' }, 'invalid_request'],
    ];
    for (const [p, code] of cases) {
      const info = await admin.get(qs(p));
      expect(info.status).toBe(400);
      expect(((await info.json()) as any).error.code).toBe(code);
      const post = await admin.post('/oauth/authorize', { ...p, decision: 'allow' });
      expect(post.status).toBe(400);
      const body = (await post.json()) as any;
      expect(body.error.code).toBe(code);
      expect(body.redirectTo).toBeUndefined();
    }
    expect(await prisma.oAuthAuthorizationCode.count()).toBe(0);
  });

  it('refuses localhost vs 127.0.0.1 host mismatch', async () => {
    const { app, admin, params, qs } = await setup();
    const reg = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': freshIp() },
      body: JSON.stringify({ client_name: 'CLI', redirect_uris: ['http://localhost:1234/cb'] }),
    });
    const c2 = (await reg.json()) as any;
    const res = await admin.get(qs({ ...params, client_id: c2.client_id, redirect_uri: 'http://127.0.0.1:1234/cb' }));
    expect(res.status).toBe(400);
  });

  it('allow returns a code that exchanges, with state echoed', async () => {
    const { app, admin, client, params } = await setup();
    const res = await admin.post('/oauth/authorize', { ...params, decision: 'allow' });
    expect(res.status).toBe(200);
    const url = new URL(((await res.json()) as any).redirectTo);
    expect(url.origin + url.pathname).toBe(redirect);
    expect(url.searchParams.get('state')).toBe('st 1&x');
    const tok = await exchange(app, url.searchParams.get('code')!, client.client_id);
    expect(tok.status).toBe(200);
  });

  it('deny returns access_denied and preserves the redirect query', async () => {
    const { app, admin, params } = await setup();
    const res = await admin.post('/oauth/authorize', { ...params, decision: 'deny' });
    const url = new URL(((await res.json()) as any).redirectTo);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe('st 1&x');
    expect(url.searchParams.get('code')).toBeNull();
    const reg = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': freshIp() },
      body: JSON.stringify({ client_name: 'CLI', redirect_uris: ['http://localhost:1234/cb?a=1'] }),
    });
    const c2 = (await reg.json()) as any;
    const r2 = await admin.post('/oauth/authorize', {
      ...params,
      client_id: c2.client_id,
      redirect_uri: 'http://localhost:9999/cb?a=1',
      decision: 'deny',
    });
    const u2 = new URL(((await r2.json()) as any).redirectTo);
    expect(u2.searchParams.get('a')).toBe('1');
    expect(u2.searchParams.get('error')).toBe('access_denied');
    expect(u2.port).toBe('9999');
  });

  it('authorize needs the CSRF header and a session', async () => {
    const { app, admin, params } = await setup();
    const res = await admin.call('POST', '/oauth/authorize', { ...params, decision: 'allow' }, { 'X-CSRF-Token': 'x' });
    expect(res.status).toBe(403);
    expect((await app.request('/admin/api/oauth/tokens')).status).toBe(401);
  });

  it('serves the console index for the authorize deep link', async () => {
    const { app } = makeApp();
    const res = await app.request('/admin/oauth/authorize?client_id=x');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="root"');
    expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'self'");
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  });

  it('lists tokens and revokes them', async () => {
    const { app, admin, client, params } = await setup();
    const allow = await admin.post('/oauth/authorize', { ...params, decision: 'allow' });
    const code = new URL(((await allow.json()) as any).redirectTo).searchParams.get('code')!;
    const tok = (await (await exchange(app, code, client.client_id)).json()) as any;
    const list = (await (await admin.get('/oauth/tokens')).json()) as any[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ clientName: 'Claude', adminEmail: ADMIN.email });
    expect((await admin.del(`/oauth/tokens/${list[0].id}`)).status).toBe(204);
    const ref = await app.request(
      '/oauth/token',
      form({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: client.client_id }),
    );
    expect(ref.status).toBe(400);
    expect((await admin.del('/oauth/tokens/does-not-exist')).status).toBe(404);
    expect(await (await admin.get('/oauth/tokens')).json()).toEqual([]);
  });
});
