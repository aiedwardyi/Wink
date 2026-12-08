import { execFile, spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const KIT = resolve(HERE, "../../.claude/skills/verify-wink");
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
export const writeJson = (file, value) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value, null, 2)); };
export const log = (...parts) => console.log(new Date().toISOString().slice(11, 19), ...parts);

const inside = (path, dir) => { const rel = relative(dir, path); return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel); };

// HOME is the throwaway instance's root, never a real profile: it must sit in a temp or scratch folder.
export function config() {
  const env = process.env;
  const root = resolve(env.JANK_ROOT ?? env.ROOT ?? resolve(HERE, "../.."));
  const home = resolve(env.JANK_HOME ?? env.HOME ?? ".");
  const scratch = [env.ORBIT_SCRATCH, os.tmpdir()].filter(Boolean).map((dir) => resolve(dir));
  if (!scratch.some((dir) => inside(home, dir))) throw new Error(`HOME must be a folder under ${scratch.join(" or ")}, got ${home}`);
  const port = Number(env.JANK_PORT ?? env.PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 64000) throw new Error("PORT must be a free port; PORT..PORT+4 are used");
  return { root, home, port, ports: { server: port, webhook: port + 1, cdp: port + 2, mainInspect: port + 3, serverInspect: port + 4 } };
}

export async function portsFree(ports) {
  for (const port of ports) {
    const free = await new Promise((done) => {
      const server = createServer().once("error", () => done(false)).listen(port, "127.0.0.1", () => server.close(() => done(true)));
    });
    if (!free) throw new Error(`port ${port} is busy`);
  }
}

export const token = () => randomBytes(24).toString("hex");
export const readGrant = (secret, botId) => createHmac("sha256", secret).update(`orbit-terminal-read-v1:${botId}`).digest("base64url");

const KEEP = ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "OS", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "ALLUSERSPROFILE", "PUBLIC", "COMPUTERNAME", "USERNAME", "USERDOMAIN", "DriverData"];

export function gitDir() {
  const found = spawnSync("where.exe", ["git"], { encoding: "utf8", windowsHide: true }).stdout.split(/\r?\n/).find((line) => line.endsWith("git.exe"));
  return found ? dirname(found) : "C:\\Program Files\\Git\\cmd";
}

// Same isolation as the verify-wink kit: every profile folder points into the run, PATH is system + node + git + the fake engine bin.
export function scratchEnv(run, extra = {}) {
  const win = process.env.SystemRoot ?? "C:\\Windows";
  const home = join(run, "home");
  return {
    ...Object.fromEntries(KEEP.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])),
    PATH: [join(run, "bin"), dirname(process.execPath), gitDir(), join(win, "System32"), win, join(win, "System32", "Wbem"), join(win, "System32", "WindowsPowerShell", "v1.0")].join(";"),
    USERPROFILE: home,
    HOME: home,
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: join(run, "tmp"),
    TMP: join(run, "tmp"),
    ...extra,
  };
}

export function spawnHidden(command, args, { env, cwd, logFile }) {
  mkdirSync(dirname(logFile), { recursive: true });
  const out = openSync(logFile, "a");
  const child = spawn(command, args, { env, cwd, detached: true, windowsHide: true, stdio: ["ignore", out, out] });
  child.unref();
  return child.pid;
}

export function killTree(pid) {
  if (pid) spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true });
}

export function powershell(script) {
  return new Promise((done, fail) => execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, maxBuffer: 64 << 20 }, (error, stdout) => (error ? fail(error) : done(stdout))));
}

// Private working set is Task Manager's Memory column; commit is PrivatePageCount.
export async function processes() {
  const raw = await powershell("$p = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize,PrivatePageCount; $w = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Select-Object IDProcess,WorkingSetPrivate; @{p=$p;w=$w} | ConvertTo-Json -Compress -Depth 3");
  const { p, w } = JSON.parse(raw);
  const privateSet = new Map(w.map((row) => [row.IDProcess, Number(row.WorkingSetPrivate)]));
  return p.map((row) => ({ pid: row.ProcessId, ppid: row.ParentProcessId, name: row.Name, cmd: row.CommandLine ?? "", ws: Number(row.WorkingSetSize), commit: Number(row.PrivatePageCount), wsPrivate: privateSet.get(row.ProcessId) ?? null }));
}

export function tree(table, rootPid) {
  const kids = new Map();
  for (const row of table) (kids.get(row.ppid) ?? kids.set(row.ppid, []).get(row.ppid)).push(row);
  const out = [];
  const walk = (pid, depth) => { for (const row of kids.get(pid) ?? []) { if (row.pid === pid) continue; out.push({ ...row, depth }); walk(row.pid, depth + 1); } };
  const self = table.find((row) => row.pid === rootPid);
  if (self) out.push({ ...self, depth: 0 });
  walk(rootPid, 1);
  return out;
}

export async function waitFor(what, check, ms = 60_000, every = 250) {
  const end = Date.now() + ms;
  for (;;) {
    try { const value = await check(); if (value) return value; } catch {}
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

export function playwright() {
  const global = process.env.PLAYWRIGHT ?? join(process.env.APPDATA ?? "", "npm", "node_modules", "playwright");
  if (!existsSync(join(global, "package.json"))) throw new Error("Playwright not found: set PLAYWRIGHT to its package folder (verify-wink SKILL.md)");
  return import(`file:///${join(global, "index.mjs").replace(/\\/g, "/")}`);
}

export const quantile = (values, q) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
};
export const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
