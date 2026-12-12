import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { freemem } from "node:os";
import path from "node:path";
import { spawnGate, startProcess } from "./spawn-gate.mjs";
import { keepRing } from "./worker-host-protocol.mjs";

const TAIL = 64 * 1024;
export const SHELL_MEMORY_FLOOR = 100 * 1024 ** 2;

export function jobShell(engine, command, env = process.env, platform = process.platform) {
  if (platform !== "win32") return [env.SHELL || "/bin/sh", ["-c", command]];
  if (engine === "codex") return ["powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command + "\nif (!$?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }"]];
  if (engine === "claudeAgent") {
    const bash = env.CLAUDE_CODE_GIT_BASH_PATH || [env.ProgramFiles, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs")]
      .filter(Boolean).map(root => path.join(root, "Git", "bin", "bash.exe")).find(file => existsSync(file));
    if (!bash) throw new Error("Git Bash unavailable");
    return [bash, ["-c", command]];
  }
  return [env.ComSpec || "cmd.exe", ["/d", "/s", "/c", '"' + command + '"'], true];
}

export function jobEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => typeof value === "string" &&
    !/^(OMB_|OGB_|ORBIT_|COMMS_|WINK_|ELECTRON_|CLAUDE_|CODEX_|ANTHROPIC_|GROK_|MUSE_|GEMINI_|OPENAI_|NODE_OPTIONS$|BASH_ENV$|ENV$|ZDOTDIR$)/i.test(key) &&
    !/(TOKEN|SECRET|PASSWORD|API_?KEY|CREDENTIAL|PRIVATE_KEY)/i.test(key)));
}

// Only the owning process holds a child. No persisted PID is ever used to signal a job.
export function createJobRunner({ changed, count = () => 0, free = freemem }) {
  const jobs = new Map();
  let environment;
  function record(job) {
    return { ...job.meta, exit: job.exit, stopped: job.stopped };
  }
  function lookup({ id, botId, threadId }) {
    const job = jobs.get(id);
    if (!job || job.meta.botId !== botId || job.meta.threadId !== threadId) throw new Error("Unknown job");
    return job;
  }
  function read(scope) {
    const job = lookup(scope);
    const bytes = Buffer.concat(job.ring.slice(job.head).map(part => part.bytes));
    return { ...record(job), seq: job.seq, truncated: job.truncated, tail: bytes.subarray(-TAIL).toString("base64") };
  }
  function collect() {
    const done = [...jobs.values()].filter(job => job.ack);
    for (const old of done.slice(0, -64)) jobs.delete(old.meta.id);
  }
  function live() {
    let n = 0;
    for (const job of jobs.values()) if (job.exit === null) n++;
    return n;
  }
  async function start({ command, engine, ...meta }) {
    if (jobs.has(meta.id)) return read(meta);
    if (free() < SHELL_MEMORY_FLOOR) throw new Error("Not enough free memory to start a job");
    if (live() + count() >= 64 || jobs.size >= 192) return null;
    const [file, args, verbatim] = jobShell(engine, command);
    const child = startProcess(spawnGate, () => spawn(file, args, {
      cwd: meta.cwd, env: environment ??= jobEnvironment(process.env), windowsHide: true, windowsVerbatimArguments: verbatim,
      detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
    }));
    const job = { meta, child, exit: null, stopped: false, ring: [], head: 0, bytes: 0, seq: 0, truncated: false };
    jobs.set(meta.id, job);
    const output = chunk => {
      if (job.bytes + chunk.length > TAIL) job.truncated = true;
      // Preserve the exact last TAIL bytes even across two large pipe reads.
      if (chunk.length >= TAIL) {
        job.ring = [];
        job.bytes = job.head = 0;
        chunk = chunk.subarray(-TAIL);
      }
      if (job.bytes + chunk.length > TAIL) {
        let skip = job.bytes + chunk.length - TAIL;
        while (skip && job.head < job.ring.length) {
          const part = job.ring[job.head];
          const n = Math.min(skip, part.bytes.length);
          if (n === part.bytes.length) job.ring[job.head++] = null;
          else part.bytes = part.bytes.subarray(n);
          job.bytes -= n;
          skip -= n;
        }
      }
      keepRing(job, chunk, TAIL);
    };
    child.stdout.on("data", output);
    child.stderr.on("data", output);
    job.done = new Promise(resolve => child.once("close", code => {
      job.exit = code ?? -1;
      job.child = null;
      resolve();
      if (job.started) changed(record(job));
    }));
    await new Promise((resolve, reject) => {
      child.once("spawn", () => {
        job.started = true;
        changed(record(job));
        resolve();
      });
      child.once("error", error => {
        if (!job.started) jobs.delete(meta.id);
        reject(error);
      });
    });
    return record(job);
  }
  async function stop(scope) {
    const job = lookup(scope);
    const child = job.child;
    if (child && !job.stopped && child.pid && child.exitCode === null && child.signalCode === null) {
      job.stopped = true;
      if (process.platform === "win32") {
        execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, error => {
          if (error && child.exitCode === null && child.signalCode === null) child.kill();
        });
      } else {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill(); }
      }
    }
    await job.done;
    return read(scope);
  }
  return {
    start, read, stop, live,
    pending: () => [...jobs.values()].filter(job => !job.ack && job.started).map(record),
    ack(scope) {
      const job = lookup(scope);
      if (job.exit === null) throw new Error("Job is still running");
      job.ack = true;
      collect();
      return true;
    },
  };
}
