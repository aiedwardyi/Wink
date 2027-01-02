import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./tries-summary.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "wink-tries-summary-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const row = (kind, check, episode, n, result, at) => ({ ts: new Date(1_700_000_000_000 + at * 1000).toISOString(), bot: "bot-1", chat: "t", runId: `r${at}`, episode, try: n, expected: kind === "live-verify" ? 0 : "pass", got: result === "HIT" ? (kind === "live-verify" ? 0 : "pass") : result === "MISS" ? (kind === "live-verify" ? 2 : "fail") : null, fixed: false, status: "completed", files: [], kind, check, result });

it("prints tries, HIT/MISS/NO-READING, first-try success and repeated misses, reading only the folder it is given", () => {
  const dir = join(root, "data");
  mkdirSync(join(dir, "verify-tries"), { recursive: true });
  const rows = [
    row("test", "pnpm test", "a", 1, "HIT", 1),
    row("test", "pnpm test", "b", 1, "MISS", 2), row("test", "pnpm test", "b", 2, "MISS", 3), row("test", "pnpm test", "b", 3, "HIT", 4),
    row("pr", "build", "c", 1, "MISS", 5), row("pr", "build", "c", 2, "HIT", 6),
    row("test", "pnpm lint", "d", 1, "NO-READING", 7),
  ];
  // an older Live Verify row, saved before rows named their result
  const legacy = { ts: new Date(1_700_000_010_000).toISOString(), bot: "bot-1", chat: "t", runId: "v1", episode: "e", try: 1, expected: 0, got: 3, fixed: false, status: "completed", files: ["site/index.html"] };
  writeFileSync(join(dir, "verify-tries", "bot-1.ndjson"), [...rows, legacy].map(each => JSON.stringify(each)).join("\n") + "\nnot json\n");
  const run = spawnSync(process.execPath, [SCRIPT, dir], { windowsHide: true, encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);
  expect(JSON.parse(run.stdout)).toEqual({
    "bot-1": {
      tries: 8, hit: 3, miss: 4, noReading: 1, problems: 5,
      firstTry: { fixes: 3, worked: 2, rate: 0.67 },
      repeatedMisses: [{ kind: "test", check: "pnpm test", misses: 2 }],
    },
  });
});

it("refuses to run without a folder", () => {
  const run = spawnSync(process.execPath, [SCRIPT], { windowsHide: true, encoding: "utf8" });
  expect(run.status).not.toBe(0);
});
