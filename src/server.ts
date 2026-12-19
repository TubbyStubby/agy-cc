#!/usr/bin/env node
/**
 * agy-cc stdio MCP server.
 *
 * IMPORTANT: Never write non-JSON-RPC logs to stdout. All diagnostics go to stderr.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { defaultUserConfigPath, loadUserConfig, resolveDataDir } from "./config.ts";
import { installWarningFilter, runClaudeTask, type RunClaudeResult } from "./runner.ts";
import { discoverAntigravitySkills } from "./skills.ts";
import { listWorktrees, removeWorktree } from "./worktree.ts";

export type ServerOptions = {
  dataDir: string;
  executable?: string;
};

const AuthModeSchema = z.enum(["subscription", "api_key", "auto"]);
const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

function detectClaudeBinary(customBin?: string): { path: string | null; version: string | null } {
  const candidates = [
    customBin,
    process.env.AGY_CC_CLAUDE_BIN,
    "claude",
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const bin of candidates) {
    try {
      const version = execFileSync(bin, ["--version"], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      return { path: bin, version: version || "unknown" };
    } catch {
      continue;
    }
  }
  return { path: null, version: null };
}

function formatRunOutput(res: RunClaudeResult): string {
  const headerLines = [
    `Status: ${res.ok ? "ok" : "error"}`,
    `Mode: ${res.mode}${res.role ? ` (${res.role})` : ""}`,
    `Session ID: ${res.session_id || "(none)"}`,
    `Model: ${res.model || "(default)"}`,
    `Auth: ${res.auth_mode_used}`,
    `Duration: ${(res.duration_ms / 1000).toFixed(1)}s`,
    `Usage: in=${res.usage.input} out=${res.usage.output} cache_read=${res.usage.cache_read} cache_write=${res.usage.cache_write}`,
  ];
  if (res.project_instructions_loaded.length > 0) {
    headerLines.push(`Project Instructions: ${res.project_instructions_loaded.join(", ")}`);
  }
  if (res.skills_forwarded.length > 0) {
    headerLines.push(`Forwarded Skills: ${res.skills_forwarded.join(", ")}`);
  }
  if (res.tools_used.length > 0) {
    headerLines.push(`Tools Used: ${res.tools_used.join(", ")}`);
  }
  if (res.files_touched.length > 0) {
    headerLines.push(`Files Touched: ${res.files_touched.join(", ")}`);
  }
  if (res.worktree) {
    headerLines.push(
      `Worktree: ${res.worktree.worktreePath} (branch=${res.worktree.branch}, hasChanges=${res.worktree.hasChanges}, removed=${res.worktree.removed})`,
    );
    if (res.worktree.commitsAhead.length > 0) {
      headerLines.push(`Commits:\n${res.worktree.commitsAhead.map((c) => `  - ${c}`).join("\n")}`);
    }
    if (res.worktree.diffStat) {
      headerLines.push(`Diff Stat:\n${res.worktree.diffStat}`);
    }
  }
  if (res.permissions_refused.length > 0) {
    headerLines.push(
      `Permissions Refused:\n${res.permissions_refused.map((p) => `  - ${p.tool}${p.summary ? ` (${p.summary})` : ""}: ${p.reason}`).join("\n")}`,
    );
  }
  if (res.rate_limit?.five_hour || res.rate_limit?.seven_day) {
    const parts: string[] = [];
    if (res.rate_limit.five_hour) {
      parts.push(`5h=${Math.round(res.rate_limit.five_hour.utilization * 100)}% (${res.rate_limit.five_hour.status})`);
    }
    if (res.rate_limit.seven_day) {
      parts.push(`7d=${Math.round(res.rate_limit.seven_day.utilization * 100)}% (${res.rate_limit.seven_day.status})`);
    }
    headerLines.push(`Rate Limits: ${parts.join(", ")}`);
  }

  const body = res.ok ? res.output || "(no output)" : `ERROR: ${res.error ?? "unknown error"}${res.output ? `\n\n${res.output}` : ""}`;
  return `${headerLines.join("\n")}\n\n---\n\n${body}`;
}

export function createAgyCcMcpServer(opts: ServerOptions): McpServer {
  installWarningFilter();

  const server = new McpServer({
    name: "agy-cc",
    version: "0.1.0",
  });

  server.registerTool(
    "claude_plan_or_review",
    {
      description:
        "Run Claude Code in stripped read-only Planner / Reviewer / Advisor mode with workspace inspection (Read, Glob, Grep) and live network research (WebSearch, WebFetch). Local ~/.claude and .claude skills/settings/MCPs are disabled; pass Antigravity skills explicitly via `skills`.",
      inputSchema: {
        prompt: z.string().min(1).describe("The planning, code-review, architecture, or advisory prompt."),
        cwd: z.string().min(1).describe("Absolute path to the workspace directory to inspect."),
        role: z.enum(["planner", "reviewer", "advisor"]).optional().describe("Default: advisor."),
        model: z.string().optional().describe("Optional Claude model alias or ID (e.g., opus, sonnet, haiku)."),
        effort: EffortSchema.optional().describe("Optional reasoning effort level."),
        skills: z
          .array(z.string())
          .optional()
          .describe("Antigravity skill names or explicit paths to forward into this isolated Claude session."),
        additional_directories: z
          .array(z.string())
          .optional()
          .describe("Extra directories Claude may read besides cwd."),
        include_project_instructions: z
          .boolean()
          .optional()
          .describe("Safely append top-level CLAUDE.md/AGENTS.md as plain text (default: true)."),
        auth_mode: AuthModeSchema.optional().describe("Auth override: subscription (default), api_key, or auto."),
        resume_session_id: z.string().optional().describe("Resume a previous Claude session ID for multi-turn critique."),
        fork_session: z.boolean().optional().describe("Fork when resuming instead of continuing the original transcript."),
        max_turns: z.number().int().min(1).max(100).optional().describe("Optional maximum number of agent turns."),
        timeout_ms: z.number().int().min(5_000).max(1_800_000).optional().describe("Optional timeout in ms (default: 300000)."),
        system_append: z.string().optional().describe("Extra system instructions appended for this call."),
      },
    },
    async (args) => {
      try {
        const userConfig = loadUserConfig();
        const res = await runClaudeTask({
          mode: "planner",
          role: args.role ?? "advisor",
          prompt: args.prompt,
          cwd: args.cwd,
          dataDir: opts.dataDir,
          model: args.model,
          effort: args.effort,
          skills: args.skills,
          additionalDirectories: args.additional_directories,
          includeProjectInstructions: args.include_project_instructions,
          authMode: args.auth_mode,
          userConfig,
          resumeSessionId: args.resume_session_id,
          forkSession: args.fork_session,
          maxTurns: args.max_turns,
          timeoutMs: args.timeout_ms,
          systemAppend: args.system_append,
          executable: opts.executable,
        });
        return {
          isError: !res.ok,
          content: [{ type: "text", text: formatRunOutput(res) }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to run claude_plan_or_review: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    },
  );

  server.registerTool(
    "claude_code_task",
    {
      description:
        "Delegate a full coding task to Claude Code in headless mode with file edits, shell commands, and network access. Strips local ~/.claude and .claude skills/settings/MCPs; forwards only Antigravity skills passed in `skills`. Defaults to permission_mode='auto' and direct edits (or isolated git worktree when worktree=true).",
      inputSchema: {
        prompt: z.string().min(1).describe("The implementation or debugging task for Claude Code."),
        cwd: z.string().min(1).describe("Absolute path to the target project/repository directory."),
        model: z.string().optional().describe("Optional Claude model alias or ID (e.g., opus, sonnet, haiku)."),
        effort: EffortSchema.optional().describe("Optional reasoning effort level."),
        permission_mode: z
          .enum(["auto", "acceptEdits", "bypassPermissions"])
          .optional()
          .describe("Default: auto. Undecided risky calls are denied immediately and reported back."),
        worktree: z
          .boolean()
          .optional()
          .describe("Run inside an isolated git worktree/branch instead of modifying cwd directly (default: false)."),
        keep_worktree: z
          .boolean()
          .optional()
          .describe("Keep an isolated worktree even if no changes were made (default: false)."),
        worktree_label: z.string().optional().describe("Optional short label for the git worktree branch name."),
        skills: z
          .array(z.string())
          .optional()
          .describe("Antigravity skill names or explicit paths to forward into this isolated Claude session."),
        additional_directories: z
          .array(z.string())
          .optional()
          .describe("Extra directories Claude may access besides cwd."),
        include_project_instructions: z
          .boolean()
          .optional()
          .describe("Safely append top-level CLAUDE.md/AGENTS.md as plain text (default: true)."),
        auth_mode: AuthModeSchema.optional().describe("Auth override: subscription (default), api_key, or auto."),
        resume_session_id: z.string().optional().describe("Resume a previous Claude session ID."),
        fork_session: z.boolean().optional().describe("Fork when resuming instead of continuing the original transcript."),
        max_turns: z.number().int().min(1).max(200).optional().describe("Optional maximum number of agent turns."),
        timeout_ms: z.number().int().min(5_000).max(3_600_000).optional().describe("Optional timeout in ms (default: 900000)."),
        system_append: z.string().optional().describe("Extra system instructions appended for this call."),
      },
    },
    async (args) => {
      try {
        const userConfig = loadUserConfig();
        const res = await runClaudeTask({
          mode: "coder",
          prompt: args.prompt,
          cwd: args.cwd,
          dataDir: opts.dataDir,
          model: args.model,
          effort: args.effort,
          permissionMode: args.permission_mode,
          worktree: args.worktree,
          keepWorktree: args.keep_worktree,
          worktreeLabel: args.worktree_label,
          skills: args.skills,
          additionalDirectories: args.additional_directories,
          includeProjectInstructions: args.include_project_instructions,
          authMode: args.auth_mode,
          userConfig,
          resumeSessionId: args.resume_session_id,
          forkSession: args.fork_session,
          maxTurns: args.max_turns,
          timeoutMs: args.timeout_ms,
          systemAppend: args.system_append,
          executable: opts.executable,
        });
        return {
          isError: !res.ok,
          content: [{ type: "text", text: formatRunOutput(res) }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to run claude_code_task: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    },
  );

  server.registerTool(
    "claude_manage",
    {
      description:
        "Inspect agy-cc status (Claude CLI binary, credential presence without exposing secrets, config defaults), list discoverable Antigravity skills, or list/remove managed git worktrees.",
      inputSchema: {
        action: z.enum(["status", "list_skills", "list_worktrees", "remove_worktree"]),
        cwd: z.string().optional().describe("Workspace path for list_skills (defaults to process.cwd())."),
        worktree_path: z.string().optional().describe("Absolute path of a managed worktree to remove."),
        delete_branch: z.boolean().optional().describe("Delete the worktree's branch when removing (default: false)."),
      },
    },
    async (args) => {
      try {
        if (args.action === "status") {
          const userConfig = loadUserConfig();
          const cli = detectClaudeBinary(opts.executable ?? userConfig.claudeBin);
          const home = homedir();
          const status = {
            data_dir: opts.dataDir,
            user_config_path: defaultUserConfigPath(home),
            user_config_present: existsSync(defaultUserConfigPath(home)),
            configured_auth_mode: process.env.AGY_CC_AUTH_MODE ?? userConfig.authMode ?? "subscription",
            default_planner_model: userConfig.plannerModel ?? "(cli default)",
            default_coder_model: userConfig.coderModel ?? "(cli default)",
            claude_cli: cli,
            credentials_present: {
              claude_credentials_file: existsSync(join(home, ".claude", ".credentials.json")),
              oauth_token_env: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()),
              agy_api_key_env: Boolean(process.env.AGY_CC_API_KEY?.trim()),
              anthropic_api_key_env: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
              config_api_key: Boolean(userConfig.apiKey?.trim()),
            },
            network_proxy_env_present: Boolean(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy),
            managed_worktree_count: listWorktrees(opts.dataDir).length,
          };
          return {
            content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
            structuredContent: status as unknown as Record<string, unknown>,
          };
        }

        if (args.action === "list_skills") {
          const targetCwd = args.cwd ?? process.cwd();
          const skills = discoverAntigravitySkills(targetCwd).map((s) => ({
            name: s.name,
            dir_name: s.dirName,
            source: s.source,
            description: s.description,
            dir_path: s.dirPath,
          }));
          return {
            content: [{ type: "text", text: JSON.stringify({ cwd: targetCwd, count: skills.length, skills }, null, 2) }],
            structuredContent: { cwd: targetCwd, count: skills.length, skills },
          };
        }

        if (args.action === "list_worktrees") {
          const worktrees = listWorktrees(opts.dataDir);
          return {
            content: [{ type: "text", text: JSON.stringify({ count: worktrees.length, worktrees }, null, 2) }],
            structuredContent: { count: worktrees.length, worktrees },
          };
        }

        if (!args.worktree_path) {
          return {
            isError: true,
            content: [{ type: "text", text: "worktree_path is required when action='remove_worktree'." }],
          };
        }
        const removed = removeWorktree(args.worktree_path, opts.dataDir, { deleteBranch: args.delete_branch });
        return {
          content: [{ type: "text", text: JSON.stringify({ worktree_path: args.worktree_path, removed }, null, 2) }],
          structuredContent: { worktree_path: args.worktree_path, removed },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `claude_manage(${args.action}) failed: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    },
  );

  return server;
}

export async function runStdioServer(argv: string[] = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      "data-dir": { type: "string" },
    },
    allowPositionals: false,
  });

  const dataDir = resolveDataDir(values["data-dir"]);
  const server = createAgyCcMcpServer({ dataDir });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  runStdioServer().catch((err) => {
    process.stderr.write(`agy-cc fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exit(1);
  });
}
