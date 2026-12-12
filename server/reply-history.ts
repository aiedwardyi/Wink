import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { sessionKey } from "./history-readers.ts";
import type { ScanInput } from "./history-scan.ts";
import type { EarlierReplies } from "./reply-activity.ts";

type Boundary = { cutoff: number; restored?: number };

// Keep separately from the replaceable counts. An upgrade with no marker has
// no proof of install time, even if the last bot has since been deleted.
export function historyBoundary(dir: string, firstStart: number | null, joined: () => boolean) {
  const file = join(dir, "history-boundary.json");
  let saved: Boundary | undefined;
  return (first: number | null) => {
    let next = saved;
    if (!next && existsSync(file)) {
      const value: Boundary = JSON.parse(readFileSync(file, "utf8"));
      if (!Number.isSafeInteger(value.cutoff) || value.cutoff < 0 || value.cutoff > Date.now()) return 0;
      saved = next = value;
    }
    next ??= { cutoff: firstStart && !joined() ? firstStart : 0 };
    // Remember the evidence as well as the minimum so a timezone switch
    // cannot make part of the restored day eligible again.
    if (first !== null && first < (next.restored ?? next.cutoff)) next = { ...next, restored: first };
    if (next.restored !== undefined) {
      const midnight = new Date(next.restored).setHours(0, 0, 0, 0);
      if (midnight < next.cutoff) next = { ...next, cutoff: Math.max(0, midnight) };
    }
    if (saved !== next) writeFileAtomic(file, JSON.stringify(next), { mode: 0o600 });
    saved = next;
    return next.cutoff;
  };
}

interface HistoryOptions {
  dataDir: string;
  firstStart: number | null;
  joined: () => boolean;
  firstReply: () => number | null;
  cursors: () => unknown[];
  busy: () => boolean;
  changed: () => void;
}

const IDLE_MS = 2_000;
const RESCAN_MS = 10 * 60_000;
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function createReplyHistory(options: HistoryOptions) {
  const { dataDir } = options;
  const boundary = historyBoundary(dataDir, options.firstStart, options.joined);
  const ledger = join(dataDir, "history-driven");
  const owned = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let child: ChildProcess | undefined;
  let cutoff: number | undefined;
  let zone = "";
  let rows: EarlierReplies[] = [];
  let closed = false;
  let dirty = false;

  function publish(next: EarlierReplies[]) {
    if (JSON.stringify(rows) === JSON.stringify(next)) return;
    rows = next;
    options.changed();
  }

  function schedule(ms: number) {
    clearTimeout(timer);
    if (!closed && cutoff !== 0) timer = setTimeout(run, ms).unref();
  }

  function refresh() {
    if (!cutoff || closed) return;
    try {
      const next = boundary(options.firstReply());
      const currentZone = timeZone();
      if (next === cutoff && zone === currentZone) return;
      cutoff = next;
      zone = currentZone;
      dirty = true;
      schedule(IDLE_MS);
    } catch { cutoff = 0; }
    publish([]);
  }

  function driven(id: string | null | undefined) {
    if (!id || cutoff === 0 || closed) return;
    const key = sessionKey(id);
    if (owned.has(key)) return;
    owned.add(key);
    try { appendFileSync(ledger, key + "\n", { mode: 0o600 }); }
    catch { cutoff = 0; }
    if (cutoff !== undefined) {
      dirty = true;
      if (!cutoff) publish([]);
      schedule(IDLE_MS);
    }
  }

  function run() {
    if (closed) return;
    if (cutoff === undefined) {
      try {
        cutoff = boundary(options.firstReply());
        if (!cutoff) return;
        zone = timeZone();
        if (existsSync(ledger)) for (const key of readFileSync(ledger, "utf8").split("\n")) if (key) owned.add(key);
        const cursorId = z.string();
        for (const cursor of options.cursors()) driven(cursorId.safeParse(cursor).data);
      } catch { cutoff = 0; }
    }
    if (!cutoff) return;
    if (child || (options.busy() && !dirty)) return schedule(IDLE_MS);
    refresh();
    if (!cutoff) return;
    try {
      const source = new URL("./history-worker.ts", import.meta.url);
      const dev = existsSync(source);
      const entry = dev ? source : new URL("./history-worker.js", import.meta.url);
      const input: ScanInput = {
        dataDir, cutoff, owned: [...owned], home: homedir(), userData: process.env.OMB_USER_DATA,
        claudeHome: process.env.CLAUDE_CONFIG_DIR, codexHome: process.env.CODEX_HOME,
      };
      const worker = spawn(process.execPath, [...(dev ? ["--experimental-strip-types"] : []), fileURLToPath(entry)], {
        windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: { ELECTRON_RUN_AS_NODE: "1", SystemRoot: process.env.SystemRoot, TZ: process.env.TZ, VITEST: process.env.VITEST },
      });
      child = worker;
      dirty = false;
      worker.once("message", (result: EarlierReplies[]) => {
        if (closed || worker !== child) return;
        refresh();
        if (!dirty && cutoff) publish(result);
      });
      worker.once("error", () => { /* Optional history. Retry at idle. */ });
      worker.once("close", () => {
        child = undefined;
        schedule(dirty ? IDLE_MS : RESCAN_MS);
      });
      worker.send(input, () => {});
      worker.unref();
      worker.channel?.unref();
    } catch { schedule(RESCAN_MS); }
  }

  return {
    start: () => schedule(IDLE_MS),
    driven,
    refresh,
    current() {
      if (rows.length) refresh();
      return rows;
    },
    close() {
      closed = true;
      clearTimeout(timer);
      child?.kill();
      // A quit before paint must not lose the first start.
      if (cutoff === undefined && options.firstStart) {
        try { boundary(options.firstReply()); } catch { /* Future boots fail closed. */ }
      }
    },
  };
}
