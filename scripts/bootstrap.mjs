#!/usr/bin/env node
/**
 * Zero-dependency first-run bootstrap for agy-cc.
 *
 * Ensures dependencies are installed and dist/server.js is compiled before
 * starting the stdio MCP server. All status and npm output is written strictly
 * to stderr so stdout remains clean for JSON-RPC framing.
 */
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LOCK_PATH = join(PLUGIN_ROOT, ".install.lock");
const LOCK_STALE_MS = 5 * 60 * 1000;
const LOCK_POLL_MS = 250;
const NPM_BIN = process.platform === "win32" ? "npm.cmd" : "npm";

function logStderr(message) {
  process.stderr.write(`[agy-cc] ${message}\n`);
}

function depsInstalled() {
  return (
    existsSync(join(PLUGIN_ROOT, "node_modules", "@modelcontextprotocol", "sdk", "package.json")) &&
    existsSync(join(PLUGIN_ROOT, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json"))
  );
}

function isBuilt() {
  return existsSync(join(PLUGIN_ROOT, "dist", "server.js"));
}

function isReady() {
  return depsInstalled() && isBuilt();
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function tryBreakStaleLock() {
  try {
    const st = statSync(LOCK_PATH);
    const ageMs = Date.now() - st.mtimeMs;
    const rawPid = Number.parseInt(readFileSync(LOCK_PATH, "utf8").trim(), 10);
    if (ageMs > LOCK_STALE_MS || (Number.isInteger(rawPid) && rawPid > 0 && !isPidAlive(rawPid))) {
      unlinkSync(LOCK_PATH);
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withInstallLock(fn) {
  const deadline = Date.now() + LOCK_STALE_MS;
  for (;;) {
    let fd;
    try {
      fd = openSync(LOCK_PATH, "wx");
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      break;
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (!err || err.code !== "EEXIST") throw err;
      if (isReady()) return;
      if (tryBreakStaleLock()) continue;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for install lock at ${LOCK_PATH}`);
      }
      await sleep(LOCK_POLL_MS);
    }
  }

  try {
    await fn();
  } finally {
    try {
      unlinkSync(LOCK_PATH);
    } catch {
      // ignore
    }
  }
}

function runNpm(args) {
  // stdio: ignore stdin so queued MCP JSON-RPC frames are untouched; route stdout and stderr to fd 2.
  execFileSync(NPM_BIN, args, {
    cwd: PLUGIN_ROOT,
    stdio: ["ignore", 2, 2],
    shell: process.platform === "win32",
  });
}

async function ensureReady() {
  if (isReady()) return;

  await withInstallLock(async () => {
    if (isReady()) return;

    if (!depsInstalled()) {
      const installArgs = existsSync(join(PLUGIN_ROOT, "package-lock.json"))
        ? ["ci", "--no-audit", "--no-fund"]
        : ["install", "--no-audit", "--no-fund"];
      logStderr(`First run: installing dependencies (npm ${installArgs.join(" ")})...`);
      try {
        runNpm(installArgs);
      } catch (err) {
        if (installArgs[0] === "ci") {
          logStderr("npm ci failed; retrying with npm install --no-audit --no-fund...");
          runNpm(["install", "--no-audit", "--no-fund"]);
        } else {
          throw err;
        }
      }
    }

    if (!isBuilt()) {
      logStderr("Building dist/server.js (npm run build)...");
      runNpm(["run", "build"]);
    }

    if (!isReady()) {
      throw new Error("Bootstrap finished, but dist/server.js or required dependencies are still missing.");
    }
    logStderr("Bootstrap complete.");
  });
}

async function main() {
  await ensureReady();
  const serverModuleUrl = pathToFileURL(join(PLUGIN_ROOT, "dist", "server.js")).href;
  const mod = await import(serverModuleUrl);
  if (typeof mod.runStdioServer !== "function") {
    throw new Error("dist/server.js does not export runStdioServer()");
  }
  await mod.runStdioServer(process.argv.slice(2));
}

main().catch((err) => {
  process.stderr.write(`agy-cc bootstrap fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
