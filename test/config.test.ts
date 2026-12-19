import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  buildClaudeEnv,
  buildSessionSettings,
  OFF_PLUGINS,
  readTopProjectInstructions,
  resolveDataDir,
} from "../src/config.ts";

const temps: string[] = [];
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-cc-config-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("buildClaudeEnv", () => {
  test("subscription mode strips ANTHROPIC_API_KEY and OTEL telemetry vars", () => {
    const res = buildClaudeEnv({
      authMode: "subscription",
      parentEnv: {
        HOME: "/tmp/home",
        PATH: "/usr/bin:/bin",
        ANTHROPIC_API_KEY: "test-key-should-not-leak",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-val",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
        CLAUDE_CODE_ENABLE_TELEMETRY: "1",
        HTTPS_PROXY: "http://127.0.0.1:8080",
        UNRELATED_SECRET: "nope",
      },
    });

    expect(res.authModeUsed).toBe("subscription");
    expect(res.oauthTokenPresent).toBe(true);
    expect(res.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(res.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("oauth-token-val");
    expect(res.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
    expect(res.env.CLAUDE_CODE_ENABLE_TELEMETRY).toBeUndefined();
    expect(res.env.UNRELATED_SECRET).toBeUndefined();
    expect(res.env.HTTPS_PROXY).toBe("http://127.0.0.1:8080");
    expect(res.env.CLAUDE_CODE_DISABLE_BUNDLED_SKILLS).toBe("1");
    expect(res.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(res.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
  });

  test("api_key mode sets ANTHROPIC_API_KEY and strips CLAUDE_CODE_OAUTH_TOKEN", () => {
    const res = buildClaudeEnv({
      authMode: "api_key",
      parentEnv: {
        HOME: "/tmp/home",
        PATH: "/usr/bin:/bin",
        AGY_CC_API_KEY: "test-agy-key",
        ANTHROPIC_API_KEY: "test-fallback-key",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-should-drop",
      },
    });

    expect(res.authModeUsed).toBe("api_key");
    expect(res.apiKeySource).toBe("AGY_CC_API_KEY");
    expect(res.oauthTokenPresent).toBe(false);
    expect(res.env.ANTHROPIC_API_KEY).toBe("test-agy-key");
    expect(res.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  test("api_key mode throws clearly when no API key is configured", () => {
    expect(() =>
      buildClaudeEnv({
        authMode: "api_key",
        parentEnv: { HOME: "/tmp/home", PATH: "/usr/bin" },
      }),
    ).toThrow(/auth_mode='api_key'/);
  });

  test("auto mode picks API key if present, otherwise subscription", () => {
    const withKey = buildClaudeEnv({
      authMode: "auto",
      parentEnv: { HOME: "/tmp/home", PATH: "/usr/bin" },
      userConfig: { apiKey: "cfg-key" },
    });
    expect(withKey.authModeUsed).toBe("api_key");
    expect(withKey.apiKeySource).toBe("config.json");

    const withoutKey = buildClaudeEnv({
      authMode: "auto",
      parentEnv: { HOME: "/tmp/home", PATH: "/usr/bin" },
    });
    expect(withoutKey.authModeUsed).toBe("subscription");
  });

  test("passEnv forwards validated names from AGY_CC_PASS_ENV and userConfig", () => {
    const res = buildClaudeEnv({
      parentEnv: {
        HOME: "/tmp/home",
        PATH: "/usr/bin",
        AGY_CC_PASS_ENV: "CUSTOM_ONE, bad-name",
        CUSTOM_ONE: "v1",
        CUSTOM_TWO: "v2",
      },
      userConfig: { passEnv: ["CUSTOM_TWO"] },
    });

    expect(res.env.CUSTOM_ONE).toBe("v1");
    expect(res.env.CUSTOM_TWO).toBe("v2");
  });
});

describe("buildSessionSettings", () => {
  test("disables auto features and builtin plugins; enables skipWebFetchPreflight with proxy", () => {
    const settings = buildSessionSettings("planner", { HTTPS_PROXY: "http://proxy:8080" });
    expect(settings.autoCompactEnabled).toBe(false);
    expect(settings.idleCompaction).toBe(false);
    expect(settings.autoMemoryEnabled).toBe(false);
    expect(settings.includeGitInstructions).toBe(false);
    expect(settings.skipWebFetchPreflight).toBe(true);
    const plugins = settings.enabledPlugins as Record<string, boolean>;
    for (const p of OFF_PLUGINS) {
      expect(plugins[`${p}@builtin`]).toBe(false);
    }

    const coderSettings = buildSessionSettings("coder", {});
    expect(coderSettings.includeGitInstructions).toBe(true);
    expect(coderSettings.skipWebFetchPreflight).toBeUndefined();
  });
});

describe("resolveDataDir", () => {
  test("falls back when placeholder is unexpanded", () => {
    expect(resolveDataDir("${PLUGIN_DATA}", {}, "/home/u")).toBe("/home/u/.cache/agy-cc");
    expect(resolveDataDir("${PLUGIN_DATA}", { AGY_CC_DATA_DIR: "/tmp/custom" }, "/home/u")).toBe("/tmp/custom");
    expect(resolveDataDir("/var/agy-cc", {}, "/home/u")).toBe("/var/agy-cc");
  });
});

describe("readTopProjectInstructions", () => {
  test("reads regular CLAUDE.md and AGENTS.md, skips symlinks and FIFOs, caps bytes", () => {
    const dir = makeTemp();
    const outside = makeTemp();
    writeFileSync(join(outside, "secret.md"), "SECRET");
    writeFileSync(join(dir, "CLAUDE.md"), "Claude instructions");
    symlinkSync(join(outside, "secret.md"), join(dir, "AGENTS.md"));

    const res = readTopProjectInstructions(dir, 1024);
    expect(res.filesLoaded).toEqual(["CLAUDE.md"]);
    expect(res.text).toContain("Claude instructions");
    expect(res.text).not.toContain("SECRET");

    const fifoDir = makeTemp();
    execSync(`mkfifo ${join(fifoDir, "CLAUDE.md")}`);
    expect(readTopProjectInstructions(fifoDir).filesLoaded).toEqual([]);

    const capDir = makeTemp();
    writeFileSync(join(capDir, "CLAUDE.md"), "a".repeat(200));
    const capped = readTopProjectInstructions(capDir, 50);
    expect(capped.truncated).toBe(true);
    expect(capped.text.length).toBeLessThan(120);
  });
});
