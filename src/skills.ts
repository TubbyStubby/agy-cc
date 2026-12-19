/**
 * Discovers Antigravity skills across workspace, global, plugin, and built-in roots,
 * and stages requested skills into an isolated temporary Claude Code plugin directory
 * so Claude loads ONLY the skills Antigravity passes — never ~/.claude or .claude skills.
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type DiscoveredSkill = {
  /** Directory name of the skill folder. */
  dirName: string;
  /** Frontmatter `name` (defaults to `dirName`). */
  name: string;
  /** Frontmatter `description`. */
  description: string;
  /** Absolute path to the skill directory containing SKILL.md. */
  dirPath: string;
  /** Absolute path to SKILL.md. */
  skillFile: string;
  /** Discovery source label (for diagnostics/listing). */
  source: string;
};

export type StagedSkills = {
  pluginDir: string;
  skillNames: string[];
  claudeSkillSelectors: string[];
  promptAppendix: string;
  resolvedSkills: DiscoveredSkill[];
};

const MAX_COPY_FILE_BYTES = 2 * 1024 * 1024;
const SKIP_DIR_NAMES = new Set([".git", "node_modules"]);
const WORKSPACE_DOT_DIRS = [".agents", ".agent", "_agents", "_agent"] as const;

/** Parses simple YAML frontmatter (`name`, `description`) from a SKILL.md file. */
export function parseSkillFrontmatter(content: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) return {};
  const lines = match[1]!.split(/\r?\n/);
  const result: { name?: string; description?: string } = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const kv = /^(name|description):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1] as "name" | "description";
    let value = kv[2]!.trim();

    if (value === ">" || value === "|-" || value === ">-" || value === "|") {
      const folded: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!;
        if (/^\s+/.test(next)) {
          folded.push(next.trim());
          i = j;
        } else if (next.trim() === "") {
          folded.push("");
          i = j;
        } else {
          break;
        }
      }
      value = folded.join(value.startsWith("|") ? "\n" : " ").replace(/\s+/g, " ").trim();
    } else if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1).trim();
    }

    if (value) result[key] = value;
  }

  return result;
}

function safeListDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function readSkillFromDir(dirPath: string, source: string): DiscoveredSkill | null {
  const skillFile = join(dirPath, "SKILL.md");
  try {
    if (!statSync(skillFile).isFile()) return null;
  } catch {
    return null;
  }
  let frontmatter: { name?: string; description?: string } = {};
  try {
    frontmatter = parseSkillFrontmatter(readFileSync(skillFile, "utf8"));
  } catch {
    return null;
  }
  const dirName = basename(dirPath);
  const name = frontmatter.name?.trim() || dirName;
  const description = frontmatter.description?.trim() || "";
  return { dirName, name, description, dirPath: resolve(dirPath), skillFile: resolve(skillFile), source };
}

function scanSkillsRoot(rootDir: string, source: string, out: DiscoveredSkill[]): void {
  for (const child of safeListDirs(rootDir)) {
    const skill = readSkillFromDir(join(rootDir, child), source);
    if (skill) out.push(skill);
  }
}

function scanPluginsSkills(pluginsDir: string, sourcePrefix: string, out: DiscoveredSkill[]): void {
  for (const pluginName of safeListDirs(pluginsDir)) {
    const skillsDir = join(pluginsDir, pluginName, "skills");
    scanSkillsRoot(skillsDir, `${sourcePrefix}:${pluginName}`, out);
  }
}

