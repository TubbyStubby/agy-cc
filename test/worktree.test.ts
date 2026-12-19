import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { inspectWorktree, listWorktrees, prepareWorktree, removeWorktree } from "../src/worktree.ts";

const temps: string[] = [];
function makeRepo() {
  const base = mkdtempSync(join(tmpdir(), "agy-cc-wt-"));
  temps.push(base);
  const repo = join(base, "repo");
  const dataDir = join(base, "data");
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  writeFileSync(join(repo, "app.txt"), "initial\n");
  execFileSync("git", ["-C", repo, "add", "app.txt"]);
  execFileSync("git", ["-C", repo, "commit", "-m", "init"], { stdio: "ignore" });
  return { repo, dataDir };
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("git worktree lifecycle", () => {
  test("creates isolated worktree, tracks edits without touching main, lists, and removes", () => {
    const { repo, dataDir } = makeRepo();
    const wt = prepareWorktree(repo, dataDir, "refactor auth");
    expect(existsSync(wt.worktreePath)).toBe(true);
    expect(wt.branch).toMatch(/^agy-cc\/refactor-auth-/);

    writeFileSync(join(wt.worktreePath, "app.txt"), "changed-in-wt\n");
    execFileSync("git", ["-C", wt.worktreePath, "add", "app.txt"]);
    execFileSync("git", ["-C", wt.worktreePath, "commit", "-m", "wt change"], { stdio: "ignore" });

    // Main working tree stays untouched.
    expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe("initial\n");

    const summary = inspectWorktree(wt);
    expect(summary.hasChanges).toBe(true);
    expect(summary.commitsAhead).toHaveLength(1);
    expect(summary.diffStat).toContain("app.txt");

    expect(listWorktrees(dataDir)).toHaveLength(1);
    expect(removeWorktree(wt.worktreePath, dataDir, { deleteBranch: true })).toBe(true);
    expect(existsSync(wt.worktreePath)).toBe(false);
    expect(listWorktrees(dataDir)).toHaveLength(0);
  });
});
