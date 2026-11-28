import { createHash, randomUUID } from 'node:crypto';
import type { OAuthClient, Prisma, PrismaClient } from '@prisma/client';
import { randomBase62, randomToken, safeEqual, sha256 } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import type { AdminPrincipal } from '../types.js';

const CODE_TTL_MS = 60_000;
const ACCESS_TTL_MS = 60 * 60_000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
const LAST_USED_THROTTLE_MS = 60_000;
const SCOPE = 'easy-cookie' as const;

export type TokenPair = { accessToken: string; refreshToken: string; expiresIn: number; scope: 'easy-cookie' };

export type ConnectedApp = {
  id: string;
  clientName: string;
  adminEmail: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
};

const invalidGrant = (message = 'Invalid grant') => new ApiError(400, 'invalid_grant', message);

export function registerClient(
  prisma: PrismaClient,
  input: { name: string; redirectUris: string[] },
): Promise<OAuthClient> {
  return prisma.oAuthClient.create({
    data: { clientId: `mcp_${randomBase62(24)}`, name: input.name, redirectUris: input.redirectUris },
  });
}

/** Returns the raw code; only its sha256 is stored. */
export async function createAuthCode(
  prisma: PrismaClient,
  input: { clientId: string; userId: string; redirectUri: string; codeChallenge: string; scope: string },
): Promise<string> {
  const code = randomToken(32);
  await prisma.oAuthAuthorizationCode.create({
    data: { ...input, codeHash: sha256(code), expiresAt: new Date(Date.now() + CODE_TTL_MS) },
  });
  return code;
}

async function issuePair(
  prisma: PrismaClient | Prisma.TransactionClient,
  input: { clientId: string; userId: string; familyId: string },
): Promise<TokenPair> {
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);
  const now = Date.now();
  await prisma.oAuthToken.create({
    data: {
      ...input,
      accessHash: sha256(accessToken),
      refreshHash: sha256(refreshToken),
      accessExpiresAt: new Date(now + ACCESS_TTL_MS),
      refreshExpiresAt: new Date(now + REFRESH_TTL_MS),
    },
  });
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_MS / 1000, scope: SCOPE };
}

export async function exchangeCode(
  prisma: PrismaClient,
  input: { code: string; clientId: string; redirectUri: string; codeVerifier: string },
): Promise<TokenPair> {
  const codeHash = sha256(input.code);
  // Claim the code atomically: it is burned even if the checks below fail.
  const claimed = await prisma.oAuthAuthorizationCode.updateMany({
    where: { codeHash, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  if (claimed.count !== 1) throw invalidGrant();
  const row = await prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash } });
  if (!row || row.clientId !== input.clientId || row.redirectUri !== input.redirectUri) throw invalidGrant();
  const challenge = createHash('sha256').update(input.codeVerifier).digest('base64url');
  if (!safeEqual(challenge, row.codeChallenge)) throw invalidGrant('PKCE verification failed');
  return issuePair(prisma, { clientId: row.clientId, userId: row.userId, familyId: randomUUID() });
}

async function revokeFamily(prisma: PrismaClient, familyId: string): Promise<void> {
  await prisma.oAuthToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function refreshTokens(
  prisma: PrismaClient,
  input: { refreshToken: string; clientId: string },
): Promise<TokenPair> {
  const row = await prisma.oAuthToken.findUnique({ where: { refreshHash: sha256(input.refreshToken) } });
  if (!row || row.clientId !== input.clientId) throw invalidGrant();
  if (row.revokedAt) {
    // A rotated (or revoked) refresh token was presented again: assume it leaked.
    await revokeFamily(prisma, row.familyId);
    throw invalidGrant();
  }
  if (row.refreshExpiresAt <= new Date()) throw invalidGrant();
  // Revoke the old row and insert the new one atomically: a racing replay blocks on the row lock until
  // this commits, then sees count 0 and revokes the whole family, new row included.
  const pair = await prisma.$transaction(async (tx) => {
    const rotated = await tx.oAuthToken.updateMany({
      where: { id: row.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (rotated.count !== 1) return null;
    return issuePair(tx, { clientId: row.clientId, userId: row.userId, familyId: row.familyId });
  });
  if (!pair) {
    await revokeFamily(prisma, row.familyId);
    throw invalidGrant();
  }
  return pair;
}

export async function resolveAccessToken(
  prisma: PrismaClient,
  raw: string,
): Promise<{ tokenId: string; admin: AdminPrincipal } | null> {
  const row = await prisma.oAuthToken.findUnique({
    where: { accessHash: sha256(raw) },
    include: { user: { select: { id: true, email: true } } },
  });
  const now = new Date();
  if (!row || row.revokedAt || row.accessExpiresAt <= now) return null;
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= LAST_USED_THROTTLE_MS) {
    await prisma.oAuthToken.update({ where: { id: row.id }, data: { lastUsedAt: now } });
  }
  return { tokenId: row.id, admin: { id: row.user.id, email: row.user.email } };
}

/** Takes an access or refresh token and revokes its whole family. Unknown tokens are ignored. */
export async function revokeToken(prisma: PrismaClient, raw: string): Promise<void> {
  const hash = sha256(raw);
  const row = await prisma.oAuthToken.findFirst({
    where: { OR: [{ accessHash: hash }, { refreshHash: hash }] },
    select: { familyId: true },
  });
  if (row) await revokeFamily(prisma, row.familyId);
}

export async function listActiveTokens(prisma: PrismaClient): Promise<ConnectedApp[]> {
  const rows = await prisma.oAuthToken.findMany({
    where: { revokedAt: null, refreshExpiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
    include: { client: { select: { name: true } }, user: { select: { email: true } } },
  });
  // The connection date is when the family started, not the last refresh.
  const firsts = await prisma.oAuthToken.groupBy({
    by: ['familyId'],
    where: { familyId: { in: rows.map((r) => r.familyId) } },
    _min: { createdAt: true },
  });
  const first = new Map(firsts.map((f) => [f.familyId, f._min.createdAt]));
  return rows.map((r) => ({
    id: r.id,
    clientName: r.client.name,
    adminEmail: r.user.email,
    createdAt: (first.get(r.familyId) ?? r.createdAt).toISOString(),
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
    expiresAt: r.refreshExpiresAt.toISOString(),
  }));
}

/** Revokes the whole family of the given token row. Returns false when no such token exists. */
export async function revokeTokenById(prisma: PrismaClient, id: string): Promise<boolean> {
  const row = await prisma.oAuthToken.findUnique({ where: { id }, select: { familyId: true } });
  if (!row) return false;
  await revokeFamily(prisma, row.familyId);
  return true;
}
