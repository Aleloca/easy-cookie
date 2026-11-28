# easy-cookie for Claude: MCP server and Claude Code plugin

Status: design, 2026-11-28.

## Intent

Anyone running an easy-cookie server should be able to use the whole product from Claude, without opening the console. There are two use cases:

1. **Manage what exists.** Ask Claude about sites, banner config, services, revisions, legal documents and consent statistics, and change them ("add Hotjar to fermounattimo", "why is the marketing category not showing?", "how many people rejected last month?").
2. **Onboard a project.** Inside a codebase, the developer says "I want cookie consent handled by easy-cookie here". Claude then:
   - creates the site on the server;
   - configures the right services from the catalog, based on what the project actually loads;
   - publishes, after confirmation;
   - wires the integration into the project (package, `<head>`, blocked scripts, policy pages).

It has to work in **claude.ai, Claude Desktop and Claude Code**.

## Goals

- One remote MCP endpoint, hosted by the easy-cookie server itself at `/mcp`. It serves all three clients.
- OAuth login with the existing console admin credentials, so it can be added as a custom connector in claude.ai and Claude Desktop.
- Tools that cover the console's day-to-day work (see "Tools").
- A Claude Code plugin, shipped from this repo, that bundles:
  - the MCP connection;
  - a setup skill for use case 2.
- Admins can see and revoke connected Claude sessions in the console.

## Non-goals

- A separate local (stdio) MCP package. Claude Code uses the same remote endpoint.
- A hosted, multi-tenant easy-cookie service. Each self-hoster connects Claude to their own server.
- Roles or per-site permissions for admins. Today every admin can do everything, and an OAuth token grants the same rights as the admin who approved it.
- Cookie scanning or crawling a live site. Service detection in use case 2 reads the project's source code.
- Plugins for clients other than Claude.

## Anti-goals (failure even if it works)

- **A secret key (`sk_…`) appears in a chat transcript.** Transcripts are stored by the client and may be shared.
- **Claude publishes a revision or a legal document without the user confirming.** Publishing a revision re-prompts every visitor.
- **Consent records (subject ids, user agents, IP hashes) end up in chat** when the user only asked for numbers.
- **The MCP or OAuth layer weakens the console's security**, for example through open redirects, tokens stored in clear text, or skipped CSRF and session checks.
- **Use case 2 produces a non-compliant integration**, for example trackers left outside prior blocking, or no policy link.

## Constraints

- **Server stack:**
  - Hono on Node, Prisma and Postgres.
  - Services in `apps/server/src/services/*` already hold the logic: `createSite`, `publishRevision`, `publishDocument`, `siteStats`, `listConsents` and so on.
  - The admin API (`/admin/api`) uses a session cookie (`path=/admin`, `SameSite=Strict`) plus an `x-csrf-token` header.
- **Public reachability.** claude.ai and Claude Desktop reach custom connectors from Anthropic's cloud. The server must be on the public internet over HTTPS. A server on localhost only works with Claude Code. The docs must say so.
- **MCP auth.** It must follow the MCP authorization spec (version 2025-06-18 or later), which builds on these standards:
  - OAuth 2.1 with PKCE (S256);
  - Protected Resource Metadata (RFC 9728) at `/.well-known/oauth-protected-resource`;
  - Authorization Server Metadata (RFC 8414) at `/.well-known/oauth-authorization-server`;
  - Dynamic Client Registration (RFC 7591), because claude.ai registers itself;
  - a `WWW-Authenticate` header on 401 that points to the resource metadata.
- **Redirect URIs.** The server must accept these:
  - claude.ai's callback (`https://claude.ai/api/mcp/auth_callback`; check the current value in Anthropic's connector docs);
  - Claude Code's loopback redirects (`http://localhost:<port>/…`).
