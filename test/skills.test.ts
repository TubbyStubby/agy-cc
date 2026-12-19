import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { discoverAntigravitySkills, parseSkillFrontmatter, stageSkillsForClaude } from "../src/skills.ts";

const temps: string[] = [];
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-cc-skills-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("parseSkillFrontmatter", () => {
  test("parses quoted and folded descriptions", () => {
    const parsed = parseSkillFrontmatter(
      "---\nname: my-skill\ndescription: >-\n  First line\n  second line.\n---\n# Body\n",
    );
    expect(parsed.name).toBe("my-skill");
    expect(parsed.description).toBe("First line second line.");
  });
});

describe("discoverAntigravitySkills & stageSkillsForClaude", () => {
  test("discovers skills across workspace and global roots with workspace precedence", () => {
    const base = makeTemp();
    const home = join(base, "home");
    const repo = join(base, "repo");

    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".agents", "skills", "shared-skill"), { recursive: true });
    writeFileSync(
      join(repo, ".agents", "skills", "shared-skill", "SKILL.md"),
      "---\nname: shared-skill\ndescription: workspace version\n---\nWorkspace body\n",
    );
    writeFileSync(join(repo, ".agents", "skills", "shared-skill", "helper.txt"), "helper-content");

    mkdirSync(join(home, ".gemini", "config", "skills", "shared-skill"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "config", "skills", "shared-skill", "SKILL.md"),
      "---\nname: shared-skill\ndescription: global version\n---\nGlobal body\n",
    );

    mkdirSync(join(home, ".gemini", "config", "plugins", "demo", "skills", "plugin-skill"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "config", "plugins", "demo", "skills", "plugin-skill", "SKILL.md"),
      "---\nname: plugin-skill\ndescription: from plugin\n---\nPlugin body\n",
    );

    const discovered = discoverAntigravitySkills(repo, home);
    const shared = discovered.find((s) => s.name === "shared-skill");
    const fromPlugin = discovered.find((s) => s.name === "plugin-skill");
    expect(shared?.description).toBe("workspace version");
    expect(fromPlugin?.source).toBe("global-plugin:demo");

    const stageRoot = join(base, "stage");
    const staged = stageSkillsForClaude(["shared-skill", "plugin-skill"], repo, stageRoot, home);
    expect(existsSync(join(staged.pluginDir, ".claude-plugin", "plugin.json"))).toBe(true);
    expect(readFileSync(join(staged.pluginDir, "skills", "shared-skill", "helper.txt"), "utf8")).toBe("helper-content");
    expect(staged.claudeSkillSelectors).toContain("agy:shared-skill");
    expect(staged.promptAppendix).toContain("shared-skill");
    expect(staged.promptAppendix).toContain("plugin-skill");
  });

  test("throws helpful error on unknown skill name", () => {
    const base = makeTemp();
    mkdirSync(join(base, "repo", ".git"), { recursive: true });
    expect(() => stageSkillsForClaude(["does-not-exist"], join(base, "repo"), join(base, "stage"), join(base, "home"))).toThrow(
      /Unknown Antigravity skill/,
    );
  });
});
