/**
 * Configuration, environment stripping, authentication isolation, and safe
 * top-level project instruction loading for agy-cc.
 */
import { BUILTIN_TOOL_NAMES, LEGACY_TOOL_NAME_ALIASES } from "@anthropic-ai/claude-agent-sdk";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type AuthMode = "subscription" | "api_key" | "auto";
export type ResolvedAuthMode = "subscription" | "api_key";
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type UserConfig = {
  authMode?: AuthMode;
  apiKey?: string;
  plannerModel?: string;
  coderModel?: string;
  effort?: EffortLevel;
  passEnv?: string[];
  claudeBin?: string;
};

/** Variables always forwarded from the host environment to Claude Code subprocesses. */
export const BASE_PASSED_ENV = [
  "HOME",
  "PATH",
  "LANG",
  "LC_ALL",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "NVM_DIR",
  "VOLTA_HOME",
  "PNPM_HOME",
  "BUN_INSTALL",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOROOT",
  "VIRTUAL_ENV",
  "UV_CACHE_DIR",
  "PYENV_ROOT",
] as const;

/** Network, proxy, TLS, and custom endpoint variables forwarded so network access works cleanly. */
export const NETWORK_PASSED_ENV = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
] as const;

/** Environment flags that strip bundled skills, connectors, cron, workflows, mentions, telemetry, and auto-updates. */
export const STRIP_FLAGS = {
  CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
  CLAUDE_CODE_DISABLE_CRON: "1",
  CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false",
  CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: "1",
  CLAUDE_AGENT_SDK_CLIENT_APP: "agy-cc/0.1.0",
} as const;

/** Built-in Claude Code plugins turned off in every session (privacy plugin stays on). */
export const OFF_PLUGINS = [
  "cc-plugin-agents-md",
  "cc-plugin-telemetry",
  "cc-plugin-plugin-authoring",
  "cc-plugin-easel",
] as const;

/** Interactive or cloud-reaching tools refused in headless Antigravity sub-agent sessions. */
export const REFUSED_TOOLS = [
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "SendToProject",
  "SendToProjectContext",
  "SendMessage",
  "ListAgents",
  "RemoteTrigger",
  "PushNotification",
  "DesignSync",
  "ScheduleWakeup",
] as const;

/** Built-in tools allowed in read-only Planner / Reviewer mode (plus network access). */
export const PLANNER_TOOLS = ["Read", "Glob", "Grep", "WebSearch", "WebFetch"] as const;

/** Common Claude Code built-in tool names included when computing strict denylists. */
const KNOWN_TOOLS = [
  "Bash",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "Task",
  "TaskStop",
  "Monitor",
  "EnterWorktree",
  "ExitWorktree",
  "Skill",
  "ToolSearch",
  "ReportFindings",
  "Read",
  "Glob",
  "Grep",
  "WebSearch",
  "WebFetch",
] as const;

export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

const OAUTH_TOKEN_VAR = "CLAUDE_CODE_OAUTH_TOKEN";
const API_KEY_VAR = "ANTHROPIC_API_KEY";
const AGY_API_KEY_VAR = "AGY_CC_API_KEY";
const DEFAULT_MAX_INSTRUCTION_BYTES = 32 * 1024;

function isTelemetryVar(name: string): boolean {
  return name.startsWith("OTEL_") || name === "CLAUDE_CODE_ENABLE_TELEMETRY";
}

function isAuthMode(value: unknown): value is AuthMode {
  return value === "subscription" || value === "api_key" || value === "auto";
}

function isEffortLevel(value: unknown): value is EffortLevel {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

export function defaultUserConfigPath(home: string = homedir()): string {
  return join(home, ".config", "agy-cc", "config.json");
}

/**
 * Optionally loads ~/.config/agy-cc/config.json. Never throws if the file does not exist;
 * ignores malformed optional fields safely and never logs secret values.
 */
export function loadUserConfig(configPath: string = defaultUserConfigPath()): UserConfig {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Failed to read agy-cc config at ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in agy-cc config at ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`agy-cc config at ${configPath} must be a JSON object`);
  }

  const obj = parsed as Record<string, unknown>;
  const out: UserConfig = {};
  if (isAuthMode(obj.authMode)) out.authMode = obj.authMode;
  if (typeof obj.apiKey === "string" && obj.apiKey.trim()) out.apiKey = obj.apiKey.trim();
  if (typeof obj.plannerModel === "string" && obj.plannerModel.trim()) out.plannerModel = obj.plannerModel.trim();
  if (typeof obj.coderModel === "string" && obj.coderModel.trim()) out.coderModel = obj.coderModel.trim();
  if (isEffortLevel(obj.effort)) out.effort = obj.effort;
  if (Array.isArray(obj.passEnv)) {
    out.passEnv = obj.passEnv.filter((v): v is string => typeof v === "string" && ENV_NAME_RE.test(v));
  }
  if (typeof obj.claudeBin === "string" && obj.claudeBin.trim()) out.claudeBin = obj.claudeBin.trim();
  return out;
}

