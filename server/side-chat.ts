// Clean up interrupted helpers left by previous versions.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";

const LEDGER = join(DATA_DIR, "side-chat", "live.json");

type Live = { pid: number; procStart: number; cwd: string; tempDir: string; forkSessionId?: string; configDir?: string; mcpLogDir?: string };

function readLedger(): Live[] {
  try {
    const entries = JSON.parse(readFileSync(LEDGER, "utf8"));
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function writeLedger(entries: Live[]): void {
  mkdirSync(dirname(LEDGER), { recursive: true });
  writeFileAtomic(LEDGER, JSON.stringify(entries));
}

const list = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** Everything a fork process can leave behind once it is gone. */
function clean(live: Live): void {
  rmSync(live.tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  if (live.configDir && live.pid > 0) {
    const sessions = join(live.configDir, "sessions");
    try {
      // A hard kill leaves the CLI's registry entry; the pid may be someone else's by now.
      const own = JSON.parse(readFileSync(join(sessions, `${live.pid}.json`), "utf8"));
      if (own?.pid === live.pid && (own.sessionId === undefined || own.sessionId === live.forkSessionId)) {
        for (const name of list(sessions)) {
          if (name === `${live.pid}.json` || (name.startsWith(`${live.pid}.`) && name.endsWith(".key"))) rmSync(join(sessions, name), { force: true });
        }
      }
    } catch {}
  }
  if (live.mcpLogDir && live.forkSessionId) {
    for (const server of list(live.mcpLogDir).filter((name) => name.startsWith("mcp-logs-"))) {
      for (const name of list(join(live.mcpLogDir, server))) {
        const path = join(live.mcpLogDir, server, name);
        try {
          if (statSync(path).mtimeMs >= live.procStart - 1_000 && readFileSync(path, "utf8").includes(live.forkSessionId)) rmSync(path, { force: true });
        } catch {}
      }
    }
  }
}

function alive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Boot: clean what forks of a previous run left; a still-running pid stays for the next sweep. */
export function sweepSide(): void {
  const keep: Live[] = [];
  const entries = readLedger();
  if (!entries.length) return;
  for (const live of entries) {
    if (alive(live.pid)) keep.push(live);
    else clean(live);
  }
  if (keep.length) writeLedger(keep);
  else rmSync(LEDGER, { force: true });
}
