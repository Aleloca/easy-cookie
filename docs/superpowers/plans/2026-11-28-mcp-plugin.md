# easy-cookie MCP server and Claude Code plugin — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let admins of a self-hosted easy-cookie server manage it from claude.ai, Claude Desktop and Claude Code, and onboard a codebase end to end, through:
- a remote MCP endpoint with OAuth, served by `apps/server`;
- a Claude Code plugin that adds a setup skill.

**Architecture:**
- `apps/server` gains:
  - an OAuth 2.1 authorization server (`src/oauth/`): DCR, PKCE, rotating refresh tokens, with tokens stored hashed in Postgres;
  - a stateless Streamable-HTTP MCP endpoint at `/mcp` (`src/mcp/`). Its tools call the existing services directly, as the admin who approved the token.
- The console renders the OAuth consent screen and a "Connected apps" screen.
- The plugin lives in `plugins/easy-cookie/`, with a marketplace entry at the repo root.

**Tech Stack:** Hono 4, Prisma 6 + Postgres, `@modelcontextprotocol/sdk` (latest 1.x) + `zod`, Vitest, React + react-router (console), Astro MDX (site).

**Spec:** `docs/superpowers/specs/2026-11-28-mcp-plugin-design.md`. Read it before any task.

## Global Constraints

- **Secrets never in tool output.** No tool output may contain `secretKey`, `secretKeyHash` or `ipHashSalt`.
- **`list_consents` never returns** `consentId`, `subjectId`, `pageUrl`, `userAgent` or `ipHash`, and has no `q` filter and no lookup by `consentId` or `subjectId`.
- **`get_consent_record`** looks up by record id only.
- **Hashed storage.** Tokens and codes are stored only as `sha256` hex (`lib/crypto.ts` `sha256`). Raw values are generated with `randomToken(32)`.
- **Lifetimes:**
  - authorization code: 60 s, single-use;
  - access token: 1 h;
  - refresh token: 30 days since last use, rotated on every refresh;
  - publish `confirmToken`: 10 min, single-use.