/**
 * Resolves persistent plugin data directory. Falls back to AGY_CC_DATA_DIR or
 * ~/.cache/agy-cc when CLI flag is omitted or contains an unexpanded placeholder like ${PLUGIN_DATA}.
 */
export function resolveDataDir(
  cliDataDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const candidate = cliDataDir?.trim();
  if (candidate && !candidate.includes("${")) return candidate;
  const fromEnv = env.AGY_CC_DATA_DIR?.trim();
  if (fromEnv) return fromEnv;
  return join(home, ".cache", "agy-cc");
}

export type BuildEnvOptions = {
  authMode?: AuthMode;
  parentEnv?: NodeJS.ProcessEnv;
  userConfig?: UserConfig;
  extraEnv?: Record<string, string>;
};

export type BuildEnvResult = {
  env: Record<string, string>;
  authModeUsed: ResolvedAuthMode;
  apiKeySource: "AGY_CC_API_KEY" | "ANTHROPIC_API_KEY" | "config.json" | null;
  oauthTokenPresent: boolean;
};

function resolvePassEnvNames(parentEnv: NodeJS.ProcessEnv, userConfig: UserConfig): string[] {
  const names = new Set<string>();
  const rawList = parentEnv.AGY_CC_PASS_ENV;
  if (rawList) {
    for (const item of rawList.split(",")) {
      const trimmed = item.trim();
      if (trimmed && ENV_NAME_RE.test(trimmed)) names.add(trimmed);
    }
  }
  for (const item of userConfig.passEnv ?? []) {
    if (ENV_NAME_RE.test(item)) names.add(item);
  }
  return [...names];
}

function resolveApiKey(
  parentEnv: NodeJS.ProcessEnv,
  userConfig: UserConfig,
): { value: string; source: "AGY_CC_API_KEY" | "ANTHROPIC_API_KEY" | "config.json" } | null {
  const agy = parentEnv[AGY_API_KEY_VAR]?.trim();
  if (agy) return { value: agy, source: "AGY_CC_API_KEY" };
  const anthropic = parentEnv[API_KEY_VAR]?.trim();
  if (anthropic) return { value: anthropic, source: "ANTHROPIC_API_KEY" };
  const cfg = userConfig.apiKey?.trim();
  if (cfg) return { value: cfg, source: "config.json" };
  return null;
}

/**
 * Builds the isolated environment dictionary for a Claude Code subprocess.
 *
 * - In "subscription" mode: strips ANTHROPIC_API_KEY so Claude Code uses local
 *   subscription auth (~/.claude login or CLAUDE_CODE_OAUTH_TOKEN).
 * - In "api_key" mode: sets ANTHROPIC_API_KEY and strips CLAUDE_CODE_OAUTH_TOKEN.
 * - In "auto" mode: uses API key if available, otherwise subscription.
 * - Always removes OTEL_* and CLAUDE_CODE_ENABLE_TELEMETRY.
 */
export function buildClaudeEnv(options: BuildEnvOptions = {}): BuildEnvResult {
  const parentEnv = options.parentEnv ?? process.env;
  const userConfig = options.userConfig ?? {};
  const envPassNames = resolvePassEnvNames(parentEnv, userConfig);

  const env: Record<string, string> = {};
  for (const name of [...BASE_PASSED_ENV, ...NETWORK_PASSED_ENV, ...envPassNames]) {
    const value = parentEnv[name];
    if (value !== undefined) env[name] = value;
  }
  env.LANG ??= "C.UTF-8";

  const envAuthMode = isAuthMode(parentEnv.AGY_CC_AUTH_MODE) ? parentEnv.AGY_CC_AUTH_MODE : undefined;
  const requestedMode: AuthMode = options.authMode ?? envAuthMode ?? userConfig.authMode ?? "subscription";
  const apiKey = resolveApiKey(parentEnv, userConfig);
  const oauthToken = parentEnv[OAUTH_TOKEN_VAR]?.trim();

  let authModeUsed: ResolvedAuthMode;
  let apiKeySource: BuildEnvResult["apiKeySource"] = null;

  if (requestedMode === "api_key") {
    if (!apiKey) {
      throw new Error(
        "auth_mode='api_key' requested, but no API key was found. Set AGY_CC_API_KEY or ANTHROPIC_API_KEY in the environment, or configure apiKey in ~/.config/agy-cc/config.json.",
      );
    }
    authModeUsed = "api_key";
    apiKeySource = apiKey.source;
    env[API_KEY_VAR] = apiKey.value;
    delete env[OAUTH_TOKEN_VAR];
  } else if (requestedMode === "auto" && apiKey) {
    authModeUsed = "api_key";
    apiKeySource = apiKey.source;
    env[API_KEY_VAR] = apiKey.value;
    delete env[OAUTH_TOKEN_VAR];
  } else {
    authModeUsed = "subscription";
    delete env[API_KEY_VAR];
    if (oauthToken) env[OAUTH_TOKEN_VAR] = oauthToken;
    // Keep CLAUDE_CONFIG_DIR only if the caller explicitly set it; otherwise ~/.claude is used.
    if (parentEnv.CLAUDE_CONFIG_DIR !== undefined) {
      env.CLAUDE_CONFIG_DIR = parentEnv.CLAUDE_CONFIG_DIR;
    }
  }

  const out: Record<string, string> = {
    ...env,
    ...STRIP_FLAGS,
    ...options.extraEnv,
  };

  // Re-enforce auth isolation and telemetry stripping after extraEnv merges.
  if (authModeUsed === "subscription" && !(options.extraEnv && API_KEY_VAR in options.extraEnv)) {
    delete out[API_KEY_VAR];
  } else if (authModeUsed === "api_key") {
    delete out[OAUTH_TOKEN_VAR];
  }
  for (const name of Object.keys(out)) {
    if (isTelemetryVar(name)) delete out[name];
  }

  return {
    env: out,
    authModeUsed,
    apiKeySource,
    oauthTokenPresent: Boolean(out[OAUTH_TOKEN_VAR]),
  };
}

