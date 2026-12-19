/**
 * Unified @anthropic-ai/claude-agent-sdk session driver for Planner/Reviewer and
 * Full Coding Sub-Agent invocations.
 */
import {
  query,
  type CanUseTool,
  type HookCallbackMatcher,
  type HookJSONOutput,
  type Options,
  type Query,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  buildClaudeEnv,
  buildSessionSettings,
  PLANNER_TOOLS,
  readTopProjectInstructions,
  REFUSED_TOOLS,
  refusedToolsExcept,
  type AuthMode,
  type EffortLevel,
  type ResolvedAuthMode,
  type UserConfig,
} from "./config.ts";
import { pruneOldStagedSessions, stageSkillsForClaude, type StagedSkills } from "./skills.ts";
import { closedGitDenyRules, createWallHook, WALL_FS_TOOLS, WALL_NETWORK_TOOLS } from "./wall.ts";
import { inspectWorktree, prepareWorktree, removeWorktree, type WorktreeSummary } from "./worktree.ts";

export type RunMode = "planner" | "coder";
export type PlannerRole = "planner" | "reviewer" | "advisor";
export type CoderPermissionMode = "auto" | "acceptEdits" | "bypassPermissions";

export type UsageSummary = {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
};

export type RateLimitWindow = {
  utilization: number;
  resets_at: number | null;
  status: string;
};

export type RateLimitSummary = {
  five_hour: RateLimitWindow | null;
  seven_day: RateLimitWindow | null;
  overage_status: string | null;
  using_overage: boolean;
};

export type RefusedAction = {
  tool: string;
  summary: string;
  reason: string;
};

export type RunClaudeParams = {
  mode: RunMode;
  prompt: string;
  cwd: string;
  dataDir: string;
  role?: PlannerRole;
  model?: string;
  effort?: EffortLevel;
  maxTurns?: number;
  timeoutMs?: number;
  authMode?: AuthMode;
  userConfig?: UserConfig;
  parentEnv?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
  skills?: string[];
  additionalDirectories?: string[];
  includeProjectInstructions?: boolean;
  permissionMode?: CoderPermissionMode;
  worktree?: boolean;
  keepWorktree?: boolean;
  worktreeLabel?: string;
  resumeSessionId?: string;
  forkSession?: boolean;
  systemAppend?: string;
  executable?: string;
  home?: string;
};

export type RunClaudeResult = {
  ok: boolean;
  mode: RunMode;
  role?: PlannerRole;
  session_id: string;
  model: string;
  auth_mode_used: ResolvedAuthMode;
  duration_ms: number;
  output: string;
  error?: string;
  usage: UsageSummary;
  usage_total?: UsageSummary;
  rate_limit?: RateLimitSummary;
  project_instructions_loaded: string[];
  skills_forwarded: string[];
  init_tools: string[];
  init_skills: string[];
  init_plugins: string[];
  tools_used: string[];
  files_touched: string[];
  commands_run: string[];
  permissions_refused: RefusedAction[];
  worktree?: WorktreeSummary;
};

type Raw = Record<string, unknown>;
type RawUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

let warningFilterInstalled = false;