- **Single OAuth scope** `easy-cookie`. PKCE `S256` only; `plain` is refused.
- **Redirect allowlist:**
  - `https://claude.ai/api/mcp/auth_callback`;
  - `https://claude.com/api/mcp/auth_callback` (verify the current values in Anthropic's custom-connector docs);
  - loopback `http://localhost[:port]/…` and `http://127.0.0.1[:port]/…`;
  - plus comma-separated URL prefixes in `MCP_ALLOWED_REDIRECTS`.

  Loopback matching ignores the port (RFC 8252 §7.3). Everything else matches exactly.
- **`PUBLIC_URL` is required** for `/mcp`, `/oauth/*` and `/.well-known/oauth-*`. When it is empty these answer `503 { error: { code: 'mcp_unavailable', message: 'Set PUBLIC_URL to use MCP and OAuth' } }`.
- **Tools never exposed:** delete site, erase subject, rotate secret, import, CSV export.
- **Publishing a legal document** that has any `[[placeholder]]` in any translation is refused with `422 placeholders_left`, in the console API too.
- **Errors** keep the existing shape `{ error: { code, message, issues? } }`. MCP tool errors are `isError: true` with that JSON as text.
- **Language:** repo docs and tool descriptions in English. Console strings in IT and EN (`apps/console/src/i18n/{it,en}.ts`).
- **No changeset:** `@easy-cookie/server` and `@easy-cookie/console` are ignored by changesets.
- **Server tests** run against real Postgres (`TEST_DATABASE_URL`, see `apps/server/README.md` "Tests"). Every new table must be added to the `TRUNCATE` in `test/helpers.ts` `resetDb()`.

## Review Focus

1. **A refresh token used twice** (replay after rotation) must fail, and should revoke the whole token family. A reasonable admin expects a leaked old refresh token to be useless. → test in Task 1.
2. **The draft changes between preview and publish**, in the console or through another tool call. The publish must be refused with `preview_stale`, not publish the new content the user never saw. → test in Task 9.
3. **An admin is deleted, or the token is revoked from the console**, while Claude still holds an access token. The next `/mcp` call must get 401 with `WWW-Authenticate`. → test in Task 4.
4. **`create_site` output**, which comes from `createSite()` and includes `secretKey`. The key must be stripped, and the output must tell the user how to obtain it. → test in Task 6.
5. **Redirect host mismatch on authorize.** A `redirect_uri` that is not registered for the client (or differs in path) must give an error page, not a redirect with an error, so the redirect is never followed to the attacker. → test in Task 2.

---

## File structure

```
apps/server/
  prisma/schema.prisma                     + OAuthClient, OAuthAuthorizationCode, OAuthToken
  prisma/migrations/<ts>_oauth/            generated
  src/env.ts                               + mcpAllowedRedirects: string[]
  src/types.ts                             + AppEnv.Variables.oauthAdmin
  src/oauth/store.ts                       DB ops: clients, codes, tokens (Task 1)
  src/oauth/redirects.ts                   allowlist + matching, pure (Task 2)
  src/oauth/routes.ts                      /.well-known/*, /oauth/register|token|revoke (Task 2)
  src/routes/admin.ts                      + /oauth/authorize-info, /oauth/authorize, /oauth/tokens (Task 3)
  src/mcp/server.ts                        buildMcpServer(ctx) → McpServer with all tools (Task 4+)
  src/mcp/route.ts                         /mcp Hono route, bearer auth, transport (Task 4)
  src/mcp/context.ts                       ToolContext type + helpers (ok(), fail(), loadSite()) (Task 4)
  src/mcp/tools/sites.ts                   read + write site/draft/revision tools (Tasks 5–6)
  src/mcp/tools/catalog.ts                 search_catalog, get_catalog_service (Task 5)
  src/mcp/tools/legal.ts                   legal read/write tools (Tasks 5–6)
  src/mcp/tools/integration.ts             get_integration (Task 5)
  src/mcp/tools/consents.ts                list_consents, get_consent_record (Task 7)
  src/mcp/tools/publish.ts                 preview_* and publish_* (Task 9)
  src/mcp/confirm.ts                       in-memory confirm-token store (Task 9)
  src/mcp/prompts.ts                       setup_project prompt (Task 10)
  src/services/legal.ts                    publishDocument: placeholders_left (Task 8)
  src/app.ts                               mount oauth + mcp routes
  test/oauth.test.ts, test/mcp.test.ts, test/mcp-tools.test.ts, test/mcp-publish.test.ts
  test/helpers.ts                          + resetDb tables, oauthToken(app) helper, mcpClient(app, token)
apps/console/src/
  screens/OAuthAuthorize.tsx               consent screen (Task 3)
  screens/ConnectedApps.tsx                list + revoke (Task 3)
  api/endpoints.ts, api/types.ts           + oauth endpoints
  App.tsx                                  + routes /oauth/authorize, /connected-apps
  components/Shell.tsx                     + nav link to Connected apps
  i18n/it.ts, i18n/en.ts                   + strings
.claude-plugin/marketplace.json            (Task 11)
plugins/easy-cookie/.claude-plugin/plugin.json
plugins/easy-cookie/.mcp.json
plugins/easy-cookie/skills/setup-easy-cookie/SKILL.md
apps/site/src/pages/docs/claude.mdx        (Task 12)
docs/api.md, README.md
```

---

### Task 1: OAuth data model and token store

**Files:**
- Modify: `apps/server/prisma/schema.prisma`, `apps/server/test/helpers.ts` (`resetDb`)
- Create: `apps/server/src/oauth/store.ts`, migration via `pnpm --filter @easy-cookie/server prisma:migrate --name oauth`
- Test: `apps/server/test/oauth-store.test.ts`

**Interfaces:**
- Produces (all take `prisma: PrismaClient` first):
  - `registerClient(prisma, { name: string; redirectUris: string[] }): Promise<OAuthClient>`. The `clientId` is `mcp_` + `randomBase62(24)`.
  - `createAuthCode(prisma, { clientId, userId, redirectUri, codeChallenge, scope }): Promise<string>`. Returns the raw code.
  - `exchangeCode(prisma, { code, clientId, redirectUri, codeVerifier }): Promise<TokenPair>`. Throws `ApiError(400, 'invalid_grant')` on an unknown, expired or used code, a client or redirect mismatch, or a PKCE failure.
  - `refreshTokens(prisma, { refreshToken, clientId }): Promise<TokenPair>`
  - `resolveAccessToken(prisma, raw: string): Promise<{ tokenId: string; admin: AdminPrincipal } | null>`. Updates `lastUsedAt` at most once a minute.
  - `revokeToken(prisma, raw: string): Promise<void>`. Takes an access or refresh token and revokes its family.
  - `listActiveTokens(prisma): Promise<ConnectedApp[]>`
  - `revokeTokenById(prisma, id: string): Promise<boolean>`
  - `type TokenPair = { accessToken: string; refreshToken: string; expiresIn: number; scope: 'easy-cookie' }`
  - `type ConnectedApp = { id; clientName; adminEmail; createdAt; lastUsedAt; expiresAt }` (ISO strings)

**Schema:**
- `OAuthClient`: `id` cuid, `clientId` unique, `name`, `redirectUris String[]`, `createdAt`.
- `OAuthAuthorizationCode`: `codeHash` id, `clientId`, `userId`, `redirectUri`, `codeChallenge`, `scope`, `expiresAt`, `usedAt?`.
- `OAuthToken`: `id` cuid, `familyId`, `clientId`, `userId`, `accessHash` unique, `refreshHash` unique, `accessExpiresAt`, `refreshExpiresAt`, `createdAt`, `lastUsedAt?`, `revokedAt?`.
- Relations to `AdminUser` and `OAuthClient` use `onDelete: Cascade`.
- On refresh, the server inserts a new row in the same family and revokes the old row.

- [ ] **Step 1: Write the failing tests** in `oauth-store.test.ts`:
  - `exchanges a code once with the right PKCE verifier`: the second exchange throws `invalid_grant`.
  - `rejects a wrong verifier, a different redirectUri, and an expired code` (use `vi.setSystemTime(+61s)`).
  - `resolves an access token to its admin and rejects it after 1h`.
  - `rotates refresh tokens; reusing an old refresh token revokes the family`: after the reuse, the new access token also resolves to `null`.
  - `revokeTokenById makes resolveAccessToken return null`.
  - `stores only hashes`: `prisma.oAuthToken.findFirst()` has no field equal to the raw access token.
- [ ] **Step 2: Run** `pnpm --filter @easy-cookie/server test oauth-store`. Expected: FAIL (module not found).
- [ ] **Step 3: Add the schema** and generate the migration. Add the three tables to `resetDb`.
- [ ] **Step 4: Implement `store.ts`.** PKCE check: `base64url(sha256Bytes(verifier)) === codeChallenge`, compared with `safeEqual`.
- [ ] **Step 5: Run the tests.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(server): OAuth client, code and token store`.

### Task 2: OAuth HTTP endpoints and redirect allowlist

**Files:**
- Create: `apps/server/src/oauth/redirects.ts`, `apps/server/src/oauth/routes.ts`
- Modify: `apps/server/src/env.ts` (`mcpAllowedRedirects` parsed from `MCP_ALLOWED_REDIRECTS`), `apps/server/src/app.ts` (mount `oauthRoutes(deps)` at `/`), `apps/server/test/helpers.ts` (`makeApp` default `mcpAllowedRedirects: []`)
- Test: `apps/server/test/oauth.test.ts`

**Interfaces:**
- Consumes: Task 1 store.
- Produces:
  - `isAllowedRedirect(uri: string, extraPrefixes: string[]): boolean`
  - `redirectMatches(registered: string[], requested: string): boolean` (loopback ignores the port)
  - `oauthRoutes(deps: AppDeps): Hono<AppEnv>`

**Routes** (all 503 when `publicUrl` is empty):
- `GET /.well-known/oauth-protected-resource` (and the same path with the `/mcp` suffix) returns `{ resource: `${publicUrl}/mcp`, authorization_servers: [publicUrl], scopes_supported: ['easy-cookie'], bearer_methods_supported: ['header'] }`.
- `GET /.well-known/oauth-authorization-server` returns:
  - `issuer: publicUrl`
  - `authorization_endpoint: ${publicUrl}/admin/oauth/authorize` (a console route)
  - `token_endpoint: ${publicUrl}/oauth/token`
  - `registration_endpoint: ${publicUrl}/oauth/register`
  - `revocation_endpoint: ${publicUrl}/oauth/revoke`
  - `response_types_supported: ['code']`
  - `grant_types_supported: ['authorization_code', 'refresh_token']`
  - `code_challenge_methods_supported: ['S256']`
  - `token_endpoint_auth_methods_supported: ['none']`
  - `scopes_supported: ['easy-cookie']`
- `POST /oauth/register` (RFC 7591 JSON):
  - Uses `loginLimiter` per IP.
  - Every `redirect_uris` entry must pass `isAllowedRedirect`; otherwise `400 { error: 'invalid_redirect_uri' }`.
  - `201` returns `{ client_id, client_name, redirect_uris, token_endpoint_auth_method: 'none', grant_types, response_types }`.
- `POST /oauth/token`:
  - Accepts `application/x-www-form-urlencoded`.
  - `grant_type=authorization_code` (`code`, `redirect_uri`, `client_id`, `code_verifier`) or `refresh_token`.
  - Answers `{ access_token, token_type: 'Bearer', expires_in: 3600, refresh_token, scope }` with `Cache-Control: no-store`.
  - Errors use the RFC 6749 shape: `{ error: 'invalid_grant' | 'invalid_request' | 'unsupported_grant_type' }`, status 400. This is an exception to the global error shape, because OAuth clients parse this one.
- `POST /oauth/revoke` (form `token`): always 200.

**Steps:**
- [ ] **Step 1: Write the failing tests** in `oauth.test.ts`:
  - `isAllowedRedirect`:
    - accepts the two Claude callbacks, `http://localhost:53682/callback` and `http://127.0.0.1/cb`;
    - accepts a URL under an `MCP_ALLOWED_REDIRECTS` prefix;
    - rejects `https://evil.example/cb`, `http://localhost.evil.com/cb` and `https://claude.ai.evil.com/api/mcp/auth_callback`.
  - `redirectMatches`: a registered `http://localhost:1234/cb` matches `http://localhost:9999/cb`, but not `http://localhost:9999/other`.
  - Metadata documents contain the URLs above, built from `https://consent.test`.
  - `register` refuses a non-allowlisted redirect with `invalid_redirect_uri`.
  - Full flow: register; create a code with Task 1 `createAuthCode`; then token, refresh, and revoke, after which refresh gives `invalid_grant`.
  - With `makeApp({ publicUrl: '' })`, `/.well-known/oauth-authorization-server` gives 503 `mcp_unavailable`.
- [ ] **Step 2: Run** `pnpm --filter @easy-cookie/server test oauth.test`. Expected: FAIL.
- [ ] **Step 3: Implement** `redirects.ts` and `routes.ts`, and mount them in `app.ts` before the console catch-all.
- [ ] **Step 4: Run the tests.** Expected: PASS. Run the full server suite too: `pnpm --filter @easy-cookie/server test`.
- [ ] **Step 5: Commit** `feat(server): OAuth metadata, registration, token and revocation endpoints`.

### Task 3: Authorization consent and Connected apps (admin API + console)

**Files:**
- Modify: `apps/server/src/routes/admin.ts`, `apps/console/src/App.tsx`, `apps/console/src/api/endpoints.ts`, `apps/console/src/api/types.ts`, `apps/console/src/components/Shell.tsx`, `apps/console/src/i18n/{it,en}.ts`
- Create: `apps/console/src/screens/OAuthAuthorize.tsx`, `apps/console/src/screens/ConnectedApps.tsx`
- Test: `apps/server/test/oauth.test.ts` (extend), `apps/console/src/App.test.tsx` (extend)

**Interfaces:**
- Consumes: Task 1 (`createAuthCode`, `listActiveTokens`, `revokeTokenById`), Task 2 (`redirectMatches`).
- **Produces admin API endpoints** (behind the session and CSRF, like the rest):
  - `GET /admin/api/oauth/authorize-info?client_id&redirect_uri&response_type&code_challenge&code_challenge_method&state&scope`
    - On success: `{ clientName, redirectHost, adminEmail }`.
    - On an invalid request: `400 { error: { code: 'invalid_client' | 'invalid_redirect_uri' | 'invalid_request' } }`. For these errors the console shows an error and **never redirects**.
  - `POST /admin/api/oauth/authorize` with body `{ ...same params, decision: 'allow' | 'deny' }`. Returns `{ redirectTo }`:
    - Allow: `redirect_uri?code=…&state=…`
    - Deny: `?error=access_denied&state=…`
  - `GET /admin/api/oauth/tokens` → `ConnectedApp[]`
  - `DELETE /admin/api/oauth/tokens/:id` → 204, or 404 if the token doesn't exist.

**Console:**
- `/oauth/authorize` is wrapped in `RequireAuth`, which already sends the user to `/login?next=…` and back.
- The screen calls `authorize-info` and shows: "Allow **{clientName}** (redirects to **{redirectHost}**) to manage easy-cookie as **{adminEmail}**?". It has Allow and Deny buttons. After the POST it sets `window.location.href = redirectTo`.
- `/connected-apps` shows a table (client, admin, created, last used) with a Revoke button per row, and a confirm dialog using the existing `components/Dialog.tsx`.
- Both screens follow the existing console screens' styles (Libretto).

**Steps:**
- [ ] **Step 1: Write the failing server tests:**
  - `authorize-info` returns the client name and redirect host for a valid request.
  - It returns 400 `invalid_redirect_uri` for an unregistered redirect (Review Focus 5).
  - It returns 400 `invalid_request` for `code_challenge_method=plain`.
  - `authorize` allow → `redirectTo` contains `code` and the original `state`. The code exchanges at `/oauth/token`.
  - `authorize` deny → `error=access_denied`.
  - `authorize` without the CSRF header → 403.
  - `GET /oauth/tokens` lists the token. After `DELETE`, a `/oauth/token` refresh with its refresh token fails.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement the admin endpoints.**
- [ ] **Step 4: Write the failing console tests** in `App.test.tsx`, following the style of the existing mocked-API tests:
  - the authorize screen renders the client name and redirect host;
  - clicking Allow calls the POST;
  - an `invalid_redirect_uri` response shows an error and no Allow button;
  - Connected apps lists rows and Revoke calls `DELETE`.
- [ ] **Step 5: Implement the screens,** routes, nav link and IT/EN strings.
- [ ] **Step 6: Run** `pnpm --filter @easy-cookie/server test` and `pnpm --filter @easy-cookie/console test`, and typecheck both. Expected: PASS.
- [ ] **Step 7: Commit** `feat(server,console): OAuth consent screen and connected apps`.

### Task 4: `/mcp` endpoint with bearer auth

**Files:**
- Create: `apps/server/src/mcp/route.ts`, `apps/server/src/mcp/server.ts`, `apps/server/src/mcp/context.ts`
- Modify: `apps/server/package.json` (add `@modelcontextprotocol/sdk` and `zod`), `apps/server/src/app.ts` (mount at `/mcp`), `apps/server/test/helpers.ts`
- Test: `apps/server/test/mcp.test.ts`

**Interfaces:**
- Consumes: Task 1 `resolveAccessToken`.
- **Produces:**
  - `interface ToolContext { prisma: PrismaClient; config: ServerConfig; admin: AdminPrincipal; baseUrl: string }`.
  - `buildMcpServer(ctx: ToolContext): McpServer`, with name `easy-cookie`, version from `package.json`, and an `instructions` string that summarizes the rules:
    - publishing needs preview plus user confirmation;
    - never ask for secret keys;
    - prefer stats over records.

    Later tasks register tools inside it through `registerXxxTools(server, ctx)`.
  - `ok(data: unknown): CallToolResult` returns JSON text content.
  - `fail(err: unknown): CallToolResult` maps `ApiError` to `isError` with the error JSON, and rethrows anything else.
  - `loadSiteOrFail(ctx, siteId: string): Promise<Site>` throws `notFound('Site not found')`.
  - Test helpers in `test/helpers.ts`:
    - `oauthToken(app): Promise<string>`: registers a client, creates the admin, creates a code and exchanges it, then returns the access token;
    - `mcpClient(app, token): Promise<Client>`: an SDK `Client` over `StreamableHTTPClientTransport` whose `fetch` is `(url, init) => app.request(url, init)`.

**Route behaviour:**
- `POST /mcp` (and `GET`/`DELETE`, answering 405 in stateless mode). Behaviour:
  - 503 if `publicUrl` is empty.
  - Without a valid bearer: `401` with `WWW-Authenticate: Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource"`.
  - Otherwise: build a server per request, then call `transport.handleRequest(c.req.raw)`.
- Transport:
  - Prefer the SDK's web-standard Streamable HTTP server transport, with `sessionIdGenerator: undefined` and `enableJsonResponse: true`.
  - If the installed SDK version doesn't export it, use `@hono/mcp`'s `StreamableHTTPTransport` instead.

**Steps:**
- [ ] **Step 1: Write the failing tests:**
  - `POST /mcp` without auth → 401, and the header contains `resource_metadata="https://consent.test/.well-known/oauth-protected-resource"`.
  - With a token, `mcpClient` connects, and `listTools()` resolves (an empty list is fine for now).
  - After `revokeTokenById`, the next request → 401 (Review Focus 3).
  - After `prisma.adminUser.delete`, the next request → 401 (Review Focus 3).
- [ ] **Step 2: Run** `pnpm --filter @easy-cookie/server test mcp.test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Smoke test by hand:**
  - start the server: `pnpm dev:server` with `PUBLIC_URL=http://localhost:8787`;
  - run `claude mcp add --transport http easy-cookie-dev http://localhost:8787/mcp`;
  - in Claude Code, `/mcp` completes the OAuth login in the browser.

  Record the outcome in the commit body.
- [ ] **Step 6: Commit** `feat(server): MCP endpoint at /mcp with OAuth bearer auth`.

### Task 5: Read-only tools

**Files:**
- Create: `apps/server/src/mcp/tools/sites.ts`, `catalog.ts`, `legal.ts`, `integration.ts`
- Modify: `apps/server/src/mcp/server.ts`
- Test: `apps/server/test/mcp-tools.test.ts`

**Interfaces:**
- Consumes: Task 4 `ToolContext`, `ok`, `fail`, `loadSiteOrFail`; existing services: `serializeSite`, `totals30d`, `validateConfig`, `serializeRevision`, `siteStats`, `ensureDocuments`, `documentDetail`, `serializeSummary`, `deliveredConfig`, and `CATALOG`/`findCatalogEntry` from `@easy-cookie/core/catalog`.
- **Produces these tools** (`readOnlyHint: true`; inputs are zod schemas; `siteId` is the site `id`):

| Tool | Input | Output |
|---|---|---|
| `list_sites` | — | same items as `GET /admin/api/sites` |
| `get_site` | `siteId` | `serializeSite`; it already omits the secret, so assert it |
| `get_draft` | `siteId` | `{ config, updatedAt, issues }` |
| `list_revisions` | `siteId` | same as the admin route |
| `get_revision` | `siteId, revision` | `serializeRevision` |
| `get_site_stats` | `siteId, days` (int 1–365, default 30) | `siteStats` |
| `search_catalog` | `query?`, `group?` | `{ id, label, provider, group, category }[]`, matched on id, label, provider and keywords, case-insensitive |
| `get_catalog_service` | `id` | full `CatalogEntry` |
| `list_legal_documents` | `siteId` | same as `GET /sites/:id/legal` |
| `get_legal_document` | `siteId, kind` (`cookie` \| `privacy` \| `terms`) | `documentDetail` (includes the `placeholders` count) |
| `get_integration` | `siteId` | `{ publicKey, endpoint: baseUrl, urls: { embedJs, headJs, configJson }, legalPages: { cookie, privacy, terms } (URLs of /p/:publicKey/:kind, null when that kind has no published version), published: boolean, snippets: { html, next, react } }` |

- `snippets`:
  - `html` is the `<script src=".../embed.js">` tag.
  - `next` is a `layout.tsx` excerpt using `<EasyCookieHeadRemote endpoint siteKey>` from `@easy-cookie/next`, plus the provider setup, copied from the `packages/next` and `packages/react` READMEs.
  - `react` is the `<EasyCookieProvider>` setup.
- Descriptions say what each tool is for. `get_site_stats` says "use this for numbers".

**Steps:**
- [ ] **Step 1: Write the failing tests.**
  - Seed with `adminClient` plus `createPublishedSite` (existing helpers), then use `mcpClient` to call each tool and assert the key fields.
  - `search_catalog({ query: 'analytics' })` includes `ga4`.
  - `get_integration` on an unpublished site has `published: false` and `legalPages.cookie === null`.
  - `get_site` on an unknown id returns `isError` with code `not_found`.
  - A test `no read tool output contains secret material`: concatenate all outputs and assert no `sk_`, `secretKeyHash` or `ipHashSalt`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): read-only MCP tools`.

### Task 6: Draft and site write tools

**Files:**
- Modify: `apps/server/src/mcp/tools/sites.ts`, `apps/server/src/mcp/tools/legal.ts`
- Test: `apps/server/test/mcp-tools.test.ts` (extend)

**Interfaces:**
- Consumes: `parseSiteInput`, `createSite`, `parseContent`, `ensureDocument`, `catalogToService`, `validateConfig`.
- **Produces these tools** (`readOnlyHint: false`, `destructiveHint: false`):

| Tool | Input | Behaviour |
|---|---|---|
| `create_site` | `name, domain, origins[]` | `createSite`. Returns `{ site: serializeSite(site), note: "The secret key is not shown here. Generate one by rotating it in the console (Keys)." }` |
| `update_site` | `siteId`, plus optional `name, domain, origins, consentRetentionMonths` (null allowed) | `parseSiteInput(partial)`, then update |
| `update_draft` | `siteId, config` (object) | replaces the draft and returns `{ config, updatedAt, issues }` |
| `patch_draft` | `siteId, ops[]` | applies ops in order, saves once, and returns the same shape as `update_draft` |
| `update_legal_draft` | `siteId, kind, lang, title?, body` | merges one translation into the draft content via `parseContent`, then returns `documentDetail` |

- `patch_draft` ops (discriminated on `op`):
  - `{ op: 'add_catalog_service', id, key?, category? }`: `catalogToService`, with the key defaulting to the catalog id. Fails `service_exists` if the key is already present.
  - `{ op: 'remove_service', key }`
  - `{ op: 'set_texts', lang, path: string, value: string }`: sets a dotted path under `translations[lang]`.
  - Any failing op → `isError`, and nothing is saved.

**Steps:**
- [ ] **Step 1: Write the failing tests:**
  - `create_site output has no secretKey and includes the note` (Review Focus 4). Assert `JSON.stringify(result)` does not match `/sk_[0-9A-Za-z]{32}/`.
  - `create_site` with an invalid origin → `isError` `invalid_site`.
  - `patch_draft add ga4 then remove it`: the config's `services` has, then lacks, `ga4`, and `issues` is returned.
  - `patch_draft with a failing second op saves nothing`: `updatedAt` is unchanged.
  - `update_legal_draft` sets the `it` body, and `get_legal_document` reflects it.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): MCP tools to create sites and edit drafts`.