- **Secret key handling.** `createSite` returns the secret key once. The MCP layer must drop it.
- **Docs language.** Repo docs are in English (ARCHITECTURE D5). Tool descriptions are in English too. Claude answers in the user's language anyway.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | A single remote MCP endpoint inside `apps/server`, with OAuth. The Claude Code plugin points at it and adds the setup skill. | <ul><li>Tools are written once and call the services directly, with no HTTP hop.</li><li>Works in all three clients.</li><li>Cost: OAuth is the largest part of the work.</li><li>Cost: claude.ai needs a public server.</li></ul> |
| B | A local stdio npm package with a personal token for Claude Code, plus a remote MCP for claude.ai. | <ul><li>Faster to get Claude Code working.</li><li>Tools are duplicated.</li><li>OAuth is still needed for claude.ai.</li></ul> |
| C | A remote MCP authenticated with a personal token in a header. | <ul><li>Simpler.</li><li>claude.ai and Desktop custom connectors only support OAuth (or no auth), so it fails the main requirement.</li></ul> |

The user picked **A**.

## Design

### 1. MCP endpoint

- **Location.** `apps/server/src/mcp/`, mounted at `/mcp` in `app.ts`.
- **Implementation.** Use the official TypeScript SDK (`@modelcontextprotocol/sdk`) with the Streamable HTTP transport.
  - Run it **stateless**: one server instance per request, no SSE session affinity, so it works behind any proxy.
  - The web-standard `Request`/`Response` variant of the transport fits Hono. Builder's call.
- **Authentication.** Every request needs `Authorization: Bearer <access token>`.
  - Without a valid token, the server answers 401 with `WWW-Authenticate: Bearer resource_metadata="<publicUrl>/.well-known/oauth-protected-resource"`.
  - The token resolves to an `AdminUser`. Tool calls run as that admin, and `publishedBy` gets the admin's email.
- **Tool errors.** Errors become MCP tool errors (`isError: true`) carrying the existing `ApiError` code and message. When a config is invalid, the `issues` list goes into the error so Claude can fix it.

### 2. OAuth authorization server (in `apps/server`)

**New Prisma models:**
- `OAuthClient`: the dynamically registered client. It stores `client_id`, name, redirect URIs and created-at. It is a public client: no secret, PKCE required.
- `OAuthAuthorizationCode`: stores a hash of the code, client, user, redirect URI, PKCE challenge, expiry (about 60 s) and a used flag.
- `OAuthToken`: stores hashes of the access token and refresh token, client, user, both expiries, last-used-at and revoked-at.

  Store only sha256 hashes, as with `sk_` keys.

