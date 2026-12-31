// Reads what an AI's installer is doing from outside, since none of them says: the size of the file it writes
// against the size its maker publishes, and whether anything still moves.
import { execFile, type ChildProcess } from "node:child_process";
import { readdirSync, rmSync, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import type { FirstInstall, UpdateFailure, UpdateProgress } from "../shared/provider-update.ts";
import { killCliTree } from "./kill-cli-tree.ts";

const SAMPLE_MS = 1000;
const TREE_MS = 60_000;
const SIZE_RETRY_MS = 15_000;
/** Less than this in a minute is idle chatter, not a download. */
const MOVED_BYTES = 64 * 1024;
const MOVED_CPU_MS = 20;
const MB = 1024 * 1024;
const LOW_SPACE = 50 * 1024 * 1024;
/** A file not written for this long is a leftover, not a download still running. */
const REST_MS = 5000;
const RELEASES = "https://downloads.claude.ai/claude-code-releases";
const CLAUDE_FILE = /^claude-(\d+\.\d+\.\d+)-((?:win32|darwin|linux)-[a-z0-9-]+)(?:\.exe)?(\.zst)?$/;

const manifestSchema = z.object({ platforms: z.record(z.string(), z.object({ size: z.int().positive() })) });

async function claudeSize(version: string, platform: string, packed: boolean): Promise<number | null> {
  try {
    const response = await fetch(`${RELEASES}/${version}/manifest${packed ? ".zst" : ""}.json`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return null;
    return manifestSchema.parse(await response.json()).platforms[platform]?.size ?? null;
  } catch {
    return null;
  }
}

/** `at`: when it was last written. `id`: the file itself on the disk, whatever its name or content. */
interface FoundFile { size: number; at: number; mark: string; id: string }

function files(dir: string): Map<string, FoundFile> {
  const found = new Map<string, FoundFile>();
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { /* not made yet */ }
  for (const name of names) {
    try {
      const { size, mtimeMs, ino, birthtimeNs } = statSync(join(dir, name), { bigint: true });
      found.set(name, { size: Number(size), at: Number(mtimeMs), mark: `${size}:${mtimeMs}`, id: `${ino}:${birthtimeNs}` });
    } catch { /* gone meanwhile */ }
  }
  return found;
}

/** Null until it is read, and asked again after `retryAt` when that failed. */
interface KnownSize { value: number | null; retryAt: number }

const run = (command: string, args: string[]) => new Promise<string>((resolve) => {
  execFile(command, args, { windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? "" : stdout));
});

const TREE_COMMAND = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }) $([uint64]$_.ReadTransferCount + [uint64]$_.WriteTransferCount + [uint64]$_.OtherTransferCount)" }';
const cpuMs = (time: string) => time.split(/[-:]/).reduce((total, part) => total * 60 + Number(part), 0) * 1000;

/** `work`: bytes moved on Windows, processor time elsewhere. */
interface Running { id: number; parent: number; born: number; work: number }

/** Every process on this Windows PC, by its number. */
export async function windowsProcesses(): Promise<Map<number, Running>> {
  const table = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", TREE_COMMAND]);
  const rows = new Map(table.split("\n").map((line) => line.trim().split(/\s+/).map(Number)).filter((row) => row.length === 4)
    .map(([id, parent, born, work]) => [id!, { id: id!, parent: parent!, born: born!, work: work! }]));
  if (!rows.size) throw new Error("No process list");
  return rows;
}

