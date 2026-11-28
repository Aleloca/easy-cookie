import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAuthCode,
  exchangeCode,
  listActiveTokens,
  refreshTokens,
  registerClient,
  resolveAccessToken,
  revokeToken,
  revokeTokenById,
} from '../src/oauth/store.js';
import { createAdmin } from '../src/services/admins.js';
import { ADMIN, prisma, resetDb } from './helpers.js';

const VERIFIER = 'v'.repeat(50);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

async function setup() {
  const admin = await createAdmin(prisma, ADMIN.email, ADMIN.password);
  const client = await registerClient(prisma, { name: 'Claude', redirectUris: [REDIRECT] });
  const code = await createAuthCode(prisma, {
    clientId: client.clientId,
    userId: admin.id,
    redirectUri: REDIRECT,
    codeChallenge: CHALLENGE,
    scope: 'easy-cookie',
  });
  return { admin, client, code };
}

const exchange = (s: Awaited<ReturnType<typeof setup>>, over: Record<string, string> = {}) =>
  exchangeCode(prisma, {
    code: s.code,
    clientId: s.client.clientId,
    redirectUri: REDIRECT,
    codeVerifier: VERIFIER,
    ...over,
  });

beforeEach(resetDb);
afterEach(() => vi.useRealTimers());

describe('oauth store', () => {
  it('registers a client with an mcp_ id', async () => {
    const c = await registerClient(prisma, { name: 'x', redirectUris: [REDIRECT] });
    expect(c.clientId).toMatch(/^mcp_[0-9A-Za-z]{24}$/);
  });

  it('exchanges a code once with the right PKCE verifier', async () => {
    const s = await setup();
    const pair = await exchange(s);
    expect(pair.scope).toBe('easy-cookie');
    expect(pair.expiresIn).toBe(3600);
    await expect(exchange(s)).rejects.toMatchObject({ status: 400, code: 'invalid_grant' });
  });

  it('rejects a wrong verifier, a different redirectUri, a wrong client and an expired code', async () => {
    // Each failed attempt must not burn a valid code for the next check, so use a fresh code per case.
    const cases: Record<string, string>[] = [
      { codeVerifier: 'w'.repeat(50) },
      { redirectUri: 'https://evil.example/cb' },
      { clientId: 'mcp_other' },
    ];
    for (const over of cases) {
      await resetDb();
      const s = await setup();
      await expect(exchange(s, over)).rejects.toMatchObject({ status: 400, code: 'invalid_grant' });
    }
    await resetDb();
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    await expect(exchange(s)).rejects.toMatchObject({ status: 400, code: 'invalid_grant' });
  });

  it('resolves an access token to its admin and rejects it after 1h', async () => {
    const s = await setup();
    const pair = await exchange(s);
    const r = await resolveAccessToken(prisma, pair.accessToken);
    expect(r?.admin).toEqual({ id: s.admin.id, email: ADMIN.email });
    expect(await resolveAccessToken(prisma, 'nope')).toBeNull();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3600_000 + 1000);
    expect(await resolveAccessToken(prisma, pair.accessToken)).toBeNull();
  });

  it('rotates refresh tokens; reusing an old refresh token revokes the family', async () => {
    const s = await setup();
    const first = await exchange(s);
    const second = await refreshTokens(prisma, { refreshToken: first.refreshToken, clientId: s.client.clientId });
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(await resolveAccessToken(prisma, first.accessToken)).toBeNull();
    expect(await resolveAccessToken(prisma, second.accessToken)).not.toBeNull();
    await expect(
      refreshTokens(prisma, { refreshToken: first.refreshToken, clientId: s.client.clientId }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_grant' });
    expect(await resolveAccessToken(prisma, second.accessToken)).toBeNull();
    await expect(
      refreshTokens(prisma, { refreshToken: second.refreshToken, clientId: s.client.clientId }),
    ).rejects.toMatchObject({ code: 'invalid_grant' });
  });

  it('leaves no live token when two refreshes race on the same refresh token', async () => {
    const s = await setup();
    const first = await exchange(s);
    const args = { refreshToken: first.refreshToken, clientId: s.client.clientId };
    const results = await Promise.allSettled([refreshTokens(prisma, args), refreshTokens(prisma, args)]);
    expect(results.some((r) => r.status === 'rejected')).toBe(true);
    for (const r of results) {
      if (r.status === 'fulfilled') expect(await resolveAccessToken(prisma, r.value.accessToken)).toBeNull();
    }
    expect(await prisma.oAuthToken.count({ where: { revokedAt: null } })).toBe(0);
  });

  it('refuses a refresh for another client or an unknown token', async () => {
    const s = await setup();
    const pair = await exchange(s);
    await expect(
      refreshTokens(prisma, { refreshToken: pair.refreshToken, clientId: 'mcp_other' }),
    ).rejects.toMatchObject({ code: 'invalid_grant' });
    await expect(
      refreshTokens(prisma, { refreshToken: 'unknown', clientId: s.client.clientId }),
    ).rejects.toMatchObject({ code: 'invalid_grant' });
  });

  it('listActiveTokens reports when the connection started, not the last refresh', async () => {
    const s = await setup();
    const first = await exchange(s);
    const [before] = await listActiveTokens(prisma);
    await new Promise((r) => setTimeout(r, 20));
    await refreshTokens(prisma, { refreshToken: first.refreshToken, clientId: s.client.clientId });
    const apps = await listActiveTokens(prisma);
    expect(apps).toHaveLength(1);
    expect(apps[0]!.createdAt).toBe(before!.createdAt);
  });

  it('revokeTokenById makes resolveAccessToken return null', async () => {
    const s = await setup();
    const pair = await exchange(s);
    const [app] = await listActiveTokens(prisma);
    expect(app).toMatchObject({ clientName: 'Claude', adminEmail: ADMIN.email });
    expect(await revokeTokenById(prisma, app.id)).toBe(true);
    expect(await resolveAccessToken(prisma, pair.accessToken)).toBeNull();
    expect(await listActiveTokens(prisma)).toEqual([]);
    expect(await revokeTokenById(prisma, 'missing')).toBe(false);
  });

  it('revokeToken revokes the family from a refresh token', async () => {
    const s = await setup();
    const pair = await exchange(s);
    await revokeToken(prisma, pair.refreshToken);
    expect(await resolveAccessToken(prisma, pair.accessToken)).toBeNull();
    await revokeToken(prisma, 'unknown');
  });

  it('stores only hashes', async () => {
    const s = await setup();
    const pair = await exchange(s);
    const row = await prisma.oAuthToken.findFirst();
    const values = Object.values(row!).map(String);
    expect(values).not.toContain(pair.accessToken);
    expect(values).not.toContain(pair.refreshToken);
    expect(await prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash: s.code } })).toBeNull();
  });
});