### Task 7: Consent tools

**Files:**
- Create: `apps/server/src/mcp/tools/consents.ts`
- Test: `apps/server/test/mcp-tools.test.ts` (extend)

**Interfaces:**
- Consumes: `buildWhere`, `serializeRecord`, `parseDateParam` from `services/consents.ts`.
- **Produces:**
  - `list_consents`:
    - Input: `siteId, from?, to?` (YYYY-MM-DD), `revision?`, `method?`, `category?`, `limit?` (1–50, default 20).
    - Output: `{ total, byMethod: Record<string, number>, byCategory: Record<string, number>, records: { id, receivedAt, revision, method, categories, services }[] }`.
    - Build the filters with `buildWhere(siteId, { from, to, revision, method, category })`, **never** `q`.
  - `get_consent_record`:
    - Input: `siteId, recordId`.
    - Output: `serializeRecord`.
    - Description: "Only when the user explicitly asks to see one proof of consent."

**Steps:**
- [ ] **Step 1: Write the failing tests:**
  - Seed three records with `postConsent` (existing helper), using a `subjectId` and a `pageUrl` with a query string.
  - Assert that the `list_consents` JSON contains none of `consentId`, `subjectId`, `pageUrl`, `userAgent` or `ipHash`, neither as keys nor as the seeded values.
  - Assert `total === 3` and the counts by method.
  - Assert that the `list_consents` input schema has no `q` property (inspect `listTools()`).
  - Assert that `get_consent_record` returns the full record by id, and that an id from another site gives `not_found`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): MCP consent tools without personal fields`.

### Task 8: Placeholders block legal publishing

**Files:**
- Modify: `apps/server/src/services/legal.ts` (`publishDocument`), `apps/console/src/screens/site/legal/LegalEditor.tsx` (show the error), `apps/console/src/i18n/{it,en}.ts`
- Test: `apps/server/test/legal.test.ts` (extend)

**Interfaces:**
- Consumes: `countPlaceholders` from `@easy-cookie/policy`.
- **Produces:** `publishDocument` throws `ApiError(422, 'placeholders_left', 'Fill every [[placeholder]] before publishing (N left)')` when `countPlaceholders(content) > 0`.

**Steps:**
- [ ] **Step 1: Write the failing tests:**
  - `POST /admin/api/sites/:id/legal/cookie/versions` on a fresh template draft → 422 `placeholders_left`.
  - After replacing all placeholders → 201.
- [ ] **Step 2: Run.** Expected: FAIL. Then fix the existing legal tests that published template drafts: give them filled content.
- [ ] **Step 3: Implement.** The console's LegalEditor maps `placeholders_left` to a localized message next to the publish button.
- [ ] **Step 4: Run** the server and console tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server,console): refuse to publish legal documents with placeholders left`.

