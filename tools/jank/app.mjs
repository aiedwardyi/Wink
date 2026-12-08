import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { HERE, KIT, killTree, log, processes, readGrant, readJson, scratchEnv, sleep, spawnHidden, token, waitFor, writeJson } from "./lib.mjs";

export const ENGINES = { claude: "claudeAgent", codex: "codex", grok: "grokAgent", antigravity: "antigravityAgent", muse: "museAgent" };
export const WORKERS = 10;

export const runDir = (cfg) => join(cfg.home, "run");
export const fixtureDir = (cfg) => join(cfg.home, "fixture");

export function engineConfig(run) {
  writeJson(join(run, "data", "config.json"), {
    instances: Object.fromEntries(Object.entries(ENGINES).map(([id, driver]) => [id, {
      driver,
      config: { cli: `"${process.execPath}" "${join(KIT, "stub-engine.cjs")}" ${id}` },
      ...(id === "muse" && { environment: { META_API_KEY: "stub" } }),
    }])),
  });
  writeJson(join(run, "home", ".grok", "auth.json"), { stub: { key: "stub" } });
  mkdirSync(join(run, "bin"), { recursive: true });
  writeFileSync(join(run, "bin", "claude.cmd"), `@echo off\r\n"${process.execPath}" "${join(HERE, "stream.mjs")}" %*\r\n`);
  for (const dir of ["tmp", "logs", "stop", "userdata", join("home", "AppData", "Roaming"), join("home", "AppData", "Local")]) mkdirSync(join(run, dir), { recursive: true });
}

// Every run starts from the same pristine copy, so runs and versions see identical data.
export function freshRun(cfg) {
  const run = runDir(cfg);
  rmSync(run, { recursive: true, force: true });
  cpSync(fixtureDir(cfg), run, { recursive: true });
  return run;
}

export function api(server, method, path, body) {
  return fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${server.token}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (res) => {
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  });
}

export async function startServer(cfg, run, { ui, inspect } = {}) {
  const server = { port: cfg.ports.server, token: token() };
  const env = scratchEnv(run, {
    OMB_DATA_DIR: join(run, "data"),
    ...(ui && { OMB_STATIC_DIR: ui }),
    OMB_PORT: String(cfg.ports.server),
    OMB_WEBHOOK_PORT: String(cfg.ports.webhook),
    OMB_COMMS_TOKEN: server.token,
    OMB_THREAD_SYNC_V2: "0",
    ORBIT_REMOTE_AUTO: "0",
    ORBIT_RELAY: "0",
    ORBIT_NO_WSL: "1",
    ORBIT_DEVICE_NAME: "jank",
    WINK_SPAWN_LOG: join(run, "logs", "spawn.log"),
    WINK_STUB_LOG: join(run, "logs", "stub.log"),
    WINK_STOP_FILE: join(run, "stop", "STOP"),
    WINK_STUB_DELAY_MS: "300",
  });
  const args = ["--require", join(KIT, "hidden.cjs"), ...(inspect ? [`--inspect=127.0.0.1:${inspect}`] : []), join(cfg.root, "server", "index.ts")];
  server.pid = spawnHidden(process.execPath, args, { env, cwd: cfg.root, logFile: join(run, "logs", "server.log") });
  await waitFor("server health", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/api/health`, { headers: { authorization: `Bearer ${server.token}` } });
    if (!res.ok) return false;
    const body = await res.json().catch(() => ({}));
    return !body.pid || body.pid === server.pid;
  }, 120_000);
  log("server up", server.pid);
  return server;
}

export async function startElectron(cfg, run, server) {
  const exe = join(cfg.root, "node_modules", "electron", "dist", "electron.exe");
  const url = `http://127.0.0.1:${server.port}/`;
  const env = scratchEnv(run, {
    ELECTRON_START_URL: url,
    OMB_PORT: String(server.port),
    OMB_COMMS_TOKEN: server.token,
    OMB_USER_DATA: join(run, "userdata"),
    JANK_HIDDEN_CJS: join(KIT, "hidden.cjs"),
    WINK_SPAWN_LOG: join(run, "logs", "spawn.log"),
    WINK_STOP_FILE: join(run, "stop", "STOP"),
    ELECTRON_ENABLE_LOGGING: "1",
    JANK_PANE_FREE_GB: "16",
  });
  const args = [`--remote-debugging-port=${cfg.ports.cdp}`, `--inspect=127.0.0.1:${cfg.ports.mainInspect}`, "-r", join(HERE, "hide.cjs"), cfg.root];
  const app = { url, pid: spawnHidden(exe, args, { env, cwd: cfg.root, logFile: join(run, "logs", "electron.log") }) };
  await waitFor("renderer target", async () => {
    const targets = await (await fetch(`http://127.0.0.1:${cfg.ports.cdp}/json/list`)).json();
    return targets.some((target) => target.type === "page" && target.url.startsWith(url));
  }, 120_000);
  log("electron up", app.pid);
  return app;
}

export async function bridgeOf(run) {
  return waitFor("terminal bridge", () => {
    const found = [];
    const walk = (dir, depth) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && depth < 4) walk(join(dir, entry.name), depth + 1);
        else if (entry.name === "terminal-discovery.json") found.push(dir);
      }
    };
    walk(join(run, "userdata"), 0);
    walk(join(run, "home"), 0);
    const dir = found.find((path) => existsSync(join(path, "terminal-bridge-token")));
    return dir && { url: readJson(join(dir, "terminal-discovery.json")).url, token: readFileSync(join(dir, "terminal-bridge-token"), "utf8").trim() };
  }, 60_000, 500);
}

