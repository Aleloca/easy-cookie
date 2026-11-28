import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { isAllowedRedirect, redirectMatches } from '../src/oauth/redirects.js';
import { createAuthCode } from '../src/oauth/store.js';
import { createAdmin } from '../src/services/admins.js';
import { ADMIN, freshIp, makeApp, prisma, resetDb } from './helpers.js';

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