### Task 9: Preview and confirmed publishing

**Files:**
- Create: `apps/server/src/mcp/confirm.ts`, `apps/server/src/mcp/tools/publish.ts`
- Modify: `apps/server/src/mcp/route.ts` (one `ConfirmStore` instance per app, passed through `ToolContext`), `apps/server/src/mcp/context.ts` (`ToolContext.confirm: ConfirmStore`)
- Test: `apps/server/test/mcp-publish.test.ts`

**Interfaces:**
- Consumes: `publishRevision`, `defaultRevision`, `publishDocument`, `ensureDocument`, `countPlaceholders`, and Task 8's error.
- **Produces:**
  - `class ConfirmStore`:
    - `issue(key: ConfirmKey): string`
    - `consume(token: string, key: ConfirmKey): 'ok' | 'invalid' | 'stale'`
    - `ConfirmKey = { adminId: string; siteId: string; target: 'revision' | `legal:${LegalKind}`; draftHash: string }`
    - `draftHash = sha256(stableStringify(draft))`.
    - Tokens: `randomToken(24)`, 10-minute TTL, single-use, held in a `Map`, with expired entries swept on `issue`.
    - `consume` returns `'stale'` when the token is valid but the `draftHash` differs, and burns the token in that case too.
  - `preview_publish_revision` (`readOnlyHint`):
    - Input: `siteId, revision?, note?`.
    - Output: `{ revision (the explicit one, or defaultRevision), willReprompt: true, issues, diff: { servicesAdded, servicesRemoved, servicesChanged, categoriesAdded, categoriesRemoved }, confirmToken, expiresInSeconds: 600 }`.
    - The diff is computed against the published config (`publishedConfig`), or against empty when nothing is published yet.
    - If `issues` is non-empty, there is no `confirmToken`.
  - `publish_revision` (`destructiveHint: true`):
    - Input: `siteId, confirmToken, revision?, note?`.
    - `invalid` → `isError` code `confirmation_required`; `stale` → `preview_stale`. Otherwise `publishRevision` with `publishedBy: admin.email`.
  - `preview_publish_legal_document`:
    - Input: `siteId, kind, version?, note?`.
    - Output: `{ kind, languages, version, placeholders, confirmToken? }`. There is no token when `placeholders > 0`.
  - `publish_legal_document` (`destructiveHint: true`): same rules as `publish_revision`.
  - The descriptions of the publish tools say: "Call the matching preview tool first, show its summary to the user, and call this only after the user explicitly confirms."