function ancestorDirsToRepoRoot(startCwd: string): string[] {
  const dirs: string[] = [];
  let cur = resolve(startCwd);
  for (;;) {
    dirs.push(cur);
    if (existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

/**
 * Discovers Antigravity skills in precedence order:
 * 1. Workspace dot-dirs (.agents, .agent, _agents, _agent) walking up to repo root
 * 2. Workspace plugins (.agents/plugins/<plugin>/skills)
 * 3. Global user skills (~/.gemini/config/skills, ~/.agents/skills)
 * 4. Global installed plugins (~/.gemini/config/plugins/<plugin>/skills)
 * 5. Antigravity built-in skills (~/.gemini/antigravity/builtin/skills)
 */
export function discoverAntigravitySkills(cwd: string, home: string = homedir()): DiscoveredSkill[] {
  const found: DiscoveredSkill[] = [];
  const seenPrimaryNames = new Set<string>();

  const pushUnique = (candidates: DiscoveredSkill[]): void => {
    for (const s of candidates) {
      if (seenPrimaryNames.has(s.name)) continue;
      seenPrimaryNames.add(s.name);
      found.push(s);
    }
  };

  for (const dir of ancestorDirsToRepoRoot(cwd)) {
    const batch: DiscoveredSkill[] = [];
    for (const dot of WORKSPACE_DOT_DIRS) {
      scanSkillsRoot(join(dir, dot, "skills"), `workspace:${dot}`, batch);
    }
    for (const dot of WORKSPACE_DOT_DIRS) {
      scanPluginsSkills(join(dir, dot, "plugins"), `workspace-plugin:${dot}`, batch);
    }
    pushUnique(batch);
  }

  const globalBatch: DiscoveredSkill[] = [];
  scanSkillsRoot(join(home, ".gemini", "config", "skills"), "global:config", globalBatch);
  scanSkillsRoot(join(home, ".agents", "skills"), "global:agents", globalBatch);
  scanPluginsSkills(join(home, ".gemini", "config", "plugins"), "global-plugin", globalBatch);
  scanSkillsRoot(join(home, ".gemini", "antigravity", "builtin", "skills"), "builtin", globalBatch);
  pushUnique(globalBatch);

  return found;
}

function isInsideRoot(target: string, rootReal: string): boolean {
  const rel = relative(rootReal, target);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

function copySkillDirSafe(srcRoot: string, destRoot: string): void {
  const srcRootReal = realpathSync(srcRoot);
  mkdirSync(destRoot, { recursive: true });

  const walk = (srcDir: string, destDir: string): void => {
    mkdirSync(destDir, { recursive: true });
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      const srcPath = join(srcDir, entry.name);
      const destPath = join(destDir, entry.name);

      let lst;
      try {
        lst = lstatSync(srcPath);
      } catch {
        continue;
      }

      if (lst.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = realpathSync(srcPath);
        } catch {
          continue;
        }
        if (!isInsideRoot(targetReal, srcRootReal)) continue;
        const st = statSync(targetReal);
        if (st.isDirectory()) {
          walk(targetReal, destPath);
        } else if (st.isFile() && st.size <= MAX_COPY_FILE_BYTES) {
          copyFileSync(targetReal, destPath);
        }
        continue;
      }

      if (lst.isDirectory()) {
        walk(srcPath, destPath);
      } else if (lst.isFile() && lst.size <= MAX_COPY_FILE_BYTES) {
        copyFileSync(srcPath, destPath);
      }
    }
  };

  walk(srcRoot, destRoot);
}

function sanitizeSkillDirName(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "skill";
}

function resolveExplicitSkillPath(entry: string, cwd: string): DiscoveredSkill | null {
  const looksLikePath = entry.includes("/") || entry.includes(sep) || entry.startsWith(".") || entry.startsWith("~");
  if (!looksLikePath) return null;
  const resolvedPath = entry.startsWith("~/")
    ? resolve(homedir(), entry.slice(2))
    : isAbsolute(entry)
      ? resolve(entry)
      : resolve(cwd, entry);
  const dirPath = basename(resolvedPath) === "SKILL.md" ? dirname(resolvedPath) : resolvedPath;
  return readSkillFromDir(dirPath, "path");
}

/**
 * Stages the requested Antigravity skills into `<stageRootDir>/plugin/` as an isolated
 * local Claude Code plugin (`.claude-plugin/plugin.json` + `skills/<name>/...`).
 */
export function stageSkillsForClaude(
  requested: readonly string[],
  cwd: string,
  stageRootDir: string,
  home: string = homedir(),
): StagedSkills {
  const discovered = discoverAntigravitySkills(cwd, home);
  const byName = new Map<string, DiscoveredSkill>();
  const byDirName = new Map<string, DiscoveredSkill>();
  for (const s of discovered) {
    if (!byName.has(s.name)) byName.set(s.name, s);
    if (!byDirName.has(s.dirName)) byDirName.set(s.dirName, s);
  }

  const resolved: DiscoveredSkill[] = [];
  const seenDirs = new Set<string>();
  const missing: string[] = [];

  for (const rawItem of requested) {
    const item = rawItem.trim();
    if (!item) continue;
    const match = resolveExplicitSkillPath(item, cwd) ?? byName.get(item) ?? byDirName.get(item);
    if (!match) {
      missing.push(item);
      continue;
    }
    if (seenDirs.has(match.dirPath)) continue;
    seenDirs.add(match.dirPath);
    resolved.push(match);
  }

  if (missing.length > 0) {
    const available = discovered.map((s) => s.name).sort().join(", ") || "(none found)";
    throw new Error(`Unknown Antigravity skill(s): ${missing.join(", ")}. Available skills: ${available}`);
  }

  const pluginDir = join(stageRootDir, "plugin");
  rmSync(pluginDir, { recursive: true, force: true });
  mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true });
  mkdirSync(join(pluginDir, "skills"), { recursive: true });

  writeFileSync(
    join(pluginDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "agy", version: "1.0.0", description: "Forwarded Antigravity skills" }, null, 2),
  );

  const skillNames: string[] = [];
  const selectorSet = new Set<string>();
  const appendixLines: string[] = [
    "## Forwarded Antigravity Skills",
    "Only the following Antigravity skills are enabled for this session. Invoke them with the Skill tool or read their staged SKILL.md directly if needed:",
  ];

  for (const skill of resolved) {
    const folderName = sanitizeSkillDirName(skill.dirName || skill.name);
    const destSkillDir = join(pluginDir, "skills", folderName);
    copySkillDirSafe(skill.dirPath, destSkillDir);
    const stagedSkillFile = join(destSkillDir, "SKILL.md");

    // Ensure frontmatter exists so Claude Code accepts the skill cleanly.
    const rawSkill = readFileSync(stagedSkillFile, "utf8");
    if (!/^---\r?\n[\s\S]*?\r?\n---/.test(rawSkill)) {
      const desc = skill.description || `Forwarded Antigravity skill ${skill.name}`;
      writeFileSync(stagedSkillFile, `---\nname: ${skill.name}\ndescription: ${JSON.stringify(desc)}\n---\n\n${rawSkill}`);
    }

    skillNames.push(skill.name);
    selectorSet.add(skill.name);
    selectorSet.add(`agy:${skill.name}`);
    selectorSet.add(folderName);
    selectorSet.add(`agy:${folderName}`);
    appendixLines.push(
      `- **${skill.name}** (${stagedSkillFile})${skill.description ? `: ${skill.description}` : ""}`,
    );
  }

  return {
    pluginDir,
    skillNames,
    claudeSkillSelectors: [...selectorSet],
    promptAppendix: appendixLines.join("\n"),
    resolvedSkills: resolved,
  };
}

/** Best-effort pruning of staged skill session directories older than `maxAgeMs`. */
export function pruneOldStagedSessions(sessionsDir: string, maxAgeMs: number = 24 * 60 * 60 * 1000): void {
  let entries: string[];
  try {
    entries = readdirSync(sessionsDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of entries) {
    const p = join(sessionsDir, name);
    try {
      const st = statSync(p);
      if (st.isDirectory() && st.mtimeMs < cutoff) {
        rmSync(p, { recursive: true, force: true });
      }
    } catch {
      // ignore transient errors
    }
  }
}