/** Suppresses the noisy shadowed-canUseTool warning when MCP/Skill tools are pre-approved. */
export function installWarningFilter(): void {
  if (warningFilterInstalled) return;
  warningFilterInstalled = true;
  const origWarn = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const code = typeof rest[0] === "object" && rest[0] ? (rest[0] as { code?: string }).code : rest[1];
    if (code === "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") return;
    (origWarn as (w: string | Error, ...r: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function usageOf(u: RawUsage | undefined): UsageSummary {
  return {
    input: num(u?.input_tokens),
    output: num(u?.output_tokens),
    cache_read: num(u?.cache_read_input_tokens),
    cache_write: num(u?.cache_creation_input_tokens),
  };
}

function usageTotalOf(modelUsage: unknown): UsageSummary | undefined {
  if (!modelUsage || typeof modelUsage !== "object" || Array.isArray(modelUsage)) return undefined;
  const sum: UsageSummary = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  for (const entry of Object.values(modelUsage as Record<string, Raw>)) {
    if (!entry || typeof entry !== "object") continue;
    sum.input += num(entry.inputTokens);
    sum.output += num(entry.outputTokens);
    sum.cache_read += num(entry.cacheReadInputTokens);
    sum.cache_write += num(entry.cacheCreationInputTokens);
  }
  return sum;
}

function parseWindow(raw: unknown): RateLimitWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const w = raw as Raw;
  return {
    utilization: num(w.utilization),
    resets_at: typeof w.resetsAt === "number" ? w.resetsAt : null,
    status: String(w.status ?? ""),
  };
}

function parseRateLimit(msg: Raw): RateLimitSummary {
  const info = (msg.rate_limit_info ?? {}) as Raw;
  const windows = (info.unifiedWindows ?? {}) as Raw;
  return {
    five_hour: parseWindow(windows.five_hour),
    seven_day: parseWindow(windows.seven_day),
    overage_status: typeof info.overageStatus === "string" ? info.overageStatus : null,
    using_overage: info.isUsingOverage === true,
  };
}

function normalizeNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object" && "name" in item) return String((item as Raw).name ?? "");
      return "";
    })
    .filter(Boolean);
}

function summarizePath(rawPath: string, root: string): string {
  const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
  const rel = relative(resolve(root), abs);
  if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return rel;
  return basename(abs) || rawPath;
}

function summarizeCommand(input: unknown): string {
  const obj = (input && typeof input === "object" ? input : {}) as Raw;
  if (typeof obj.description === "string" && obj.description.trim()) {
    return obj.description.trim().slice(0, 120);
  }
  if (typeof obj.command === "string") {
    const first = obj.command.trim().split(/\s+/)[0] ?? "";
    const bin = basename(first);
    if (/^[A-Za-z0-9._+-]+$/.test(bin)) return bin.slice(0, 60);
  }
  return "";
}

function summarizeToolCall(tool: string, input: unknown, root: string): string {
  const obj = (input && typeof input === "object" ? input : {}) as Raw;
  if (tool === "Read" || tool === "Edit" || tool === "Write" || tool === "MultiEdit") {
    if (typeof obj.file_path === "string" && obj.file_path) return summarizePath(obj.file_path, root);
  }
  if (tool === "Bash") return summarizeCommand(input);
  if (tool === "WebFetch" && typeof obj.url === "string") {
    try {
      return new URL(obj.url).host;
    } catch {
      return "";
    }
  }
  if (tool === "WebSearch" && typeof obj.query === "string") return obj.query.trim().slice(0, 120);
  if (tool === "Glob" && typeof obj.pattern === "string") return obj.pattern.trim().slice(0, 120);
  if (tool === "Grep" && typeof obj.pattern === "string") return obj.pattern.trim().slice(0, 120);
  if (tool === "Skill" && typeof obj.skill === "string") return obj.skill.trim().slice(0, 80);
  return "";
}

function plannerSystemFrame(role: PlannerRole): string {
  const roleDesc =
    role === "planner"
      ? "You are a senior software architect and technical planner."
      : role === "reviewer"
        ? "You are a rigorous code reviewer focused on correctness, security, edge cases, and maintainability."
        : "You are a pragmatic engineering advisor providing a concise, high-signal second opinion.";
  return [
    roleDesc,
    "You are running inside Antigravity as a read-only planning/review sub-agent.",
    "Available tools: Read, Glob, Grep (restricted to the workspace directories) and WebSearch, WebFetch for external docs/research.",
    "You cannot edit files or run shell commands. Inspect only what you need and give a concrete, structured answer citing exact file paths and line numbers when applicable.",
    "Do not try to bypass directory restrictions or inspect .git internals.",
  ].join(" ");
}

function coderSystemFrame(): string {
  return [
    "You are a headless coding sub-agent invoked by Antigravity.",
    "Complete the requested engineering task cleanly within the working directory, run relevant verification checks when appropriate, and return a concise summary of changes, verification results, and any follow-ups or blocked actions.",
    "Do not wait for interactive user input. If an action is denied by permissions, continue safely another way or report what needs host/user action.",
  ].join(" ");
}

const HEADLESS_DENY_MESSAGE =
  "Headless Antigravity sub-agent session: auto mode could not approve this action automatically. " +
  "Proceed safely another way or report what needs user/host execution.";