**Steps:**
- [ ] **Step 1: Write the failing tests:**
  - Publish without a token → `confirmation_required`.
  - Preview then publish → a revision is created, and `publishedBy` is the admin's email.
  - The same token a second time → `confirmation_required`.
  - Preview, then `patch_draft`, then publish → `preview_stale`, and no revision is created (Review Focus 2).
  - Preview, then advance the time by 601 s with `vi.setSystemTime`, then publish → `confirmation_required`.
  - The preview diff lists `ga4` in `servicesAdded` after `add_catalog_service` on a site whose published config lacks it.
  - The legal preview on a template draft → `placeholders > 0` and no token.
  - A token issued for site A can't publish site B.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the full server suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): preview and confirmed publishing over MCP`.

### Task 10: `setup_project` prompt

**Files:**
- Create: `apps/server/src/mcp/prompts.ts`
- Modify: `apps/server/src/mcp/server.ts`
- Test: `apps/server/test/mcp.test.ts` (extend)

**Interfaces:**
- **Produces** a prompt `setup_project` with arguments `domain` (required), `framework?` (`next` \| `react` \| `html`) and `existingPolicyUrl?`.
- It returns one user message that guides Claude through the skill's server-side steps in a client without file access:
  - create the site and add services, then preview and confirm;
  - legal documents: copy from `existingPolicyUrl` if one is given, otherwise write them from the template and the configured services, filling every placeholder after asking the user;
  - end by calling `get_integration` and giving the user the snippet for their framework.

  The text is the same as the skill's steps 4–7 (Task 11). Write it once in `prompts.ts` and have the skill refer to the tools by the same names.