**Endpoints:**
- `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-authorization-server`.
- `POST /oauth/register`: dynamic client registration.
  - Rate-limited, like login.
  - **Redirect URIs are allowlisted** (designer's call). This prevents phishing on a public server: anyone could otherwise register a client called "Claude" with their own redirect. Accepted:
    - Claude's callbacks on `claude.ai` and `claude.com`; check the current values in Anthropic's docs;
    - loopback `http://localhost` and `http://127.0.0.1`, for Claude Code;
    - any extra prefixes the self-hoster adds in an env var, `MCP_ALLOWED_REDIRECTS`, for example to use other MCP clients.
- `GET /admin/oauth/authorize`: lives under `/admin`, and **the console app renders it**.
  - The session cookie is `SameSite=Strict`, so it is not sent on the top-level navigation that comes from claude.ai. A console screen loads first and then calls the API same-site, which avoids the problem.
  - If the admin is not signed in, show the console login, then come back.
  - Then show a consent screen: "Allow **<client name>** (redirects to **<redirect host>**) to manage easy-cookie as **<email>**?", with Allow and Deny.
  - Allow redirects with a code. The approval POST is CSRF-protected with the session's token.
  - **Redirect URI matching:** the URI must exactly match a registered one, except that for loopback URIs the port is ignored (RFC 8252 §7.3).
- **`PUBLIC_URL` is required for MCP and OAuth**, so the issuer URL and resource URL stay stable. If it is not set, `/mcp` and the `/.well-known` endpoints answer 503 with a clear message.
- `POST /oauth/token`:
  - `authorization_code` with PKCE verification;
  - `refresh_token`, which rotates the refresh token on every use.
- `POST /oauth/revoke`.
- **Lifetimes (my call; the builder may adjust):** access tokens 1 hour, refresh tokens 30 days of inactivity.
- **Scope.** A single scope, `easy-cookie`. Fine-grained scopes are out of scope.

**Console:**
- A "Connected apps" screen (or a section of an existing settings screen) lists active tokens: client name, admin, created, last used. Each has a "Revoke" button.
- The consent screen and this screen follow the console's visual identity ("Libretto", `apps/console/.impeccable/surfaces/`).
- Strings go in both IT and EN (`apps/console/src/i18n`).

### 3. Tools

The tools reuse the existing services and validation, and return JSON. Each tool sets MCP annotations: `readOnlyHint`, `destructiveHint`, `idempotentHint`.

**Read-only:**
- `list_sites`: id, name, domain, published revision, consents in the last 30 days.
- `get_site`: site fields and the public key. **Never the secret key.**
- `get_draft`: the draft config plus validation `issues`.
- `list_revisions` and `get_revision`.
- `get_site_stats`: what the console shows (`siteStats`), with a `days` parameter.
- `search_catalog` and `get_catalog_service`: the service library from `@easy-cookie/core/catalog`, so Claude picks real entries instead of inventing cookies.
- `list_legal_documents` and `get_legal_document`: draft and published versions per kind (cookie, privacy, terms).
- `get_integration`: everything a project needs to wire a site:
  - the public key;
  - the `embed.js`, `head.js` and `config.json` URLs;
  - the package snippets for Next.js, React and plain HTML;
  - the hosted policy page URLs.

  The setup skill relies on this tool, and it also works in claude.ai.
- `list_consents`: a filtered summary.
  - **Filters:** date range, revision, method, category only. **No** free-text `q` filter and no lookup by `consentId` or `subjectId`, so Claude cannot look a person up.
  - **Returns:**
    - counts by method and by category;
    - at most 50 records, each with these fields only: record `id`, `receivedAt`, `revision`, `method`, accepted categories and services.
  - **Never returned:** `consentId`, `subjectId`, `pageUrl`, `userAgent`, `ipHash`.
  - Its description tells Claude to prefer `get_site_stats` for numbers.
- `get_consent_record`: one full record (the serialized record as the console shows it), looked up **by record id only**, for when the user explicitly asks to see a proof. Its description says so.

**Write (reversible: they change drafts or site fields, and nothing reaches visitors):**
- `create_site`: name, domain, origins.
  - It returns the site and the public key.
  - It drops the secret key and says "the secret key can be generated by rotating it in the console".
- `update_site`: name, domain, origins, `consentRetentionMonths`.
- `update_draft`: replace the whole draft config. It returns the new `issues`.
- Convenience edits on the draft, so Claude does not have to round-trip the whole config for common changes:
  - `add_catalog_service` (catalog id, optional category override);
  - `remove_service`;
  - `set_draft_texts` (banner and preferences texts per language).

  Builder's call: whether these are separate tools or a single `patch_draft` with operations.
- `update_legal_draft`: the Markdown for a kind and language.

**Destructive (they reach visitors; `destructiveHint: true`). The server enforces the confirmation, not just the description:**
- **Previews first.** `preview_publish_revision` and `preview_publish_legal_document` are read-only. Each returns two things:
  - a summary:
    - for a revision: the diff against the published revision (services and categories added, removed or changed), the revision id that will be used, and a warning that every visitor will be asked again;
    - for a legal document: the kind, the languages, the version number and any remaining placeholders;
  - a `confirmToken`:
    - single-use and short-lived (about 10 minutes);
    - bound to the admin, the site and a hash of the exact draft being previewed.
- **Publish second.** `publish_revision` and `publish_legal_document` require the `confirmToken`.
  - If the draft changed since the preview, they refuse with `preview_stale`.
  - Their descriptions tell Claude to show the preview summary to the user and to call publish only after an explicit yes.
- **Placeholders block publishing everywhere** (designer's call). Publishing a legal document that still has `[[…]]` placeholders in any language is refused with `422 placeholders_left`. `publishDocument` enforces this, so it applies to the console too, and the console shows the error.
- Tokens can be held in memory, like the rate limiter. This is the designer's call: the system runs as a single process, and a restart only invalidates pending previews.

**Not exposed (console only):**
- deleting a site;
- erasing a subject (GDPR art. 17);
- rotating the secret key (it would put the key in chat);
- importing consents;
- CSV export.

**Prompts.** An MCP prompt `setup_project` gives claude.ai and Desktop users a guided version of use case 2. It covers creating and configuring the site, then returns `get_integration` output for the user to paste.

### 4. Claude Code plugin and setup skill

**Location in this repo:**

```
.claude-plugin/marketplace.json        # so users can run: /plugin marketplace add Aleloca/easy-cookie
plugins/easy-cookie/
  .claude-plugin/plugin.json
  .mcp.json                            # type "http", url = <user's server>/mcp
  skills/setup-easy-cookie/SKILL.md
```

**Server URL.** The user must provide it. Builder's call: use the plugin's user-configurable values if Claude Code supports them for `.mcp.json`. Otherwise the skill runs `claude mcp add --transport http easy-cookie <url>/mcp` on first use. Check against the current Claude Code plugin docs.

**Setup skill** (use case 2). It drives Claude, which does the code side with its own tools while the MCP does the server side:

1. **Check the connection.** Make sure the MCP is connected and authenticated. If not, explain how to connect it.
2. **Detect the stack.**
   - Next.js App Router → `@easy-cookie/next` (`<EasyCookieHeadRemote>`).
   - React SPA → `@easy-cookie/react`.
   - Anything else → the `embed.js` script tag.
3. **Detect what needs consent** by scanning the source: GA4/gtag, GTM, Meta Pixel, PostHog, Hotjar, YouTube/Vimeo iframes, Stripe, reCAPTCHA, Intercom… Map each to a catalog entry with `search_catalog`.
4. **Gather the site details.** Ask, or infer and confirm, the production domain. Origins are the production origin plus the local dev origin.
5. **Create the site.** `create_site`, then add the catalog services, then fix the issues `get_draft` reports.
6. **Publish.** Show the summary and ask before calling `publish_revision`.
7. **Prepare the legal documents** (cookie policy, privacy policy, terms). Ask the user whether the project already has a privacy, cookie or terms page.
   - **If it does:** take its text. Read it from the project's source, or from the live URL if the user gives one. Convert it to Markdown in the matching document via `update_legal_draft`.
     - In the cookie policy, replace hand-written cookie and service tables with the `{{cookie-table}}` and `{{services-list}}` directives. Point the "change your choices" link at `{{preferences-link}}`.
     - Keep the user's wording everywhere else.
     - Tell the user what was replaced.
   - **If it does not:** write the document starting from the server's template (`get_legal_document` returns the draft created from it).
     - Fill every `[[placeholder]]` with the controller's details, which the skill asks for: legal name, address, privacy contact email and, for terms, what the site offers.
     - Describe processing based on the services configured in step 5 (providers, purposes, transfers outside the EU, retention), using the catalog data.
     - Keep the generated directives for the cookie tables.
   - **In both cases:**
     - Draft every language the banner has.
     - Use `preview_publish_legal_document` for each kind, show the summary, and publish only after the user's yes.
     - Tell the user the text is a draft written for them and that it is worth having a professional review it. Claude is not a lawyer.
8. **Wire the project.**
   - Install the package, or add the script tag.
   - Add the head component before GTM/gtag.
   - Convert tracker tags to `type="text/plain" data-category data-service`, and iframes to `data-src`.
   - Add a "cookie preferences" link and the policy links, using the hosted legal pages from `get_integration` (or, for Next.js, rendering them with `getLegalDocument()`).
   - If the project had its own pages, replace their content with the easy-cookie document, or redirect them to it. Ask the user which.
   - Put the public key in an env var following the project's conventions.
9. **Verify.** Run the project's build or typecheck if there is one, and list what the user should check in the browser.

The skill points to the docs site for details instead of duplicating them.

### 5. Docs

- **A new page on `apps/site`, "Use with Claude":**
  - connecting from claude.ai, Desktop and Claude Code;
  - the public-HTTPS requirement;
  - what Claude can and cannot do;
  - revoking access.
- **`docs/api.md`:** OAuth and MCP endpoints.
- **README:** one line under Features.
- **A changeset** for `apps/server`, if server releases are versioned there.

## Delivery order (proposed)

1. OAuth server, `/mcp` endpoint, and read-only tools. Test with Claude Code (`claude mcp add --transport http`).
2. Write and destructive tools, and the `setup_project` prompt.
3. Console: consent screen polish and "Connected apps".
4. Claude Code plugin, marketplace entry and setup skill. Try it end to end on a sample Next.js project (`apps/playground`).
5. Docs, then test as a custom connector in claude.ai against a public deployment.

## Testing

- Vitest in `apps/server`, as now.
  - The OAuth flow end to end: registration, authorize, token, refresh rotation, revoke, PKCE failure, redirect mismatch.
  - The MCP tools through the SDK's client against the Hono app.
  - **Field-leak tests:**
    - No tool output contains `secretKey`, `secretKeyHash` or `ipHashSalt`.
    - `list_consents` output contains none of `consentId`, `subjectId`, `pageUrl`, `userAgent` or `ipHash`.
  - **Confirmation tests:** publishing without a `confirmToken`, with an expired one, with a reused one, or after the draft changed is refused.
  - **Security tests:** registering a non-allowlisted redirect is refused.
- Console tests for the new screens, following the existing `App.test.tsx` style.

## Decided by the user

- Support claude.ai and Claude Desktop as well as Claude Code.
- Approach A.
- **Split of powers:**
  - everything readable and editable in drafts;
  - publishing allowed, but marked destructive and confirmed first;
  - consent records summarized by default, full only on explicit request;
  - deleting a site and erasing a subject only in the console;
  - the secret key never in chat.
- **Legal documents in onboarding.** All three documents (cookie policy, privacy policy, terms) are covered.
  - Claude first asks whether the project already has these pages.
  - If it does, Claude copies their text.
  - Otherwise Claude writes the documents, taking into account the services included in the site.

## Calls made by the designer (check these)

- **Publishing is confirmed by the server, not only by the model.** The flow is a preview tool, then a single-use `confirmToken`, then publish.
- **The OAuth redirect allowlist** accepts Claude's callbacks and loopback, plus `MCP_ALLOWED_REDIRECTS`.
- **The consent screen is a console screen**, because of `SameSite=Strict`.
- **`PUBLIC_URL` is required** for MCP and OAuth.
- **Placeholders block publishing** of legal documents, in the console too.
- **Existing hand-written cookie tables** are replaced by the generated directives when the text is copied.
- Rotating the secret key is **console-only**. Earlier it was listed as "allowed with confirmation", but rotation returns the new key, which would put it in chat.
- `list_consents` returns only the record id, date, revision, method, categories and services, and has no lookup by person. `get_consent_record` takes a record id only.
- A single OAuth scope. Tokens carry the approving admin's full rights.
- Token lifetimes: 1 hour access, 30 days refresh.
- The plugin and marketplace live in this repo under `plugins/easy-cookie`.
- The setup skill covers Next.js, React and plain HTML (via `embed.js`). It does not cover Vue or Svelte (ARCHITECTURE D3).

## Left to the builder

- The exact SDK transport class and how it wires into Hono.
- Separate draft-edit tools or a single `patch_draft`.
- How the plugin gets the server URL (see section 4).
- Layout of the consent and "Connected apps" screens, within the Libretto identity.
- Token formats and hashing details, following the existing `lib/crypto.ts`.
