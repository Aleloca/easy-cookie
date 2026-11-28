# easy-cookie plugin for Claude Code

Connects Claude Code to your self-hosted easy-cookie server (remote MCP at `<server>/mcp`, OAuth login in the browser) and adds the `setup-easy-cookie` skill, which sets up cookie consent in the project you have open.

## Install

```
/plugin marketplace add Aleloca/easy-cookie
/plugin install easy-cookie@easy-cookie
```

Claude Code asks for your server URL (for example `https://consent.example.com`, no trailing slash). The server needs `PUBLIC_URL` set. Then run `/mcp`, pick `easy-cookie` and authenticate in the browser. Finally ask: "set up cookie consent with easy-cookie".

Docs: https://aleloca.github.io/easy-cookie/docs/claude/

## How the server URL is configured

Checked against the Claude Code docs: `plugin.json` supports `userConfig`, and `${user_config.KEY}` is substituted in MCP server config, including the `url` of `http` servers. So the plugin declares `serverUrl` and `.mcp.json` uses `"url": "${user_config.serverUrl}/mcp"` with `"type": "http"`. The fallback (`claude mcp add --transport http easy-cookie <serverUrl>/mcp`) is not needed. Sources:

- https://code.claude.com/docs/en/plugins-reference (User configuration, "Reference a saved value", "Where each variable resolves": MCP `http` servers resolve `url`)
- https://code.claude.com/docs/en/plugin-marketplaces (marketplace.json: `name`, `owner`, `plugins[].source` relative path; `claude plugin validate`)

To change the URL later, use `/config` (plugin options) or reinstall the plugin.

## Files

- `.claude-plugin/plugin.json`: manifest and `serverUrl` option
- `.mcp.json`: the MCP server
- `skills/setup-easy-cookie/`: the setup skill (`SKILL.md`, `reference.md`)
