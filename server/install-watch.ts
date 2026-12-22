// Reads what an AI's installer is doing from outside, since none of them says: the size of the file it writes
// against the size its maker publishes, and whether anything still moves.
import { execFile } from "node:child_process";
import { readdirSync, rmSync, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { UpdateFailure, UpdateProgress } from "../shared/provider-update.ts";

const SAMPLE_MS = 1000;
const TREE_MS = 60_000;
const SIZE_RETRY_MS = 15_000;
/** Less than this in a minute is idle chatter, not a download. */
const MOVED_BYTES = 64 * 1024;
const MOVED_CPU_MS = 20;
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

const TREE_COMMAND = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $([uint64]$_.ReadTransferCount + [uint64]$_.WriteTransferCount + [uint64]$_.OtherTransferCount)" }';
const cpuMs = (time: string) => time.split(/[-:]/).reduce((total, part) => total * 60 + Number(part), 0) * 1000;

/** Work done so far by each process the installer started: bytes moved on Windows, processor time elsewhere. */
export async function installerWork(pid: number): Promise<Map<number, number>> {
  const windows = process.platform === "win32";
  const table = windows
    ? await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", TREE_COMMAND])
    : await run("ps", ["-axo", "pid=,pgid=,time="]);
  const rows = table.split("\n").map((line) => line.trim().split(/\s+/)).filter((row) => row.length === 3);
  const work = new Map<number, number>();
  // The installer leads its own process group off Windows.
  if (!windows) {
    for (const [id, group, time] of rows) if (Number(group) === pid) work.set(Number(id), cpuMs(time!));
    return work;
  }
  const tree = new Set([pid]);
  for (let size = 0; size !== tree.size;) {
    size = tree.size;
    for (const [id, parent] of rows) if (tree.has(Number(parent))) tree.add(Number(id));
  }
  for (const [id, , bytes] of rows) if (tree.has(Number(id))) work.set(Number(id), Number(bytes));
  return work;
}

export interface InstallWatch {
  /** Calls `moved` whenever the installer got further. */
  start(pid: number | undefined, moved: () => void): () => void;
  progress(): UpdateProgress;
  /** Bytes the download still needed when last seen, where its size is known. */
  missing(): number | null;
  /** Removes the part of a download this install left behind; the next one starts from zero anyway. */
  clean(): void;
}

export function watchInstall(kind: string, deps: { home?: string; size?: typeof claudeSize; work?: typeof installerWork } = {}): InstallWatch {
  const { home = homedir(), size = claudeSize, work = installerWork } = deps;
  const claude = kind === "claudeAgent";
  const downloads = join(home, ".claude", "downloads");
  const staging = join(home, ".cache", "claude", "staging");
  // A download that is here already is an earlier install's or another program's, also while it grows.
  const before = claude ? files(downloads) : new Map<string, FoundFile>();
  const began = Date.now();
  const sizes = new Map<string, KnownSize>();
  /** The one file this install writes. `kept`: it was there before, so it stays. */
  let own: { name: string; id: string; kept: boolean } | null = null;
  let progress: UpdateProgress = claude ? { stage: "download" } : {};
  let left: number | null = null;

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
    if (!own && started.length === 1) own = { name: started[0]![0], id: started[0]![1].id, kept: before.has(started[0]![0]) };
    else for (const [name, entry] of started) before.set(name, { ...entry, size: 0, at: Infinity });
    for (const [name, entry] of seen) {
      const match = CLAUDE_FILE.exec(name);
      if (!match || name !== own?.name) {
        seen.delete(name);
        continue;
      }
      const total = sizeOf(name, match);
      if (!total || progress.stage !== "download") continue;
      left = Math.max(0, total - entry.size);
      if (left) progress = { stage: "download", percent: Math.max(progress.percent ?? 0, Math.floor(entry.size / total * 100)) };
      else progress = { stage: "install" };
    }
    // Other programs keep their files in this folder too.
    const bin = [...files(join(home, ".local", "bin"))].filter(([name]) => name === "claude" || name === "claude.exe");
    const dirs = [seen, files(join(home, ".local", "share", "claude", "versions")), bin,
      ...[...files(staging).keys()].map((name) => files(join(staging, name)))];
    return JSON.stringify(dirs.map((dir) => [...dir].map(([name, { mark }]) => [name, mark])));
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
    missing: () => left,
    clean() {
      if (!own || own.kept || files(downloads).get(own.name)?.id !== own.id) return;
      try { rmSync(join(downloads, own.name), { force: true }); } catch { /* still open: the next install writes over it */ }
    },
  };
}

// Windows words its own messages in the PC's language, so its numbers come first: disk full; virus found, blocked by
// policy, blocked by app control, access denied.
const NO_SPACE = /\b80070070\b|\b80070027\b|ENOSPC|no space left|not enough space|curl: \(23\)/i;
const BLOCKED = /\b800700E1\b|\b800700E2\b|\b800704EC\b|\b800711C7\b|\b80070005\b|ScriptContainedMaliciousContent|PSSecurityException|UnauthorizedAccessException|\bE(?:ACCES|PERM)\b|permission denied|operation not permitted|access is denied/i;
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
