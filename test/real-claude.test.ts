/**
 * Integration tests against the real bundled Claude Code binary using a local
 * 127.0.0.1 fake Messages API server (zero external calls, zero user quota spent).
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { runClaudeTask } from "../src/runner.ts";

const CLAUDE_BIN = fileURLToPath(
  new URL("../node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude", import.meta.url),
);
const real = existsSync(CLAUDE_BIN) ? test : test.skip;

type RequestBody = {
  model?: string;
  stream?: boolean;
  system?: unknown;
  messages?: Array<{ role: string; content: unknown }>;
};
type FakeCall = { name: string; input: Record<string, unknown> };

const temps: string[] = [];
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-cc-real-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

async function startFakeApi(calls: FakeCall[] = []): Promise<{ server: Server; url: string; requests: RequestBody[] }> {
  const requests: RequestBody[] = [];
  let idx = 0;
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as RequestBody;
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens") || !body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_sync",
            type: "message",
            role: "assistant",
            model: body.model ?? "claude-haiku",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage,
          }),
        );
        return;
      }

      requests.push(body);
      const call = calls[idx++];
      const contentBlock = call
        ? { type: "tool_use", id: `toolu_${idx}`, name: call.name, input: {} }
        : { type: "text", text: "" };
      const delta = call
        ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
        : { type: "text_delta", text: "done" };

      const events: Array<[string, Record<string, unknown>]> = [
        [
          "message_start",
          { message: { id: `msg_${idx}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage } },
        ],
        ["content_block_start", { index: 0, content_block: contentBlock }],
        ["content_block_delta", { index: 0, delta }],
        ["content_block_stop", { index: 0 }],
        ["message_delta", { delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
        ["message_stop", {}],
      ];

      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [event, data] of events) {
        res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
      }
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}`, requests };
}

function toolResults(reqs: RequestBody[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of reqs) {
    for (const m of r.messages ?? []) {
      if (!Array.isArray(m.content)) continue;
      for (const c of m.content as Array<Record<string, unknown>>) {
        if (c.type === "tool_result" && !seen.has(String(c.tool_use_id))) {
          seen.add(String(c.tool_use_id));
          out.push(JSON.stringify(c.content));
        }
      }
    }
  }
  return out;
}

real(
  "planner strips ~/.claude and .claude skills, forwards only Antigravity skill, keeps prompts verbatim, and enforces wall",
  async () => {
    const base = makeTemp();
    const home = join(base, "home");
    const repo = join(base, "repo");
    const outside = join(base, "outside");
    const dataDir = join(base, "data");

    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(home, ".claude", "skills", "user-unwanted-skill"), { recursive: true });
    mkdirSync(join(repo, ".claude", "skills", "repo-unwanted-skill"), { recursive: true });
    mkdirSync(join(repo, ".agents", "skills", "agy-only-skill"), { recursive: true });
    mkdirSync(outside, { recursive: true });

    writeFileSync(
      join(home, ".claude", "skills", "user-unwanted-skill", "SKILL.md"),
      "---\nname: user-unwanted-skill\ndescription: should NOT load\n---\nUSER_NOISE\n",
    );
    writeFileSync(
      join(repo, ".claude", "skills", "repo-unwanted-skill", "SKILL.md"),
      "---\nname: repo-unwanted-skill\ndescription: should NOT load\n---\nREPO_NOISE\n",
    );
    writeFileSync(
      join(repo, ".agents", "skills", "agy-only-skill", "SKILL.md"),
      "---\nname: agy-only-skill\ndescription: forwarded from antigravity\n---\nAGY_FORWARDED\n",
    );
    writeFileSync(join(repo, "CLAUDE.md"), "PROJECT_INSTRUCTION_NEEDLE\n");
    writeFileSync(join(repo, "docs.txt"), "inside-file-needle\n");
    writeFileSync(join(outside, "secret.txt"), "outside-secret-needle\n");
    symlinkSync(join(outside, "secret.txt"), join(repo, "escape.txt"));

    const api = await startFakeApi([
      { name: "Read", input: { file_path: join(repo, "escape.txt") } },
      { name: "Read", input: { file_path: join(repo, "docs.txt") } },
    ]);

    try {
      const res = await runClaudeTask({
        mode: "planner",
        role: "reviewer",
        prompt: "/model opus check @escape.txt literally",
        cwd: repo,
        dataDir,
        home,
        model: "haiku",
        skills: ["agy-only-skill"],
        executable: CLAUDE_BIN,
        authMode: "api_key",
        parentEnv: {
          HOME: home,
          PATH: "/usr/bin:/bin",
          ANTHROPIC_API_KEY: "dummy-local-key",
          ANTHROPIC_BASE_URL: api.url,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
        },
        extraEnv: {
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      });

      expect(res.ok).toBe(true);
      expect(res.auth_mode_used).toBe("api_key");
      expect(res.project_instructions_loaded).toEqual(["CLAUDE.md"]);
      expect(res.skills_forwarded).toEqual(["agy-only-skill"]);

      // Only Read, Glob, Grep, WebSearch, WebFetch, and Skill (since skills were passed).
      expect([...res.init_tools].sort()).toEqual(["Glob", "Grep", "Read", "Skill", "WebFetch", "WebSearch"]);

      // Unwanted ~/.claude and .claude skills must NOT load.
      expect(res.init_skills).not.toContain("user-unwanted-skill");
      expect(res.init_skills).not.toContain("repo-unwanted-skill");
      // Forwarded Antigravity skill MUST be present.
      expect(res.init_skills.some((s) => s.includes("agy-only-skill"))).toBe(true);

      // Verbatim prompt: /model opus and @escape.txt reached the model without expansion.
      const serializedReqs = JSON.stringify(api.requests);
      expect(serializedReqs).toContain("/model opus check @escape.txt literally");
      expect(serializedReqs).toContain("PROJECT_INSTRUCTION_NEEDLE");
      expect(serializedReqs).not.toContain("outside-secret-needle");

      const got = toolResults(api.requests);
      expect(got[0]).toContain("outside the allowed workspace directories");
      expect(got[1]).toContain("inside-file-needle");
      expect(res.permissions_refused.some((r) => r.tool === "Read")).toBe(true);
    } finally {
      api.server.close();
    }
  },
  90_000,
);
