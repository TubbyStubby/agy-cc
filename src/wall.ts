/**
 * Read-only filesystem wall (plus network tools) for Planner / Reviewer sessions.
 */
import type { HookCallbackMatcher, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const WALL_FS_TOOLS = ["Read", "Glob", "Grep"] as const;
export const WALL_NETWORK_TOOLS = ["WebSearch", "WebFetch"] as const;

const FS_TOOL_SET = new Set<string>(WALL_FS_TOOLS);
const NETWORK_TOOL_SET = new Set<string>(WALL_NETWORK_TOOLS);
const WILD_RE = /[*?[\]{}]/;

/**
 * Resolves the deepest existing ancestor of `path` with symlinks followed, then
 * re-attaches any non-existent trailing segments.
 */
export function real(path: string): string {
  const parts = resolve(path).split(sep);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(parts.join(sep) || sep), ...rest);
    } catch {
      if (parts.length <= 1) return join(sep, ...rest);
      rest.unshift(parts.pop()!);
    }
  }
}

function isWithin(rel: string): boolean {
  return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

function hasGitSegment(parts: string[]): boolean {
  return parts.includes(".git");
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/**
 * Returns a denial reason if `path` falls outside `roots` (after following symlinks),
 * starts with `~`, or enters a `.git` directory; otherwise returns undefined.
 */
export function pathDecision(path: string, roots: readonly string[], baseCwd: string): string | undefined {
  if (path.startsWith("~")) {
    return `${path} starts with ~: provide a path inside the allowed workspace directories.`;
  }
  const written = isAbsolute(path) ? resolve(path) : resolve(baseCwd, path);
  const targetReal = real(written);
  const rootReals = roots.map((r) => real(r));

  if (!rootReals.some((top) => isWithin(relative(top, targetReal)))) {
    return `${path} is outside the allowed workspace directories once symlinks are resolved.`;
  }

  for (let i = 0; i < roots.length; i++) {
    const root = roots[i]!;
    const top = rootReals[i]!;
    const relReal = relative(top, targetReal);
    const relNamed = relative(resolve(root), written);
    for (const parts of [isWithin(relReal) ? relReal.split(sep) : [], isWithin(relNamed) ? relNamed.split(sep) : []]) {
      if (parts.length > 0 && hasGitSegment(parts)) {
        return `${path} is inside a .git directory, which is closed to read-only review sessions.`;
      }
    }
  }

  return undefined;
}

/**
 * Validates Glob `pattern` or Grep `glob` strings that are absolute or contain `..`.
 */
export function patternDecision(pattern: string, roots: readonly string[], baseCwd: string): string | undefined {
  const parts = pattern.split("/");
  if (!isAbsolute(pattern) && !parts.includes("..")) return undefined;
  const firstWild = parts.findIndex((p) => WILD_RE.test(p));
  if (firstWild >= 0 && parts.slice(firstWild).includes("..")) {
    return `The pattern ${pattern} climbs out with .. after a wildcard, which cannot be safely verified.`;
  }
  const fixed = firstWild < 0 ? parts : parts.slice(0, firstWild);
  const prefix = fixed.join("/") || (isAbsolute(pattern) ? "/" : ".");
  return pathDecision(prefix, roots, baseCwd);
}

/**
 * Evaluates a single tool call against the planner/reviewer wall.
 * Returns a denial message string if refused, or undefined if allowed.
 */
export function wallDecision(
  tool: string,
  input: unknown,
  roots: readonly string[],
  baseCwd: string,
  allowSkillTool: boolean,
): string | undefined {
  if (NETWORK_TOOL_SET.has(tool)) return undefined;
  if (allowSkillTool && tool === "Skill") return undefined;
  if (!FS_TOOL_SET.has(tool)) {
    return `Tool ${tool || "(unknown)"} is not allowed in read-only planner/reviewer mode.`;
  }

  const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const isBadField = (field: string): boolean => field in obj && obj[field] !== undefined && typeof obj[field] !== "string";

  if (tool === "Read") {
    const file = nonEmptyString(obj.file_path);
    if (!file) return "Read requires a non-empty file_path inside the allowed workspace directories.";
    const why = pathDecision(file, roots, baseCwd);
    if (why) return why;
    const targetReal = real(isAbsolute(file) ? file : resolve(baseCwd, file));
    try {
      const st = statSync(targetReal);
      if (!st.isFile()) return "Read is only allowed on regular files (not directories, FIFOs, or devices).";
    } catch {
      // Missing files are left for Read to report naturally.
      return undefined;
    }
    return undefined;
  }

  if (isBadField("path") || isBadField("pattern") || isBadField("glob")) {
    return `Invalid argument types passed to ${tool}.`;
  }

  const folder = nonEmptyString(obj.path);
  const why = pathDecision(folder ?? ".", roots, baseCwd);
  if (why) return why;
  const searchBase = folder ? (isAbsolute(folder) ? resolve(folder) : resolve(baseCwd, folder)) : baseCwd;
  const pattern = tool === "Glob" ? nonEmptyString(obj.pattern) : nonEmptyString(obj.glob);
  return pattern ? patternDecision(pattern, roots, searchBase) : undefined;
}

/**
 * Generates Read deny rules so Claude Code's Glob and Grep omit `.git` contents automatically.
 */
export function closedGitDenyRules(roots: readonly string[]): string[] {
  return roots.flatMap((root) => {
    const top = real(root).replace(/\/+$/, "");
    return [`Read(/${top}/.git/**)`, `Read(/${top}/**/.git/**)`];
  });
}

function deny(reason: string): HookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

/**
 * Builds a PreToolUse hook enforcing the read-only + network wall with fail-closed behavior.
 */
export function createWallHook(
  roots: readonly string[],
  baseCwd: string,
  allowSkillTool: boolean,
  onToolCall?: (tool: string, input: unknown, outcome: "allowed" | "refused", reason?: string) => void,
): HookCallbackMatcher[] {
  return [
    {
      onFailure: "block",
      hooks: [
        async (input): Promise<HookJSONOutput> => {
          const obj = input as { tool_name?: unknown; tool_input?: unknown };
          const tool = String(obj.tool_name ?? "");
          const why = wallDecision(tool, obj.tool_input, roots, baseCwd, allowSkillTool);
          if (why) {
            onToolCall?.(tool, obj.tool_input, "refused", why);
            return deny(why);
          }
          onToolCall?.(tool, obj.tool_input, "allowed");
          return {};
        },
      ],
    },
  ];
}
