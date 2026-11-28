const CLAUDE_CALLBACKS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1']);

function parse(uri: string): URL | null {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

function isLoopback(u: URL): boolean {
  return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname) && !u.username && !u.password;
}

/** Whether a client may register this redirect URI: Claude callbacks, loopback, or a configured prefix. */
export function isAllowedRedirect(uri: string, extraPrefixes: string[]): boolean {
  const u = parse(uri);
  if (!u || u.hash) return false;
  if (CLAUDE_CALLBACKS.includes(uri)) return true;
  if (isLoopback(u)) return true;
  return extraPrefixes.some((p) => p.trim() !== '' && uri.startsWith(p.trim()));
}

/** Whether a requested redirect matches a registered one: exact, except loopback ignores the port (RFC 8252 §7.3). */
export function redirectMatches(registered: string[], requested: string): boolean {
  const req = parse(requested);
  return registered.some((r) => {
    if (r === requested) return true;
    const reg = parse(r);
    if (!reg || !req || !isLoopback(reg) || !isLoopback(req)) return false;
    return reg.hostname === req.hostname && reg.pathname === req.pathname && reg.search === req.search;
  });
}
