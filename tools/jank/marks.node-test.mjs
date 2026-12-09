import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeRun } from "./report.mjs";

// Canned trace: three Code clicks 14-17 ms after their marks, then a trailing
// close 1,572 ms after the last mark with a different interaction id. On
// 9ab5ff4a1 the close folds into a Code row; fixed, it is listed unmarked.
const T0 = 1_000_000;
const GAP = 2_000_000;
const CLOSE_AFTER_LAST = 1_572_000;

const mark = (label, ts) => ({ ph: "I", name: `jank:${label}`, pid: 1, tid: 1, ts });
const tap = (start, ms, id) => ({ ph: "b", name: "EventTiming", pid: 1, tid: 1, ts: start, args: { data: { type: "click", duration: ms, interactionId: id } } });
const press = (start, ms, id) => ({ ph: "b", name: "EventTiming", pid: 1, tid: 1, ts: start, args: { data: { type: "pointerdown", duration: ms, interactionId: id } } });

function cannedDir() {
  const events = [];
  for (let i = 0; i < 3; i++) {
    const start = T0 + i * GAP;
    events.push(mark("tab:code", start));
    events.push(press(start + 14_000, 15, 11 + i));
    events.push(tap(start + 17_000, 15, 11 + i));
    events.push(mark("tab:code:end", start + 30_000));
  }
  const close = T0 + 2 * GAP + CLOSE_AFTER_LAST;
  events.push(press(close, 40, 99));
  events.push(tap(close + 1_000, 40, 99));
  const dir = mkdtempSync(join(tmpdir(), "jank-marks-"));
  writeFileSync(join(dir, "run.json"), JSON.stringify({ order: [] }));
  writeFileSync(join(dir, "page.json"), JSON.stringify({ et: [], loaf: [], probe: [], marks: [] }));
  writeFileSync(join(dir, "trace-a.json"), JSON.stringify({ traceEvents: events }));
  return dir;
}

test("trailing close is unmarked, not counted as the last tab", async () => {
  const dir = cannedDir();
  const summary = await analyzeRun(dir, { ui: dir, root: dir });
  const samples = JSON.parse(readFileSync(join(dir, "samples.json"), "utf8"));
  assert.equal(samples.filter((s) => s.action.startsWith("tab:code")).length, 3);
  assert.ok(samples.every((s) => !s.action.endsWith(":end")));
  assert.equal(summary.t1ByAction["tab:code"].n, 3);
  assert.equal(summary.unmarked.length, 1);
  assert.equal(summary.unmarked[0].types, "pointerdown,click");
  assert.equal(summary.unmarked[0].ms, 40);
  assert.equal(summary.unmarked[0].at, (2 * GAP + CLOSE_AFTER_LAST) / 1000);
});

test("in-window clicks keep their measured ms", async () => {
  const dir = cannedDir();
  await analyzeRun(dir, { ui: dir, root: dir });
  const samples = JSON.parse(readFileSync(join(dir, "samples.json"), "utf8"));
  assert.deepEqual(samples.map((s) => s.ms), [15, 15, 15]);
});