function singleTurnPrompt(text: string): {
  prompt: AsyncIterable<SDKUserMessage>;
  close: () => void;
} {
  let done = false;
  let wake: (() => void) | undefined;

  const close = (): void => {
    done = true;
    wake?.();
  };

  async function* gen(): AsyncGenerator<SDKUserMessage> {
    yield {
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      session_id: "",
    } as SDKUserMessage;
    while (!done) {
      await new Promise<void>((r) => {
        wake = r;
      });
      wake = undefined;
    }
  }

  return { prompt: gen(), close };
}

function dedupeAbsolutePaths(base: string, extras: readonly string[] = []): string[] {
  const seen = new Set<string>([resolve(base)]);
  const out: string[] = [];
  for (const raw of extras) {
    const abs = resolve(base, raw);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

/**
 * Executes a single turn (or resumed turn) against the local Claude Code runtime
 * via @anthropic-ai/claude-agent-sdk.
 */
export async function runClaudeTask(params: RunClaudeParams): Promise<RunClaudeResult> {
  installWarningFilter();

  const startedAt = Date.now();
  const home = params.home ?? homedir();
  const userConfig = params.userConfig ?? {};
  const parentEnv = params.parentEnv ?? process.env;
  const originalCwd = resolve(params.cwd);
  const role: PlannerRole | undefined = params.mode === "planner" ? (params.role ?? "advisor") : undefined;

  const envBuild = buildClaudeEnv({
    authMode: params.authMode,
    parentEnv,
    userConfig,
    extraEnv: params.extraEnv,
  });

  // Optionally isolate coder edits into a managed git worktree.
  let worktreeInfo: ReturnType<typeof prepareWorktree> | undefined;
  let effectiveCwd = originalCwd;
  if (params.mode === "coder" && params.worktree) {
    worktreeInfo = prepareWorktree(originalCwd, params.dataDir, params.worktreeLabel);
    effectiveCwd = worktreeInfo.worktreePath;
  }

  // Stage only explicitly requested Antigravity skills into an isolated plugin dir.
  const sessionsDir = join(params.dataDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  pruneOldStagedSessions(sessionsDir);

  let staged: StagedSkills | undefined;
  const requestedSkills = (params.skills ?? []).map((s) => s.trim()).filter(Boolean);
  if (requestedSkills.length > 0) {
    const sessionKey = (params.resumeSessionId || `run-${randomUUID()}`).replace(/[^A-Za-z0-9_-]/g, "_");
    staged = stageSkillsForClaude(requestedSkills, originalCwd, join(sessionsDir, sessionKey), home);
  }

  // Load top-level CLAUDE.md / AGENTS.md safely as plain text (toggleable).
  const loadInstructions = params.includeProjectInstructions ?? true;
  const instructions = loadInstructions ? readTopProjectInstructions(effectiveCwd) : { text: "", filesLoaded: [], truncated: false };

  const extraDirs = dedupeAbsolutePaths(effectiveCwd, [
    ...(params.additionalDirectories ?? []),
    ...(staged ? [staged.pluginDir] : []),
  ]);

  const appendSections: string[] = [];
  if (params.systemAppend?.trim()) appendSections.push(params.systemAppend.trim());
  if (instructions.text) appendSections.push(instructions.text);
  if (staged?.promptAppendix) appendSections.push(staged.promptAppendix);
  const appendedText = appendSections.join("\n\n");

  const toolsUsed = new Set<string>();
  const filesTouched = new Set<string>();
  const commandsRun: string[] = [];
  const permissionsRefused: RefusedAction[] = [];

  const recordTool = (tool: string, input: unknown, outcome: "allowed" | "refused", reason?: string): void => {
    const summary = summarizeToolCall(tool, input, effectiveCwd);
    if (outcome === "refused") {
      permissionsRefused.push({ tool, summary, reason: reason ?? "refused" });
      return;
    }
    toolsUsed.add(tool);
    if ((tool === "Edit" || tool === "Write" || tool === "MultiEdit") && summary) {
      filesTouched.add(summary);
    }
    if (tool === "Bash" && summary && commandsRun.length < 50) {
      commandsRun.push(summary);
    }
  };

  const abortController = new AbortController();
  const timeoutMs = params.timeoutMs ?? (params.mode === "planner" ? 5 * 60_000 : 15 * 60_000);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abortController.abort();
  }, timeoutMs);
  timer.unref();

  const claudeBin = params.executable ?? parentEnv.AGY_CC_CLAUDE_BIN ?? userConfig.claudeBin;
  const model = params.model ?? (params.mode === "planner" ? userConfig.plannerModel : userConfig.coderModel);
  const effort = params.effort ?? userConfig.effort;

  let options: Options;
  if (params.mode === "planner") {
    const allowedBuiltins = staged ? [...PLANNER_TOOLS, "Skill"] : [...PLANNER_TOOLS];
    const wallRoots = [effectiveCwd, ...extraDirs];
    options = {
      cwd: effectiveCwd,
      ...(extraDirs.length > 0 ? { additionalDirectories: extraDirs } : {}),
      env: envBuild.env,
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      verbatimPrompts: true,
      skills: staged ? staged.claudeSkillSelectors : [],
      ...(staged ? { plugins: [{ type: "local", path: staged.pluginDir, skipMcpDiscovery: true }], pluginDelivery: "initialize" as const } : {}),
      // Keep Read/Glob/Grep OUT of allowedTools so Claude Code's native inside-cwd check remains active.
      tools: allowedBuiltins,
      allowedTools: staged ? [...WALL_NETWORK_TOOLS, "Skill"] : [...WALL_NETWORK_TOOLS],
      disallowedTools: refusedToolsExcept(allowedBuiltins),
      permissionMode: "dontAsk",
      hooks: {
        PreToolUse: createWallHook(wallRoots, effectiveCwd, Boolean(staged), recordTool),
      },
      systemPrompt: appendedText ? `${plannerSystemFrame(role!)}\n\n${appendedText}` : plannerSystemFrame(role!),
      settings: buildSessionSettings("planner", envBuild.env, {
        permissions: { deny: closedGitDenyRules(wallRoots) },
      }) as Options["settings"],
      settingsDelivery: "initialize",
      abortController,
    };
    void WALL_FS_TOOLS;
  } else {
    const permMode: CoderPermissionMode = params.permissionMode ?? "auto";
    const disallowed = staged ? [...REFUSED_TOOLS] : [...REFUSED_TOOLS, "Skill"];
    const observerHook: HookCallbackMatcher[] = [
      {
        hooks: [
          async (input): Promise<HookJSONOutput> => {
            const obj = input as { tool_name?: unknown; tool_input?: unknown };
            recordTool(String(obj.tool_name ?? ""), obj.tool_input, "allowed");
            return {};
          },
        ],
      },
    ];
    const permissionGate: CanUseTool = async (tool, input) => {
      const summary = summarizeToolCall(tool, input, effectiveCwd);
      permissionsRefused.push({ tool, summary, reason: HEADLESS_DENY_MESSAGE });
      return { behavior: "deny", message: HEADLESS_DENY_MESSAGE };
    };

    options = {
      cwd: effectiveCwd,
      ...(extraDirs.length > 0 ? { additionalDirectories: extraDirs } : {}),
      env: envBuild.env,
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      verbatimPrompts: true,
      skills: staged ? staged.claudeSkillSelectors : [],
      ...(staged ? { plugins: [{ type: "local", path: staged.pluginDir, skipMcpDiscovery: true }], pluginDelivery: "initialize" as const } : {}),
      allowedTools: staged ? ["Skill"] : [],
      disallowedTools: disallowed,
      permissionMode: permMode,
      ...(permMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      canUseTool: permissionGate,
      hooks: { PreToolUse: observerHook },
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: appendedText ? `${coderSystemFrame()}\n\n${appendedText}` : coderSystemFrame(),
      },
      settings: buildSessionSettings("coder", envBuild.env) as Options["settings"],
      settingsDelivery: "initialize",
      abortController,
    };
  }

  if (model) options.model = model;
  if (effort) options.effort = effort;
  if (params.resumeSessionId) options.resume = params.resumeSessionId;
  if (params.forkSession) options.forkSession = true;
  if (params.maxTurns) options.maxTurns = params.maxTurns;
  if (claudeBin) options.pathToClaudeCodeExecutable = claudeBin;

  const inbox = singleTurnPrompt(params.prompt);
  let q: Query | undefined;
  let sessionId = params.resumeSessionId ?? "";
  let resolvedModel = model ?? "";
  let initTools: string[] = [];
  let initSkills: string[] = [];
  let initPlugins: string[] = [];
  let lastAssistantText = "";
  let resultText = "";
  let ok = false;
  let errorMsg: string | undefined;
  let usage: UsageSummary = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  let usageTotal: UsageSummary | undefined;
  let rateLimit: RateLimitSummary | undefined;

  try {
    q = query({ prompt: inbox.prompt, options });
    for await (const rawMsg of q) {
      const msg = rawMsg as Raw;
      if (msg.type === "system" && msg.subtype === "init") {
        sessionId = String(msg.session_id ?? sessionId);
        resolvedModel = String(msg.model ?? resolvedModel);
        initTools = normalizeNames(msg.tools);
        initSkills = normalizeNames(msg.skills);
        initPlugins = normalizeNames(msg.plugins);
      } else if (msg.type === "assistant" && msg.parent_tool_use_id == null) {
        const content = (msg.message as Raw | undefined)?.content;
        if (Array.isArray(content)) {
          const text = content
            .filter((b) => (b as Raw | undefined)?.type === "text")
            .map((b) => String((b as Raw).text ?? ""))
            .join("");
          if (text) lastAssistantText = text;
        }
      } else if (msg.type === "rate_limit_event") {
        rateLimit = parseRateLimit(msg);
      } else if (msg.type === "result") {
        ok = msg.subtype === "success" && msg.is_error !== true;
        resultText = typeof msg.result === "string" ? msg.result : "";
        usage = usageOf(msg.usage as RawUsage | undefined);
        usageTotal = usageTotalOf(msg.modelUsage);
        if (!ok) {
          const errors = Array.isArray(msg.errors) ? msg.errors.map(String) : [];
          errorMsg = [resultText, ...errors].filter(Boolean).join("; ") || String(msg.subtype ?? "error");
        }
        inbox.close();
        break;
      }
    }
  } catch (err) {
    ok = false;
    errorMsg = timedOut
      ? `Claude task timed out after ${Math.round(timeoutMs / 1000)}s.`
      : err instanceof Error
        ? err.message
        : String(err);
  } finally {
    clearTimeout(timer);
    inbox.close();
    q?.close();
  }

  let worktreeSummary: WorktreeSummary | undefined;
  if (worktreeInfo) {
    try {
      const inspected = inspectWorktree(worktreeInfo);
      if (!inspected.hasChanges && !params.keepWorktree) {
        const removed = removeWorktree(worktreeInfo.worktreePath, params.dataDir, { deleteBranch: true });
        worktreeSummary = { ...inspected, removed };
      } else {
        worktreeSummary = inspected;
      }
    } catch (err) {
      worktreeSummary = {
        ...worktreeInfo,
        headCommit: worktreeInfo.baseCommit,
        commitsAhead: [],
        statusShort: "",
        diffStat: `Failed to inspect worktree: ${err instanceof Error ? err.message : String(err)}`,
        hasChanges: false,
        removed: false,
      };
    }
  }

  return {
    ok,
    mode: params.mode,
    ...(role ? { role } : {}),
    session_id: sessionId,
    model: resolvedModel,
    auth_mode_used: envBuild.authModeUsed,
    duration_ms: Date.now() - startedAt,
    output: (ok ? resultText || lastAssistantText : lastAssistantText || resultText).trim(),
    ...(errorMsg ? { error: errorMsg } : {}),
    usage,
    ...(usageTotal ? { usage_total: usageTotal } : {}),
    ...(rateLimit ? { rate_limit: rateLimit } : {}),
    project_instructions_loaded: instructions.filesLoaded,
    skills_forwarded: staged?.skillNames ?? [],
    init_tools: initTools,
    init_skills: initSkills,
    init_plugins: initPlugins,
    tools_used: [...toolsUsed].sort(),
    files_touched: [...filesTouched].sort(),
    commands_run: commandsRun,
    permissions_refused: permissionsRefused,
    ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
  };
}
