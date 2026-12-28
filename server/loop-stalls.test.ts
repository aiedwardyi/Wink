import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

import { expect, it, vi } from "vitest";
import { loopStallsDuring, watchLoopStalls } from "./loop-stalls.ts";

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
    for (const { n } of rows.iterate(input)) if (n === 2_500) break;
    vi.advanceTimersByTime(1_000);
    expect(clock.mock.calls.length).toBeLessThan(10);
    expect(warn).toHaveBeenCalledOnce();
    expect(loopStallsDuring(Date.now() - 2_000, Date.now())[0]?.cause).toContain("2500 ms in SELECT read_row()");
    expect([...rows.iterate(input)]).toHaveLength(4_000);
  } finally {
    db.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
