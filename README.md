# agy-cc

An Antigravity plugin that bridges your local **Claude Code TypeScript Agent SDK** (`@anthropic-ai/claude-agent-sdk`) over stdio MCP (`@modelcontextprotocol/sdk`).

It provides:

- **`claude_plan_or_review`** — Read-only Planner / Reviewer / Advisor mode (`Read`, `Glob`, `Grep` fenced to the workspace, plus `WebSearch` and `WebFetch`).
- **`claude_code_task`** — Full coding sub-agent mode (edits, shell commands, network access, defaulting to `permission_mode: "auto"` with fail-fast headless permission denial, plus optional isolated git `worktree: true`).
- **`claude_manage`** — Status check (binary + credential presence without exposing secrets), Antigravity skill discovery, and managed git worktree listing/cleanup.

## What Is Stripped From Claude Code

- `settingSources: []` — Ignores `~/.claude/*` and `<repo>/.claude/*` skills, commands, hooks, and settings.
- `strictMcpConfig: true` + `mcpServers: {}` — Ignores `~/.claude.json` and `.mcp.json` MCP servers.
- `ENABLE_CLAUDEAI_MCP_SERVERS=false` — Disables `claude.ai` account connectors.
- `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`, `CLAUDE_CODE_DISABLE_CRON=1`, `CLAUDE_CODE_DISABLE_WORKFLOWS=1`, `DISABLE_AUTOUPDATER=1`, `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false`, `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1`.
- `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` + `verbatimPrompts: true` — `@path` and `/command` in prompts reach Claude literally.
- Telemetry stripped — All `OTEL_*` and `CLAUDE_CODE_ENABLE_TELEMETRY` env vars are removed.
- Inline `settings` disable `autoCompactEnabled`, `idleCompaction`, `autoMemoryEnabled`, `cc-plugin-agents-md@builtin`, `cc-plugin-telemetry@builtin`, `cc-plugin-plugin-authoring@builtin`, and `cc-plugin-easel@builtin`.
- `skipWebFetchPreflight: true` is automatically enabled when `HTTPS_PROXY` / `https_proxy` is present.

## Passing Antigravity Skills

Pass `skills: ["my-skill", ...]` (names or explicit paths) to `claude_plan_or_review` or `claude_code_task`. `agy-cc` discovers skills across Antigravity's workspace, global, plugin, and built-in roots, stages **only those skills** into an isolated temporary `.claude-plugin` directory (`skipMcpDiscovery: true`), and adds it to Claude's `plugins` and `additionalDirectories`.

Top-level `<cwd>/CLAUDE.md` and `<cwd>/AGENTS.md` are read safely as plain text (`O_NOFOLLOW | O_NONBLOCK`, capped at 32 KiB total) when `include_project_instructions` is `true` (default).

## Authentication (Subscription Default + API Key Support)

No `variables` are declared in `mcp_config.json`, so the plugin works immediately without a setup form blocking enablement.

1. **Subscription login (default, `auth_mode: "subscription"`):**
   - Uses your local `claude` login (`~/.claude/.credentials.json`) or `CLAUDE_CODE_OAUTH_TOKEN`.
   - Explicitly **strips `ANTHROPIC_API_KEY`** from the subprocess environment so an ambient shell key cannot silently override your subscription.
2. **API key (`auth_mode: "api_key"`):**
   - Resolved from `AGY_CC_API_KEY` → `ANTHROPIC_API_KEY` → `~/.config/agy-cc/config.json` (`apiKey`).
   - Explicitly **strips `CLAUDE_CODE_OAUTH_TOKEN`**.
3. **Auto (`auth_mode: "auto"`):**
   - Uses an API key if available, otherwise falls back to subscription login.

Optional `~/.config/agy-cc/config.json`:

```json
{
  "authMode": "subscription",
  "plannerModel": "opus",
  "coderModel": "sonnet",
  "effort": "high",
  "passEnv": ["MY_CUSTOM_ENV"]
}
```

You can also override via environment variables: `AGY_CC_AUTH_MODE`, `AGY_CC_API_KEY`, `AGY_CC_DATA_DIR`, `AGY_CC_PASS_ENV` (comma-separated), and `AGY_CC_CLAUDE_BIN`.

## Build & Verify

```bash
git clone https://github.com/TubbyStubby/agy-cc.git
cd agy-cc
npm install
npm run typecheck
npm run build
npm test
```

## Enable in Antigravity

### Per-Project (Workspace-Scoped)

Symlink into a specific project's `.agents/plugins/` directory:

```bash
mkdir -p <project>/.agents/plugins
ln -s /path/to/agy-cc <project>/.agents/plugins/agy-cc
```

Or register it via `<project>/.agents/plugins.json`:

```json
{
  "entries": [
    {
      "path": "/path/to/parent-dir",
      "include_only": ["agy-cc"]
    }
  ]
}
```

### Globally (All Workspaces)

Install in one command from GitHub (first MCP startup automatically runs `npm ci` / `npm install` and builds `dist/server.js` if missing, logging progress to `stderr`):

```bash
agy plugin install https://github.com/TubbyStubby/agy-cc
```

Or symlink a local checkout:

```bash
ln -s /path/to/agy-cc ~/.gemini/config/plugins/agy-cc
```

Then manage or inspect it on its plugin page in Antigravity (**Customizations / Plugins**).