// Ten busy agent workers for the long chat's bot, each launched and noted the way a bot's terminal_spawn does.
export async function openWorkers(server, bridge, botId, cwd) {
  const sessions = [];
  for (let n = 1; n <= WORKERS; n++) {
    const id = `W${String(n).padStart(2, "0")}`;
    const res = await fetch(`${bridge.url}/v1/bots/${botId}/terminal/open`, {
      method: "POST",
      headers: { authorization: `Bearer ${readGrant(bridge.token, botId)}`, "content-type": "application/json" },
      body: JSON.stringify({ label: `${id} | sonnet | low`, command: `claude --model claude-sonnet-5-5 --effort low --dangerously-skip-permissions 'Read card ${id} and do it.'`, cwd }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.sessionId) throw new Error(`open ${id}: ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
    sessions.push(body.sessionId);
    await api(server, "POST", "/api/internal/launch-note", { fromBotId: botId, sessionId: body.sessionId }).catch((error) => log("launch-note", id, error.message));
  }
  log("workers open", sessions.length);
  return sessions;
}

const git = (repo, ...args) => execFileSync("git", ["-c", "user.name=jank", "-c", "user.email=jank@localhost", "-c", "core.autocrlf=false", ...args], { cwd: repo, windowsHide: true, encoding: "utf8" });

// What the workers "did": 14 commits plus uncommitted edits across 25 files, after their launch commit.
export function applyChanges(run) {
  const repo = join(run, "repo");
  const steps = readJson(join(run, "changes.json"));
  steps.forEach((step, n) => {
    for (const [path, text] of Object.entries(step.files)) writeFileSync(join(repo, path), text);
    if (n < steps.length - 1) { git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", step.message); }
  });
  log("changes applied", steps.length);
}

export async function sweep(run) {
  const table = await processes();
  const needle = run.toLowerCase();
  return table.filter((row) => row.cmd.toLowerCase().includes(needle) && row.pid !== process.pid);
}

export async function stopAll(run, pids) {
  writeFileSync(join(run, "stop", "STOP"), "stop");
  for (const pid of pids) killTree(pid);
  await sleep(1500);
  for (const row of await sweep(run)) killTree(row.pid);
  const left = await sweep(run);
  if (left.length) log("left running", left.map((row) => `${row.pid} ${row.name}`).join(", "));
  return left;
}
