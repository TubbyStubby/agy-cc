import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { closedGitDenyRules, wallDecision } from "../src/wall.ts";

const temps: string[] = [];
function makeOrg() {
  const base = mkdtempSync(join(tmpdir(), "agy-cc-wall-"));
  temps.push(base);
  const root = join(base, "repo");
  const outside = join(base, "outside");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(root, "src", "index.ts"), "export const ok = true;\n");
  writeFileSync(join(root, ".git", "config"), "[core]\n");
  writeFileSync(join(outside, "secret.txt"), "top-secret\n");
  symlinkSync(join(outside, "secret.txt"), join(root, "leak.txt"));
  return { base, root, outside };
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("wallDecision", () => {
  test("allows WebSearch, WebFetch, and Skill only when enabled", () => {
    const o = makeOrg();
    expect(wallDecision("WebSearch", { query: "vitest" }, [o.root], o.root, false)).toBeUndefined();
    expect(wallDecision("WebFetch", { url: "https://example.com" }, [o.root], o.root, false)).toBeUndefined();
    expect(wallDecision("Skill", { skill: "demo" }, [o.root], o.root, false)).toMatch(/not allowed/);
    expect(wallDecision("Skill", { skill: "demo" }, [o.root], o.root, true)).toBeUndefined();
  });

  test("refuses mutating tools and non-regular files (FIFOs)", () => {
    const o = makeOrg();
    expect(wallDecision("Bash", { command: "ls" }, [o.root], o.root, false)).toMatch(/not allowed/);
    expect(wallDecision("Edit", { file_path: "src/index.ts" }, [o.root], o.root, false)).toMatch(/not allowed/);
    execSync(`mkfifo ${join(o.root, "pipe")}`);
    expect(wallDecision("Read", { file_path: "pipe" }, [o.root], o.root, false)).toMatch(/regular files/);
  });

  test("allows inside reads and blocks outside paths, symlink escapes, and .git", () => {
    const o = makeOrg();
    expect(wallDecision("Read", { file_path: "src/index.ts" }, [o.root], o.root, false)).toBeUndefined();
    expect(wallDecision("Read", { file_path: join(o.outside, "secret.txt") }, [o.root], o.root, false)).toMatch(/outside/);
    expect(wallDecision("Read", { file_path: join(o.root, "leak.txt") }, [o.root], o.root, false)).toMatch(/outside/);
    expect(wallDecision("Read", { file_path: join(o.root, ".git", "config") }, [o.root], o.root, false)).toMatch(/\.git/);
    expect(wallDecision("Glob", { pattern: "../**/*.txt" }, [o.root], o.root, false)).toMatch(/outside/);
    expect(wallDecision("Glob", { pattern: "src/*/../../outside/*.txt" }, [o.root], o.root, false)).toMatch(/climbs out/);
    expect(wallDecision("Grep", { pattern: "ok", path: "src" }, [o.root], o.root, false)).toBeUndefined();
  });

  test("closedGitDenyRules emits root and nested .git deny rules", () => {
    const o = makeOrg();
    const rules = closedGitDenyRules([o.root]);
    expect(rules.some((r) => r.includes("/.git/**"))).toBe(true);
    expect(rules.some((r) => r.includes("/**/.git/**"))).toBe(true);
  });
});
