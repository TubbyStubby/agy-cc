import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