/** Builds inline Claude Code `settings` shared by planner and coder sessions. */
export function buildSessionSettings(
  mode: "planner" | "coder",
  env: Record<string, string>,
  extraSettings?: Record<string, unknown>,
): Record<string, unknown> {
  const hasProxy = Boolean(env.HTTPS_PROXY || env.https_proxy);
  return {
    autoCompactEnabled: false,
    idleCompaction: false,
    autoMemoryEnabled: false,
    includeGitInstructions: mode === "coder",
    enabledPlugins: Object.fromEntries(OFF_PLUGINS.map((name) => [`${name}@builtin`, false])),
    ...(hasProxy ? { skipWebFetchPreflight: true } : {}),
    ...extraSettings,
  };
}

/**
 * Returns every known built-in Claude Code tool name (plus aliases and REFUSED_TOOLS)
 * not present in `allowed`.
 */
export function refusedToolsExcept(allowed: readonly string[]): string[] {
  const open = new Set<string>(allowed);
  const all = new Set<string>([
    ...BUILTIN_TOOL_NAMES,
    ...Object.keys(LEGACY_TOOL_NAME_ALIASES),
    ...REFUSED_TOOLS,
    ...KNOWN_TOOLS,
  ]);
  return [...all].filter((name) => !open.has(name)).sort();
}

function readRegularFileCapped(filePath: string, remainingBytes: number): string {
  if (remainingBytes <= 0) return "";
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return "";
  }
  try {
    if (!fstatSync(fd).isFile()) return "";
    const buf = Buffer.alloc(remainingBytes);
    let got = 0;
    for (;;) {
      if (got >= buf.length) break;
      const n = readSync(fd, buf, got, buf.length - got, null);
      if (n <= 0) break;
      got += n;
    }
    if (got === 0) return "";
    const text = buf.subarray(0, got).toString("utf8");
    return got === remainingBytes ? text.replace(/\uFFFD$/, "") : text;
  } finally {
    closeSync(fd);
  }
}

export type ProjectInstructionsResult = {
  text: string;
  filesLoaded: string[];
  truncated: boolean;
};

/**
 * Safely reads top-level CLAUDE.md and AGENTS.md from `folder` as plain text
 * (never following symlinks, never blocking on FIFOs), capped at `maxBytes` total.
 */
export function readTopProjectInstructions(
  folder: string,
  maxBytes: number = DEFAULT_MAX_INSTRUCTION_BYTES,
): ProjectInstructionsResult {
  const candidates = ["CLAUDE.md", "AGENTS.md"] as const;
  const sections: string[] = [];
  const filesLoaded: string[] = [];
  let usedBytes = 0;
  let truncated = false;

  for (const name of candidates) {
    const remaining = maxBytes - usedBytes;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const content = readRegularFileCapped(join(folder, name), remaining).trim();
    if (!content) continue;
    const byteLen = Buffer.byteLength(content, "utf8");
    usedBytes += byteLen;
    if (usedBytes >= maxBytes) truncated = true;
    filesLoaded.push(name);
    sections.push(`## Project Instructions (${name})\n\n${content}`);
  }

  return {
    text: sections.join("\n\n"),
    filesLoaded,
    truncated,
  };
}
