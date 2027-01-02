import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface Statement { sql: string; rows?: number; at: string | null; via: string[]; plan?: string[] }
interface Page { statements: Statement[]; resumable: number; leaf: string }
type Line = Statement | { page: string } | { page: null; resumable: number; leaf: string };

const here = dirname(fileURLToPath(import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "wink-sync-reads-"));
// both past the rows the server thread reads to place a page, so only a read of the whole chat can differ
const SHORT = 700, LONG = 1_500;
const pages = new Map<number, Map<string, Page>>();
const plans = new Map<string, string[]>();

/** Lands the same pages in a chat of `length` rows and keeps what the server thread ran for each. */
function land(length: number): Map<string, Page> {
  const home = join(temp, String(length));
  const log = join(home, "sql.log");
  mkdirSync(join(home, "data"), { recursive: true });
  const run = (...args: string[]) => execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", ...args], {
    env: { ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])), HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, "data"), WINK_SQL_SPY: log, WINK_SQL_SPY_SYNC: "1" }, stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
  });
  const script = join(here, "testing", "sync-pages.ts");
  run(script, String(length));
  run("--import", pathToFileURL(join(here, "testing", "main-sql-spy.ts")).href, script);
  const landed = new Map<string, Page>();
  let open: Page | undefined;
  for (const text of readFileSync(log, "utf8").trim().split("\n")) {
    // SAFETY: main-sql-spy.ts and sync-pages.ts wrote each line of this log.
    const line = JSON.parse(text) as Line;
    if ("sql" in line) {
      if (line.plan) plans.set(line.sql, line.plan);
      open?.statements.push(line);
    } else if (line.page) landed.set(line.page, open = { statements: [], resumable: 0, leaf: "" });
    else if (line.page === null) {
      Object.assign(open!, { resumable: line.resumable, leaf: line.leaf });
      open = undefined;
    }
  }
  return landed;
}

const GROWS = "messages|sync_v2_(?:packets|frontier|changes|content)";

/** Whether SQLite reads every row of a chat for this statement: a recursive walk, a scan, or an index narrowed to the chat alone. */
function wholeChat(sql: string): boolean {
  if (!new RegExp(`\\b(?:${GROWS})\\b`).test(sql)) return false;
  if (/\bRECURSIVE\b/i.test(sql)) return true;
  // one index entry answers a lone MIN or MAX
  if (/^\s*SELECT (?:COALESCE\()?(?:MAX|MIN)\(\w+\)/i.test(sql)) return false;
  const names = new Set([...sql.matchAll(new RegExp(`\\b(${GROWS})\\b(?:\\s+(?:AS\\s+)?(\\w+))?`, "gi"))].flatMap((hit) => [hit[1]!, hit[2] ?? hit[1]!]));
  const paged = /\bLIMIT\b/i.test(sql) && !/\bWHERE\b.*json_extract/is.test(sql);
  return (plans.get(sql) ?? []).some((detail) => {
    const [, how, name] = /^(SCAN|SEARCH) (\w+)/.exec(detail) ?? [];
    if (!name || !names.has(name) || paged) return false;
    return how === "SCAN" || /\((?:thread|thread_id)=\?(?: AND (?:(?:writer|kind)=\?|at>\?))?\)$/.test(detail);
  });
}

const described = (row: Statement) => `${row.sql.replace(/\s+/g, " ").trim()} (${[row.at, ...row.via].join(" < ")})`;

beforeAll(() => {
  for (const length of [SHORT, LONG]) pages.set(length, land(length));
}, 120_000);
afterAll(() => rmSync(temp, { recursive: true, force: true, maxRetries: 10 }));

describe("a synced page in a long chat", () => {
  it("never makes the server thread read the whole chat", () => {
    const whole = [...pages.get(LONG)!].flatMap(([page, { statements }]) => [...new Set(statements.filter((row) => wholeChat(row.sql)).map(described))].map((read) => `${page}: ${read}`));
    expect(whole, "Ask the sync worker instead (server/thread-sync-v2-worker.ts).").toEqual([]);
  });

  it("costs the server thread the same at any length", () => {
    for (const [page, { statements }] of pages.get(LONG)!) {
      const short = pages.get(SHORT)!.get(page)!.statements;
      const read = (rows: Statement[]) => rows.reduce((sum, row) => sum + 1 + (row.rows ?? 0), 0);
      expect(read(statements), page).toBeLessThan(read(short) * 1.1 + 20);
    }
  });

  it("drops the resumed session only for pages that change the active path", () => {
    for (const landed of pages.values()) {
      expect(Object.fromEntries([...landed].map(([page, { resumable, leaf }]) => [page, `${resumable ? "kept" : "dropped"}, ${leaf}`]))).toEqual({
        "side rows": "kept, tip", "edits off the path": "kept, tip", "rows with children": "kept, tip",
        "edits deep on the path": "dropped, tip", "edits near the newest row": "dropped, tip", "conflict": "dropped, tip", "two heads": "dropped, moved",
        "look back for pictures": "kept, moved",
      });
    }
  });
});