**Steps:**
- [ ] **Step 1: Write a failing test:** `listPrompts()` includes `setup_project`, and `getPrompt` with `{ domain: 'example.com' }` returns text that contains `preview_publish_revision` and `get_integration`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): setup_project MCP prompt`.

### Task 11: Claude Code plugin and setup skill

**Files:**
- Create: `.claude-plugin/marketplace.json`, `plugins/easy-cookie/.claude-plugin/plugin.json`, `plugins/easy-cookie/.mcp.json`, `plugins/easy-cookie/skills/setup-easy-cookie/SKILL.md`, `plugins/easy-cookie/README.md`

**Interfaces:**
- Consumes: the tool names of Tasks 5–9, verbatim.

**Steps:**
- [ ] **Step 1: Check the current Claude Code plugin format** against the official docs (plugins, marketplaces, plugin MCP servers, skills). In particular, check whether `plugin.json` supports user-configurable values that can be substituted into `.mcp.json`.
  - **If it does:** declare `serverUrl` and use `"url": "${user_config.serverUrl}/mcp"` with `"type": "http"`. Adapt to the documented syntax.
  - **If it does not:** ship `.mcp.json` without the server, and make the skill's first step run `claude mcp add --transport http easy-cookie <serverUrl>/mcp` after asking the user for the URL.

  Write the outcome in the plugin README.
- [ ] **Step 2: Write `marketplace.json`** (name `easy-cookie`, one plugin, source `./plugins/easy-cookie`) and `plugin.json` (name `easy-cookie`, description, version `0.1.0`, MIT).
- [ ] **Step 3: Write `SKILL.md`.**
  - Frontmatter `name: setup-easy-cookie`. The description triggers on "set up / add cookie consent / easy-cookie / cookie banner / GDPR cookies in this project".
  - The body has the spec's nine steps (spec §4) as a checklist, with exact tool names and these rules:
    - **Step 2, stack detection:** look for `next` in `package.json` plus an `app/` directory → Next; `react` without `next` → React; else → HTML.
    - **Step 3, tracker detection:** grep for `gtag(`, `googletagmanager.com`, `fbq(`, `posthog`, `hotjar`, `youtube.com/embed`, `player.vimeo.com`, `js.stripe.com`, `recaptcha`, `intercom`. Map each hit with `search_catalog`.
    - **Origins:** the production origin plus the dev origin, from the dev script's port (default `http://localhost:3000`).
    - **Never** ask for or write a secret key.
    - **Publish** only through the preview tools plus an explicit user yes.
    - **Legal step:** copy if the pages exist (replace hand-written cookie and service tables with `{{cookie-table}}` / `{{services-list}}` and the preferences link with `{{preferences-link}}`); otherwise write them. Do every banner language, fill every placeholder after asking the user, and add the "not a lawyer" note.
    - **Next.js wiring:** `<EasyCookieHeadRemote>` in `app/layout.tsx` `<head>` before any GTM/gtag. Public key in `NEXT_PUBLIC_EASY_COOKIE_KEY`, endpoint in `NEXT_PUBLIC_EASY_COOKIE_ENDPOINT`.
    - **Blocking:** tracker `<script>` → `type="text/plain" data-category data-service`; `<iframe src>` → `data-src` with `data-category`.
    - **End:** run the project's typecheck/build, and give a browser checklist (banner appears, reject leaves no `_ga` cookie, preferences link reopens it).
  - Link to `https://aleloca.github.io/easy-cookie/docs/claude/` for details.
- [ ] **Step 4: Validate.**
  - Run `claude plugin validate .` (or the documented equivalent) from the repo root. Expected: no errors.
  - Then `/plugin marketplace add ./` in a local Claude Code and install `easy-cookie`. The skill is listed, and the MCP server appears in `/mcp`.
- [ ] **Step 5: Try it end to end.** Against a local server, in a scratch copy of `apps/playground` (or a fresh `create-next-app` in the scratchpad), ask "set up cookie consent with easy-cookie". Check that it:
  - creates the site;
  - asks before each publish;
  - wires `layout.tsx`;
  - the build passes.

  Note the problems and fix the skill text.
- [ ] **Step 6: Commit** `feat(plugin): Claude Code plugin with easy-cookie MCP and setup skill`.

### Task 12: Docs

**Files:**
- Create: `apps/site/src/pages/docs/claude.mdx`
- Modify: the site's docs navigation (wherever `self-hosting.mdx` is listed), `docs/api.md` (new sections "OAuth" and "MCP"), `README.md` (one Features bullet and a Packages-table row for `plugins/easy-cookie`), `apps/server/README.md` (env vars `PUBLIC_URL` required for MCP, `MCP_ALLOWED_REDIRECTS`)

**Steps:**
- [ ] **Step 1: Write `claude.mdx`** with these sections:
  - **Requirements:** public HTTPS and `PUBLIC_URL` for claude.ai/Desktop; localhost works only with Claude Code.
  - **Connect from claude.ai / Desktop:** Settings → Connectors → Add custom connector → `<server>/mcp`.
  - **Connect from Claude Code:** the plugin marketplace commands from Task 11, or `claude mcp add --transport http`.
  - **What Claude can do:** the tool list, grouped.
  - **What it can't:** the console-only list.
  - **Publishing confirmations.**
  - **Privacy of consent records in chat.**
  - **Revoking access:** Connected apps.
  - **Setting up a project with the skill.**
  - Follow the style of the existing docs pages.
- [ ] **Step 2: Update `api.md`** with the endpoint tables for `/.well-known/*`, `/oauth/*`, `/mcp`, and the admin `/oauth/*` endpoints, in the existing table format.
- [ ] **Step 3: Build** with `pnpm --filter @easy-cookie/site build`. Expected: success, and the new page is in the output.
- [ ] **Step 4: Commit** `docs: using easy-cookie from Claude`.

### Task 13: claude.ai connector check (manual)

- [ ] **Step 1:** Deploy the branch to a public HTTPS instance (the maintainer's staging server).
- [ ] **Step 2:** In claude.ai, add a custom connector with `<server>/mcp`. Check that:
  - the login and consent screens work;
  - the tools list appears;
  - "list my sites" works;
  - a publish asks for confirmation;
  - revoking from Connected apps disconnects it.
- [ ] **Step 3:** If claude.ai's callback URL differs from the allowlist, fix the constant in `redirects.ts`, add a test, and commit `fix(server): allow Claude's current OAuth callback`.
