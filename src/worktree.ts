/**
 * Optional isolated git worktree lifecycle for parallel or non-destructive coding tasks.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

export type WorktreeInfo = {
  id: string;
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  createdAt: string;
};

export type WorktreeSummary = WorktreeInfo & {
  headCommit: string;
  commitsAhead: string[];
  statusShort: string;
  diffStat: string;
  hasChanges: boolean;
  removed: boolean;
};

const META_FILE = ".agy-cc-worktree.json";

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
  };
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["--no-pager", ...args], {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "task";
}

function worktreesRoot(dataDir: string): string {
  return join(dataDir, "worktrees");
}

/**
 * Creates a new isolated git worktree + branch under `<dataDir>/worktrees/` from `HEAD`.
 */
export function prepareWorktree(repoDir: string, dataDir: string, label?: string): WorktreeInfo {
  const repoRoot = runGit(resolve(repoDir), ["rev-parse", "--show-toplevel"]);
  let baseCommit: string;
  try {
    baseCommit = runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    throw new Error(`Cannot create a git worktree for ${repoRoot}: repository has no HEAD commit yet.`);
  }

  const id = randomBytes(4).toString("hex");
  const repoSlug = slugify(basename(repoRoot));
  const taskSlug = slugify(label ?? "task");
  const branch = `agy-cc/${taskSlug}-${id}`;
  const root = worktreesRoot(dataDir);
  mkdirSync(root, { recursive: true });
  const worktreePath = join(root, `${repoSlug}-${id}`);

  runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);

  const info: WorktreeInfo = {
    id,
    repoRoot,
    worktreePath,
    branch,
    baseCommit,
    createdAt: new Date().toISOString(),
  };
  writeFileSync(join(worktreePath, META_FILE), JSON.stringify(info, null, 2));
  return info;
}

/**
 * Reads git status, diff stat, and commits ahead of `baseCommit` inside a managed worktree.
 */
export function inspectWorktree(wt: WorktreeInfo): WorktreeSummary {
  const headCommit = runGit(wt.worktreePath, ["rev-parse", "HEAD"]);
  const commitsRaw = runGit(wt.worktreePath, ["log", "--oneline", `${wt.baseCommit}..HEAD`]);
  const commitsAhead = commitsRaw ? commitsRaw.split("\n").filter(Boolean) : [];
  const rawStatus = runGit(wt.worktreePath, ["status", "--porcelain"]);
  const statusLines = rawStatus
    .split("\n")
    .filter((line) => line && !line.endsWith(` ${META_FILE}`) && line !== `?? ${META_FILE}`);
  const statusShort = statusLines.join("\n");
  const diffStat = runGit(wt.worktreePath, ["diff", "--stat", wt.baseCommit]);
  const hasChanges = commitsAhead.length > 0 || statusLines.length > 0;

  return {
    ...wt,
    headCommit,
    commitsAhead,
    statusShort,
    diffStat,
    hasChanges,
    removed: false,
  };
}

/**
 * Lists all managed worktrees stored under `<dataDir>/worktrees/`.
 */
export function listWorktrees(dataDir: string): Array<WorktreeInfo & { exists: boolean }> {
  const root = worktreesRoot(dataDir);
  if (!existsSync(root)) return [];
  const out: Array<WorktreeInfo & { exists: boolean }> = [];
  for (const name of readdirSync(root).sort()) {
    const wtPath = join(root, name);
    const metaPath = join(wtPath, META_FILE);
    if (!existsSync(metaPath)) continue;
    try {
      const info = JSON.parse(readFileSync(metaPath, "utf8")) as WorktreeInfo;
      out.push({ ...info, worktreePath: wtPath, exists: true });
    } catch {
      // ignore corrupted metadata
    }
  }
  return out;
}

/**
 * Safely removes a managed worktree under `<dataDir>/worktrees/`.
 * Refuses to delete paths outside `<dataDir>/worktrees/`.
 */
export function removeWorktree(worktreePath: string, dataDir: string, options?: { deleteBranch?: boolean }): boolean {
  const root = resolve(worktreesRoot(dataDir));
  const target = resolve(worktreePath);
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing to remove worktree outside ${root}: ${target}`);
  }
  if (!existsSync(target)) return false;

  let info: WorktreeInfo | undefined;
  const metaPath = join(target, META_FILE);
  if (existsSync(metaPath)) {
    try {
      info = JSON.parse(readFileSync(metaPath, "utf8")) as WorktreeInfo;
    } catch {
      // ignore
    }
  }

  rmSync(metaPath, { force: true });

  if (info?.repoRoot && existsSync(info.repoRoot)) {
    try {
      runGit(info.repoRoot, ["worktree", "remove", "--force", target]);
    } catch {
      rmSync(target, { recursive: true, force: true });
      try {
        runGit(info.repoRoot, ["worktree", "prune"]);
      } catch {
        // ignore
      }
    }
    if (options?.deleteBranch && info.branch) {
      try {
        runGit(info.repoRoot, ["branch", "-D", info.branch]);
      } catch {
        // ignore if branch already gone or checked out
      }
    }
  } else {
    rmSync(target, { recursive: true, force: true });
  }

  return true;
}