/** The processes of an installer that run now. `seen` keeps when each started, so the children of one that ended still count, up to when it `ended`. */
async function installerProcesses(pid: number, seen = new Map([[pid, 0]]), alive = () => true, ended = new Map<number, number>()): Promise<Running[]> {
  // The installer leads its own process group off Windows.
  if (process.platform !== "win32") {
    const table = await run("ps", ["-axo", "pid=,pgid=,time="]);
    if (!table) throw new Error("No process list");
    return table.split("\n").map((line) => line.trim().split(/\s+/)).filter(([, group]) => Number(group) === pid)
      .map(([id, , time]) => ({ id: Number(id), parent: pid, born: 0, work: cpuMs(time!) }));
  }
  const rows = await windowsProcesses();
  const found = new Set<Running>();
  // Windows gives an ended process's number to a stranger, so when each started decides whose child it is.
  const belongs = (row: Running) => {
    if (row.id === pid) return alive();
    if (seen.get(row.id) === row.born) return true;
    const began = seen.get(row.parent);
    const parent = rows.get(row.parent);
    if (began === undefined || row.born < began) return false;
    if (parent && found.has(parent)) return true;
    return row.born <= (ended.get(row.parent) ?? Infinity) && (!parent || row.born < parent.born);
  };
  for (let size = -1; size !== found.size;) {
    size = found.size;
    for (const row of rows.values()) if (!found.has(row) && belongs(row)) {
      found.add(row);
      seen.set(row.id, row.born);
    }
  }
  return [...found];
}

/** Work done so far by each process the installer started. */
export async function installerWork(pid: number): Promise<Map<number, number>> {
  return new Map((await installerProcesses(pid)).map(({ id, work }) => [id, work]));
}

/** How far a program's memory went up and down, for one that Wink watches on Windows without PowerShell. */
export function memoryMoves() {
  let last = 0, moved = 0;
  return async (pid: number) => {
    // "name","number","session","1","12,356 K": only the marks inside the number depend on the language.
    const now = Number((await run("tasklist.exe", ["/FO", "CSV", "/NH", "/FI", `PID eq ${pid}`])).split('","').at(-1)?.replace(/\D/g, ""));
    moved += Math.abs(now - last) * 1024;
    last = now;
    return new Map([[pid, moved]]);
  };
}

/** Whether the installer itself writes this file, since another program can download the same AI beside it.
 * Undefined where nobody can tell: Windows says how much a program wrote, not where. */
async function installerWrites(pid: number, file: string): Promise<boolean | undefined> {
  if (process.platform === "win32") return undefined;
  return Boolean(await run("lsof", ["-a", "-g", String(pid), "-t", "--", file]));
}

/** Ends an installer with everything it started, and resolves once none of it runs. */
export async function endInstaller(child: ChildProcess, began: number, closed: Promise<unknown>): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  const seen = new Map([[pid, began]]);
  const ended = new Map<number, number>();
  const alive = () => child.exitCode === null && child.signalCode === null;
  for (;;) {
    if (!alive() && !ended.has(pid)) ended.set(pid, Date.now());
    let left: Running[];
    try {
      left = await installerProcesses(pid, seen, alive, ended);
    } catch {
      killCliTree(child);
      await closed;
      return;
    }
    if (!left.length) return;
    let news = false;
    for (const { id } of left) {
      try {
        process.kill(id, "SIGKILL");
      } catch (error) {
        // Not allowed: it still runs, and may start more. Any other error: already gone.
        if (error instanceof Error && "code" in error && error.code === "EPERM") continue;
      }
      news ||= !ended.has(id);
      ended.set(id, Date.now());
    }
    // Only programs that Windows does not let go are left, and each look is a whole process list.
    if (!news) await new Promise((resolve) => setTimeout(resolve, SAMPLE_MS));
  }
}

export interface InstallWatch {
  /** Calls `moved` whenever the installer got further. */
  start(pid: number | undefined, moved: () => void): () => void;
  progress(): UpdateProgress;
  /** Takes everything the installer printed so far. */
  printed(output: string): void;
  /** What a first install shows: how far it is and its own last lines. */
  shown(): Omit<FirstInstall, "status">;
  /** Bytes the download still needed when last seen, where its size is known. */
  missing(): number | null;
  /** Removes the part of a download this install is known to have written; the next one starts from zero anyway. */
  clean(): void;
}

