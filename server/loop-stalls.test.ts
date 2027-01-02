import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

import { expect, it, vi } from "vitest";
import { loopStallsDuring, watchLoopStalls } from "./loop-stalls.ts";
import { runTestNode } from "./testing/harness-auth.ts";

it.each(["compute", "wait", "collect"])("reports a freeze from %s and leaves its cause alone", async (kind) => {
  const file = JSON.stringify(new URL("./loop-stalls.ts", import.meta.url).href);
  const run = await runTestNode(["--expose-gc", "--input-type=module", "-e", `
    import { noteLoopRequest, onLoopStall, watchLoopStalls } from ${file};
    const kind = ${JSON.stringify(kind)};
    const { port1 } = new MessageChannel();
    port1.ref();
    const seen = new Promise(resolve => onLoopStall(resolve));
    watchLoopStalls();
    noteLoopRequest(kind);
    const end = performance.now() + 2100;
    if (kind === "wait") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100);
    else while (performance.now() < end) { if (kind === "collect") global.gc(); }
    console.log((await seen).cause);
    port1.close();
  `]);
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout.trim()).toBe(kind);
  const line = /^\[loop-stall\] \d+ ms \(cpu (\d+), gc (\d+), faults (\d+)\): (\w+)$/m.exec(run.stderr);
  expect(line?.[4], run.stderr).toBe(kind);
  if (kind === "compute") expect(Number(line![1])).toBeGreaterThan(500);
  if (kind === "wait") expect(Number(line![1])).toBeLessThan(300);
  expect(Number(line![2]) > 100).toBe(kind === "collect");
});

it.each(["another thread works", "the work ended before it"])("says the server waited when %s", async (kind) => {
  const file = JSON.stringify(new URL("./loop-stalls.ts", import.meta.url).href);
  const run = await runTestNode(["--input-type=module", "-e", `
    import { setImmediate as turn } from "node:timers/promises";
    import { Worker } from "node:worker_threads";
    import { onLoopStall, watchLoopStalls } from ${file};
    const busy = ${JSON.stringify(kind)} === "another thread works"
      ? new Worker("require('node:worker_threads').parentPort.postMessage(1); const end = Date.now() + 4000; while (Date.now() < end);", { eval: true, execArgv: [] }) : undefined;
    if (busy) await new Promise(resolve => busy.once("message", resolve));
    const { port1 } = new MessageChannel();
    port1.ref();
    const seen = new Promise(resolve => onLoopStall(resolve));
    watchLoopStalls();
    const end = performance.now() + 900;
    while (!busy && performance.now() < end) await turn();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100);
    await seen;
    await busy?.terminate();
    port1.close();
  `]);
  expect(run.status, run.stderr).toBe(0);
  expect(Number(/^\[loop-stall\] \d+ ms \(cpu (\d+),/m.exec(run.stderr)?.[1]), run.stderr).toBeLessThan(400);
});

it("names a slow scan even when the first match ends it, without a clock read per row", () => {
  vi.useFakeTimers();
  const db = new DatabaseSync(":memory:");
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    watchLoopStalls();
    db.function("read_row", () => ++elapsed);
    const rows = db.prepare("SELECT read_row() AS n FROM json_each(?)");
    const input = JSON.stringify(Array(4_000).fill(0));
    function readMessages() { for (const { n } of rows.iterate(input)) if (n === 2_500) break; }
    function loadThread() { readMessages(); }
    function startChat() { loadThread(); }
    function openWindow() { startChat(); }
    openWindow();
    vi.advanceTimersByTime(1_000);
    expect(clock.mock.calls.length).toBeLessThan(10);
    expect(warn).toHaveBeenCalledOnce();
    expect(loopStallsDuring(Date.now() - 2_000, Date.now())[0]?.cause).toBe("2500 ms in SELECT read_row() AS n FROM json_each(?)");
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain("loop-stalls.test.ts");
    expect(line).toMatch(/readMessages.*loadThread.*startChat/);
    expect(line).not.toContain("openWindow");
    expect([...rows.iterate(input)]).toHaveLength(4_000);
  } finally {
    db.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
