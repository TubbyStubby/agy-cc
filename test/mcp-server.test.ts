import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createAgyCcMcpServer } from "../src/server.ts";

const temps: string[] = [];
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-cc-mcp-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("MCP server", () => {
  test("lists expected tools and handles claude_manage status and list_skills", async () => {
    const dir = makeTemp();
    const dataDir = join(dir, "data");
    const repoDir = join(dir, "repo");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    mkdirSync(join(repoDir, ".agents", "skills", "custom-agy-skill"), { recursive: true });
    writeFileSync(
      join(repoDir, ".agents", "skills", "custom-agy-skill", "SKILL.md"),
      "---\nname: custom-agy-skill\ndescription: test skill\n---\n# Body\n",
    );

    const server = createAgyCcMcpServer({ dataDir });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const toolsRes = await client.listTools();
      const toolNames = toolsRes.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual(["claude_code_task", "claude_manage", "claude_plan_or_review"]);

      const statusRes = await client.callTool({
        name: "claude_manage",
        arguments: { action: "status" },
      });
      expect(statusRes.isError).toBeFalsy();
      const statusText = (statusRes.content as Array<{ type: string; text: string }>)[0]!.text;
      const statusJson = JSON.parse(statusText) as {
        data_dir: string;
        configured_auth_mode: string;
        credentials_present: Record<string, boolean>;
      };
      expect(statusJson.data_dir).toBe(dataDir);
      expect(typeof statusJson.credentials_present.claude_credentials_file).toBe("boolean");

      const skillsRes = await client.callTool({
        name: "claude_manage",
        arguments: { action: "list_skills", cwd: repoDir },
      });
      const skillsJson = JSON.parse(
        (skillsRes.content as Array<{ type: string; text: string }>)[0]!.text,
      ) as { skills: Array<{ name: string }> };
      expect(skillsJson.skills.some((s) => s.name === "custom-agy-skill")).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

function runBootstrapInit(scriptPath: string, dataDir: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const initMsg =
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "bootstrap-test", version: "0.1.0" },
      },
    }) + "\n";

  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [scriptPath, "--data-dir", dataDir], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", rej);
    child.on("close", (code) => res({ code, stdout, stderr }));
    child.stdin.write(initMsg);
    child.stdin.end();
  });
}

describe("scripts/bootstrap.mjs", () => {
  test("passes stdio initialize cleanly when already built", async () => {
    const dir = makeTemp();
    const repoRoot = resolve(import.meta.dirname, "..");
    const result = await runBootstrapInit(join(repoRoot, "scripts", "bootstrap.mjs"), join(dir, "data"));

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout.trim()) as {
      jsonrpc: string;
      id: number;
      result?: { serverInfo?: { name?: string } };
    };
    expect(parsed.jsonrpc).toBe("2.0");
    expect(parsed.id).toBe(1);
    expect(parsed.result?.serverInfo?.name).toBe("agy-cc");
  });

  test("auto-builds missing dist/server.js while routing build logs exclusively to stderr", async () => {
    const dir = makeTemp();
    const fakePlugin = join(dir, "plugin");
    const repoRoot = resolve(import.meta.dirname, "..");
    mkdirSync(fakePlugin, { recursive: true });
    cpSync(join(repoRoot, "package.json"), join(fakePlugin, "package.json"));
    cpSync(join(repoRoot, "tsconfig.json"), join(fakePlugin, "tsconfig.json"));
    cpSync(join(repoRoot, "src"), join(fakePlugin, "src"), { recursive: true });
    cpSync(join(repoRoot, "scripts"), join(fakePlugin, "scripts"), { recursive: true });
    symlinkSync(join(repoRoot, "node_modules"), join(fakePlugin, "node_modules"));

    expect(existsSync(join(fakePlugin, "dist", "server.js"))).toBe(false);

    const result = await runBootstrapInit(join(fakePlugin, "scripts", "bootstrap.mjs"), join(dir, "data"));

    expect(result.code).toBe(0);
    expect(existsSync(join(fakePlugin, "dist", "server.js"))).toBe(true);
    expect(result.stderr).toContain("Building dist/server.js");
    expect(result.stderr).toContain("Bootstrap complete.");
    const parsed = JSON.parse(result.stdout.trim()) as {
      jsonrpc: string;
      id: number;
      result?: { serverInfo?: { name?: string } };
    };
    expect(parsed.jsonrpc).toBe("2.0");
    expect(parsed.id).toBe(1);
    expect(parsed.result?.serverInfo?.name).toBe("agy-cc");
  }, 60_000);
});
