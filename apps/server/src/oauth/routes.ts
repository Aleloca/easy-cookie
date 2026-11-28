import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { ApiError } from '../lib/errors.js';
import { clientIp } from '../lib/http.js';
import { isObject } from '../lib/util.js';
import type { AppDeps, AppEnv } from '../types.js';
import { isAllowedRedirect } from './redirects.js';
import { exchangeCode, refreshTokens, registerClient, revokeToken } from './store.js';

const SCOPE = 'easy-cookie';
const GRANT_TYPES = ['authorization_code', 'refresh_token'];

class OAuthError extends Error {
  constructor(
    public error: string,
    public description: string,
  ) {
    super(description);
  }
}

async function formBody(c: Context): Promise<Record<string, string>> {
  const type = c.req.header('content-type') ?? '';
  if (!type.toLowerCase().startsWith('application/x-www-form-urlencoded'))
    throw new OAuthError('invalid_request', 'Body must be application/x-www-form-urlencoded');
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(await c.req.text())) if (!(k in out)) out[k] = v;
  return out;
}

function required(body: Record<string, string>, ...names: string[]): string[] {
  return names.map((n) => {
    if (!body[n]) throw new OAuthError('invalid_request', `Missing ${n}`);
    return body[n];
  });
}

/** OAuth 2.1 authorization server endpoints (metadata, dynamic registration, token, revoke). */
export function oauthRoutes(deps: AppDeps) {
  const { prisma, config } = deps;
  const app = new Hono<AppEnv>();
  const publicUrl = config.publicUrl;

  // These endpoints use no cookies, so a wildcard origin is safe.
  const corsAll = cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  });
  for (const p of ['/.well-known/oauth-*', '/oauth/register', '/oauth/token', '/oauth/revoke']) app.use(p, corsAll);

  app.use('*', async (c, next) => {
    const path = c.req.path;
    if (c.req.method === 'OPTIONS' || (!path.startsWith('/oauth/') && !path.startsWith('/.well-known/oauth-')))
      return next();
    if (!publicUrl) throw new ApiError(503, 'mcp_unavailable', 'Set PUBLIC_URL to use MCP and OAuth');
    return next();
  });

  const protectedResource = (c: Context) =>
    c.json({
      resource: `${publicUrl}/mcp`,
      authorization_servers: [publicUrl],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
    });
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResource);

  app.get('/.well-known/oauth-authorization-server', (c) =>
    c.json({
      issuer: publicUrl,
      authorization_endpoint: `${publicUrl}/admin/oauth/authorize`,
      token_endpoint: `${publicUrl}/oauth/token`,
      registration_endpoint: `${publicUrl}/oauth/register`,
      revocation_endpoint: `${publicUrl}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: GRANT_TYPES,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE],
    }),
  );

  app.post('/oauth/register', async (c) => {
    const retry = deps.loginLimiter.hit(clientIp(c, config.trustProxy));
    if (retry) {
      c.header('Retry-After', String(retry));
      throw new ApiError(429, 'rate_limited', 'Too many registrations');
    }
    c.header('Cache-Control', 'no-store');
    const fail = (error: string, error_description: string) => c.json({ error, error_description }, 400);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return fail('invalid_client_metadata', 'Body must be JSON');
    }
    if (!isObject(body)) return fail('invalid_client_metadata', 'Body must be a JSON object');
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === 'string'))
      return fail('invalid_redirect_uri', 'redirect_uris must be a non-empty array of at most 10 strings');
    const redirectUris = uris as string[];
    if (!redirectUris.every((u) => isAllowedRedirect(u, config.mcpAllowedRedirects)))
      return fail('invalid_redirect_uri', 'A redirect URI is not allowed');
    let name = 'MCP client';
    if (body.client_name !== undefined) {
      if (typeof body.client_name !== 'string') return fail('invalid_client_metadata', 'client_name must be a string');
      name = body.client_name.trim().slice(0, 100) || name;
    }
    const client = await registerClient(prisma, { name, redirectUris });
    return c.json(
      {
        client_id: client.clientId,
        client_name: client.name,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: GRANT_TYPES,
        response_types: ['code'],
      },
      201,
    );
  });

  app.post('/oauth/token', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    try {
      const body = await formBody(c);
      const grant = body.grant_type;
      let pair;
      if (grant === 'authorization_code') {
        const [code, redirectUri, clientId, codeVerifier] = required(
          body,
          'code',
          'redirect_uri',
          'client_id',
          'code_verifier',
        );
        pair = await exchangeCode(prisma, { code, redirectUri, clientId, codeVerifier });
      } else if (grant === 'refresh_token') {
        const [refreshToken, clientId] = required(body, 'refresh_token', 'client_id');
        pair = await refreshTokens(prisma, { refreshToken, clientId });
      } else if (!grant) {
        throw new OAuthError('invalid_request', 'Missing grant_type');
      } else {
        throw new OAuthError('unsupported_grant_type', 'Unsupported grant_type');
      }
      return c.json({
        access_token: pair.accessToken,
        token_type: 'Bearer',
        expires_in: pair.expiresIn,
        refresh_token: pair.refreshToken,
        scope: pair.scope,
      });
    } catch (err) {
      if (err instanceof OAuthError) return c.json({ error: err.error, error_description: err.description }, 400);
      if (err instanceof ApiError && err.code === 'invalid_grant')
        return c.json({ error: 'invalid_grant', error_description: err.message }, 400);
      throw err;
    }
  });

  app.post('/oauth/revoke', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      const body = await formBody(c);
      if (body.token) await revokeToken(prisma, body.token);
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
    }
    return c.body(null, 200);
  });

  return app;
}
