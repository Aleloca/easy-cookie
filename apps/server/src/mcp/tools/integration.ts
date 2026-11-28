import { LEGAL_KINDS } from '@easy-cookie/policy';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { siteDefaultLanguage } from '../../services/legal.js';
import { fail, loadSiteOrFail, ok, type ToolContext } from '../context.js';

const READ_ONLY = { readOnlyHint: true, idempotentHint: true } as const;

/** Copy-paste snippets, taken from the README quick start and the @easy-cookie/next and @easy-cookie/react READMEs. */
export function integrationSnippets(endpoint: string, publicKey: string, lang = 'en') {
  const html = `<head>
  <script src="${endpoint}/v1/sites/${publicKey}/embed.js"></script>
  <!-- GTM goes after this script; convert other tracker tags to type="text/plain" (see setup notes) -->
</head>`;
  const next = `// app/layout.tsx
import { EasyCookieHeadRemote, EasyCookieProvider } from '@easy-cookie/next';
import '@easy-cookie/core/style.css';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="${lang}">
      <head>
        {/* Consent Mode default: must come before GTM */}
        <EasyCookieHeadRemote endpoint={process.env.NEXT_PUBLIC_CONSENT_ENDPOINT!} siteKey={process.env.NEXT_PUBLIC_CONSENT_SITE_KEY!} />
      </head>
      <body>
        <EasyCookieProvider remote={{ endpoint: process.env.NEXT_PUBLIC_CONSENT_ENDPOINT!, siteKey: process.env.NEXT_PUBLIC_CONSENT_SITE_KEY! }}>{children}</EasyCookieProvider>
      </body>
    </html>
  );
}`;
  const react = `// app/consent.tsx
'use client';
import { EasyCookieProvider } from '@easy-cookie/react';

export function Consent({ children }: { children: React.ReactNode }) {
  return (
    <EasyCookieProvider remote={{ endpoint: '${endpoint}', siteKey: '${publicKey}' }}>
      {children}
    </EasyCookieProvider>
  );
}`;
  return { html, next, react };
}

export function registerIntegrationTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'get_integration',
    {
      description:
        'Get what a developer needs to install the banner on a site: public key, script URLs, hosted legal page URLs and ready-to-paste HTML, Next.js and React snippets.',
      inputSchema: { siteId: z.string().min(1).describe('Site id (the `id` field from list_sites)') },
      annotations: READ_ONLY,
    },
    async ({ siteId }) => {
      try {
        const site = await loadSiteOrFail(ctx, siteId);
        const endpoint = ctx.baseUrl;
        const base = `${endpoint}/v1/sites/${site.publicKey}`;
        const docs = await ctx.prisma.legalDocument.findMany({ where: { siteId: site.id } });
        const legalPages = Object.fromEntries(
          LEGAL_KINDS.map((kind) => {
            const published = docs.find((d) => d.kind === kind)?.publishedVersion;
            return [kind, published ? `${endpoint}/p/${site.publicKey}/${kind}` : null];
          }),
        );
        return ok({
          publicKey: site.publicKey,
          endpoint,
          urls: { embedJs: `${base}/embed.js`, headJs: `${base}/head.js`, configJson: `${base}/config.json` },
          legalPages,
          published: site.publishedRevision !== null,
          snippets: integrationSnippets(endpoint, site.publicKey, siteDefaultLanguage(site)),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );
}
