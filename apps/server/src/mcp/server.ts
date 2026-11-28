import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import pkg from '../../package.json' with { type: 'json' };
import { ok, type ToolContext } from './context.js';
import { registerPrompts } from './prompts.js';
import { registerCatalogTools } from './tools/catalog.js';
import { registerConsentTools } from './tools/consents.js';
import { registerIntegrationTools } from './tools/integration.js';
import { registerLegalTools } from './tools/legal.js';
import { registerPublishTools } from './tools/publish.js';
import { registerSiteTools } from './tools/sites.js';

const INSTRUCTIONS = [
  'easy-cookie manages cookie-consent sites, banner configuration and legal documents.',
  'Publishing always needs a preview first and explicit confirmation from the user: show what will go live and wait for a yes.',
  'Never ask the user for secret keys; they are shown only once in the console and are never needed here.',
  'Prefer aggregate stats over individual consent records, which are personal data.',
].join('\n');

/** Composition point: later tasks register their tools here through registerXxxTools(server, ctx). */
export function buildMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: 'easy-cookie', version: pkg.version }, { instructions: INSTRUCTIONS });
  server.registerTool(
    'whoami',
    { description: 'Return the admin account this connection is authorized as.', annotations: { readOnlyHint: true } },
    async () => ok({ email: ctx.admin.email }),
  );
  registerSiteTools(server, ctx);
  registerCatalogTools(server, ctx);
  registerLegalTools(server, ctx);
  registerIntegrationTools(server, ctx);
  registerConsentTools(server, ctx);
  registerPublishTools(server, ctx);
  registerPrompts(server);
  return server;
}