/** An installer's last lines as a terminal would show them: no colors, and a line it rewrites only as it stands. */
export const shownLines = (output: string) => stripVTControlCharacters(output).split(/\r?\n/)
  .map((line) => line.split("\r").findLast((part) => part.trim())?.trimEnd() ?? "")
  .filter((line) => line && !line.startsWith("wink-error")).slice(-12);

export function watchInstall(kind: string, deps: {
  home?: string; size?: typeof claudeSize; work?: typeof installerWork; writes?: typeof installerWrites;
} = {}): InstallWatch {
  const { home = homedir(), size = claudeSize, work = installerWork, writes = installerWrites } = deps;
  const claude = kind === "claudeAgent";
  const downloads = join(home, ".claude", "downloads");
  const staging = join(home, ".cache", "claude", "staging");
  // A download that is here already is an earlier install's or another program's, also while it grows.
  const before = claude ? files(downloads) : new Map<string, FoundFile>();
  const began = Date.now();
  const sizes = new Map<string, KnownSize>();
  /** The one file this install seems to write. `proven`: its own processes write it, and it was not there before; null while nobody asked. */
  let own: { name: string; id: string; proven: boolean | null } | null = null;
  let progress: UpdateProgress = claude ? { stage: "download" } : {};
  let left: number | null = null;
  let download: FirstInstall["download"];
  let output = "";

  const sizeOf = (name: string, [, version, platform, packed]: RegExpExecArray) => {
    const known = sizes.get(name);
    if (!known || (known.value === null && Date.now() >= known.retryAt)) {
      const entry: KnownSize = { value: null, retryAt: Infinity };
      sizes.set(name, entry);
      void size(version!, platform!, Boolean(packed)).then((value) => {
        entry.value = value;
        entry.retryAt = Date.now() + SIZE_RETRY_MS;
      });
    }
    return sizes.get(name)!.value;
  };

  /** Reads the files Claude's installer writes; the text changes whenever one of them does. */
  const read = () => {
    const seen = files(downloads);
    if (own && seen.get(own.name)?.id !== own.id) own = null;
    const started = [...seen].filter(([name, entry]) => {
      const old = before.get(name);
      // Smaller than it was, or written again after a rest: this install writes the same version again from zero.
      return name !== own?.name && CLAUDE_FILE.test(name) && (!old || entry.size < old.size || (began - old.at >= REST_MS && entry.mark !== old.mark));
    });
    // Two at once: nobody can tell which one is this install's. One that is not is never looked at again: no size is under 0.
    if (!own && started.length === 1) own = { name: started[0]![0], id: started[0]![1].id, proven: before.has(started[0]![0]) ? false : null };
    else for (const [name, entry] of started) {
      before.set(name, { ...entry, size: 0, at: Infinity });
      if (own) own.proven ??= false;
    }
    for (const [name, entry] of seen) {
      const match = CLAUDE_FILE.exec(name);
      if (!match || name !== own?.name) {
        seen.delete(name);
        continue;
      }
      const total = sizeOf(name, match);
      if (!total || progress.stage !== "download") continue;
      left = Math.max(0, total - entry.size);
      const done = Math.max(download?.done ?? 0, Math.floor(entry.size / MB));
      download = left ? { version: match[1]!, done, total: Math.round(total / MB) } : undefined;
      if (left) progress = { stage: "download", percent: Math.max(progress.percent ?? 0, Math.floor(entry.size / total * 100)) };
      else progress = { stage: "install" };
    }
    // Other programs keep their files in this folder too.
    const bin = [...files(join(home, ".local", "bin"))].filter(([name]) => name === "claude" || name === "claude.exe");
    const dirs = [seen, files(join(home, ".local", "share", "claude", "versions")), bin,
      ...[...files(staging).keys()].map((name) => files(join(staging, name)))];
    return JSON.stringify(dirs.map((dir) => [...dir].map(([name, { mark }]) => [name, mark])));
  };

  let asking = false;
  const prove = (pid: number | undefined) => {
    const asked = own;
    const entry = asked?.proven === null && files(downloads).get(asked.name);
    if (!pid || asking || !entry) return;
    asking = true;
    void writes(pid, join(downloads, asked.name)).catch(() => false)
      .then((answer) => { asked.proven ??= answer ?? null; }).finally(() => { asking = false; });
  };

  return {
    start(pid, moved) {
      let last = claude ? read() : "";
      let sampledAt = Date.now();
      let previous: Map<number, number> | undefined;
      let sampling = false;
      const timer = setInterval(() => {
        if (claude) {
          const now = read();
          if (now !== last) {
            last = now;
            sampledAt = Date.now();
            previous = undefined;
            prove(pid);
            return moved();
          }
          // Off Windows only its files count: its installer keeps the processor a little busy even when stuck.
          if (process.platform !== "win32") return;
        }
        if (!pid || sampling || Date.now() - sampledAt < TREE_MS) return;
        sampling = true;
        void work(pid).then((now) => {
          const earlier = previous;
          if (earlier) {
            const done = [...now].reduce((total, [id, value]) => total + Math.max(0, value - (earlier.get(id) ?? 0)), 0);
            if (done >= (process.platform === "win32" ? MOVED_BYTES : MOVED_CPU_MS)) moved();
          }
          previous = now;
        }, () => {}).finally(() => {
          sampling = false;
          sampledAt = Date.now();
        });
      }, SAMPLE_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    },
    progress: () => ({ ...progress }),
    printed(text) {
      output = text;
      // Grok's Windows installer prints its own percent; the smaller downloads after the first one count from zero again.
      if (kind !== "grokAgent" || progress.stage === "install") return;
      const percent = Math.max(progress.percent ?? 0, ...[...text.matchAll(/Downloading\.\.\..*?\((\d{1,3})%\)/g)].map((match) => Number(match[1])));
      if (percent) progress = percent < 100 ? { stage: "download", percent } : { stage: "install" };
    },
    shown: () => ({ ...progress, ...(download && { download }), lines: shownLines(output) }),
    missing: () => left,
    clean() {
      if (!own?.proven || files(downloads).get(own.name)?.id !== own.id) return;
      try { rmSync(join(downloads, own.name), { force: true }); } catch { /* still open: the next install writes over it */ }
    },
  };
}

// Windows words its own messages in the PC's language, so its numbers come first: disk full; virus found, blocked by
// policy, blocked by app control, access denied. Node knows no name for the first four and says UNKNOWN.
const NO_SPACE = /\b80070070\b|\b80070027\b|ENOSPC|no space left|not enough space|curl: \(23\)/i;
const BLOCKED = /\bwink-error EBUSY\b|\bspawn UNKNOWN\b|\bUNKNOWN: |\b800700E1\b|\b800700E2\b|\b800704EC\b|\b800711C7\b|\b80070005\b|ScriptContainedMaliciousContent|PSSecurityException|UnauthorizedAccessException|\bE(?:ACCES|PERM)\b|permission denied|operation not permitted|access is denied/i;
const OFFLINE = /NameResolutionFailure|ConnectFailure|ProxyNameResolutionFailure|ENOTFOUND|EAI_AGAIN|curl: \([67]\)/;

export async function failureReason({ output, stalled, stage, missing, online, home = homedir() }: {
  output: string; stalled: boolean; stage?: UpdateProgress["stage"]; missing: number | null; online: () => Promise<boolean>; home?: string;
}): Promise<UpdateFailure | undefined> {
  if (NO_SPACE.test(output)) return "space";
  const disk = await statfs(home).catch(() => null);
  if (disk && disk.bavail * disk.bsize < Math.max(LOW_SPACE, missing ?? 0)) return "space";
  if (BLOCKED.test(output)) return "blocked";
  if (OFFLINE.test(output) || !await online().catch(() => false)) return "offline";
  // Past the download, "the download stopped" would be wrong.
  return stage !== "install" && (stalled || stage === "download") ? "stopped" : undefined;
}
