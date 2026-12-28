import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readThreadEvents } from "./thread-events.ts";
import { appendRotatingLog } from "./rotating-log.ts";

const dirs: string[] = [];
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "omb-thread-events-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const line = (o: unknown) => JSON.stringify(o) + "\n";
const runtime = (event: Record<string, unknown>) => ({ provider: "test", threadId: "t1", ...event });

describe("readThreadEvents", () => {
  it("returns an empty page when neither log exists", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    expect(readThreadEvents({ eventsDir, nativeDir, threadId: "t1" })).toEqual({
      entries: [],
      total: { runtime: 0, native: 0 },
    });
  });

  it("merges runtime and native lines by time, tagging their source", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(runtime({ eventId: "e1", type: "turn.started", createdAt: "2026-08-17T10:00:00.000Z" })) +
        line(runtime({ eventId: "e2", type: "turn.completed", createdAt: "2026-08-17T10:00:02.000Z", ok: true })),
    );
    writeFileSync(
      join(nativeDir, "t1.ndjson"),
      line({ at: "2026-08-17T10:00:01.000Z", dir: "out", source: "claude.sdk.message", msg: { type: "user" } }),
    );
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.total).toEqual({ runtime: 2, native: 1 });
    expect(page.entries.map((e) => [e.kind, e.at])).toEqual([
      ["runtime", "2026-08-17T10:00:00.000Z"],
      ["native", "2026-08-17T10:00:01.000Z"],
      ["runtime", "2026-08-17T10:00:02.000Z"],
    ]);
    // each entry keeps its original record whole under `data`
    expect(page.entries[1]).toMatchObject({ kind: "native", data: { dir: "out", msg: { type: "user" } } });
    expect(page.entries[0]).toMatchObject({ kind: "runtime", data: { eventId: "e1" } });
  });

  it("caps each log to its most recent `limit` lines and reports what it skipped", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    let body = "";
    for (let i = 0; i < 10; i++) {
      body += line(runtime({ eventId: `e${i}`, type: "content.delta", createdAt: `2026-08-17T10:00:${String(i).padStart(2, "0")}.000Z`, streamKind: "assistant_text", delta: String(i) }));
    }
    writeFileSync(join(eventsDir, "t1.ndjson"), body);
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 3 });
    expect(page.entries.map((e) => (e.data as { eventId: string }).eventId)).toEqual(["e7", "e8", "e9"]);
    expect(page.total.runtime).toBe(10);
  });

  it("skips a corrupt line rather than failing the whole read", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(runtime({ eventId: "e1", type: "turn.started", createdAt: "2026-08-17T10:00:00.000Z" })) +
        "{not json\n" +
        line(runtime({ eventId: "e2", type: "turn.completed", createdAt: "2026-08-17T10:00:02.000Z", ok: true })),
    );
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries).toHaveLength(2);
    // `total` is the number of non-empty log lines; malformed records are
    // counted but deliberately absent from the returned entries.
    expect(page.total.runtime).toBe(3);
  });

  it("discards JSON-valid records that do not satisfy the inspector wire contract", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(null) +
        line({ eventId: "incomplete", provider: "claude", threadId: "t1", createdAt: "1", type: "content.delta", streamKind: "assistant_text" }) +
        line({ eventId: "valid", provider: "claude", threadId: "t1", createdAt: "2", type: "content.delta", streamKind: "assistant_text", delta: "ok" }),
    );
    writeFileSync(join(nativeDir, "t1.ndjson"), line(null) + line({ at: "2", dir: "in", source: "claude", msg: {} }));
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries.map((entry) => [entry.kind, (entry.data as { eventId?: string }).eventId])).toEqual([
      ["runtime", "valid"],
      ["native", undefined],
    ]);
    expect(page.total).toEqual({ runtime: 3, native: 2 });
  });

  it("rejects malformed retry telemetry while retaining a valid retry event", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const retry = (eventId: string, attempt: unknown, delayMs: unknown, reason: unknown) =>
      runtime({ eventId, createdAt: eventId, type: "turn.retrying", attempt, delayMs, reason });
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(retry("fractional", 1.5, 1_000, "overloaded")) +
        line(retry("negative-attempt", -1, 1_000, "overloaded")) +
        line(retry("negative-delay", 1, -1, "overloaded")) +
        line(retry("infinite-delay", 1, Number.POSITIVE_INFINITY, "overloaded")) +
        line(retry("missing-reason", 1, 1_000, undefined)) +
        line(retry("valid-retry", 1, 1_000, "overloaded")),
    );

    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries.map((entry) => (entry.data as { eventId: string }).eventId)).toEqual(["valid-retry"]);
  });

  it("keeps a retry with a whole positive maxAttempts or none, and drops a malformed one", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const retry = (eventId: string, maxAttempts?: number | string) =>
      runtime({ eventId, createdAt: "2026-10-26T03:00:00.000Z", type: "turn.retrying", attempt: 2, delayMs: 0, reason: "responseStreamDisconnected", maxAttempts });
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(retry("zero", 0)) +
        line(retry("fractional", 5.5)) +
        line(retry("text", "6")) +
        line(retry("no-total")) +
        line(retry("codex-reconnect", 6)),
    );

    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries).toMatchObject([{ data: { eventId: "no-total" } }, { data: { eventId: "codex-reconnect", maxAttempts: 6 } }]);
  });

  it("keeps a well-formed account rate-limit report and drops malformed ones", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const report = (eventId: string, windows: unknown) =>
      runtime({ eventId, createdAt: eventId, type: "account.rate-limits.updated", windows });
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(report("not-a-list", { id: "seven_day", usedPercent: 76 })) +
        line(report("percent-as-text", [{ id: "seven_day", usedPercent: "76", resetsAt: null }])) +
        line(report("missing-id", [{ usedPercent: 76, resetsAt: null }])) +
        line(
          report("valid-report", [
            { id: "seven_day", usedPercent: 76, resetsAt: 1_790_172_800_000, windowMinutes: 10_080 },
            { id: "five_hour", usedPercent: 12, resetsAt: null },
          ]),
        ),
    );

    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries.map((entry) => (entry.data as { eventId: string }).eventId)).toEqual(["valid-report"]);
  });

  it("keeps walking backward when a corrupt tail record would otherwise consume the limit", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const body = Array.from({ length: 20 }, (_, i) =>
      line(runtime({ eventId: `e${i}`, type: "content.delta", createdAt: `2026-08-17T10:00:${String(i).padStart(2, "0")}.000Z`, streamKind: "assistant_text", delta: String(i) })),
    ).join("");
    writeFileSync(join(eventsDir, "t1.ndjson"), body + "{broken}\n");
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 3 });
    expect(page.entries.map((e) => (e.data as { eventId: string }).eventId)).toEqual(["e17", "e18", "e19"]);
    expect(page.total.runtime).toBe(21);
  });

  it("parses broken records only once and stops at the newest complete page", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const event = (id: string) => line(runtime({ eventId: id, createdAt: id, type: "turn.started" }));
    const large = event("한글🐭".repeat(24_000));
    const torn = Array.from({ length: 100 }, (_, i) => `{"cut":${i},${"x".repeat(2048)}\n`).join("");
    writeFileSync(join(eventsDir, "t1.ndjson"), event("old") + large + event("recent") + torn);
    const parse = vi.spyOn(JSON, "parse");
    const joinBytes = vi.spyOn(Buffer, "concat");
    try {
      const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 2 });
      const calls = parse.mock.calls.map(([raw]) => raw);
      const joined = joinBytes.mock.results.reduce((sum, call) => sum + call.value.length, 0);
      expect(page.total.runtime).toBe(103);
      expect(page.entries.map(entry => entry.at)).toEqual(["recent", "한글🐭".repeat(24_000)]);
      expect(calls).toHaveLength(102);
      expect(calls).not.toContain(event("old").trim());
      expect(joined).toBeLessThanOrEqual(Buffer.byteLength(large + event("recent") + torn));
    } finally {
      parse.mockRestore();
      joinBytes.mockRestore();
    }
  });

  it("normalizes non-finite and fractional limits at the helper boundary", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    writeFileSync(join(eventsDir, "t1.ndjson"), line(runtime({ eventId: "e1", createdAt: "1", type: "turn.started" })) + line(runtime({ eventId: "e2", createdAt: "2", type: "turn.started" })));
    expect(readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: Number.NaN }).entries).toHaveLength(2);
    expect(readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 1.9 }).entries).toHaveLength(1);
  });

  it("updates cached totals from appended bytes and preserves multibyte records across read chunks", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const file = join(eventsDir, "t1.ndjson");
    writeFileSync(file, line(runtime({ eventId: "large", createdAt: "1", type: "turn.started", text: "🐭".repeat(40_000) })));
    expect(readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 2 }).total.runtime).toBe(1);

    appendFileSync(file, line(runtime({ eventId: "latest", createdAt: "2", type: "turn.started" })));
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 2 });
    expect(page.total.runtime).toBe(2);
    expect(page.entries.map((entry) => (entry.data as { eventId: string }).eventId)).toEqual(["large", "latest"]);
    expect((page.entries[0]!.data as { text: string }).text.startsWith("🐭🐭")).toBe(true);
  });

  it("refuses a thread id that could escape the log directory", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    expect(() => readThreadEvents({ eventsDir, nativeDir, threadId: "../bots" })).toThrow(/thread id/);
  });

  it.each(["runtime", "native"] as const)("fills recent %s history from the rotated backup", (kind) => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const file = join(kind === "runtime" ? eventsDir : nativeDir, "t1.ndjson");
    const records = Array.from({ length: 5 }, (_, i) => kind === "runtime"
      ? runtime({ eventId: `e${i}`, createdAt: String(i), type: "turn.started" })
      : { at: String(i), dir: "out", source: "test", msg: i });
    writeFileSync(file, records.slice(0, 4).map(line).join(""));
    readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 3 });
    appendRotatingLog(file, line(records[4]), 1);
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 3 });
    expect(page.entries.map((entry) => entry.data)).toEqual(records.slice(-3));
    expect(page.total[kind]).toBe(5);
  });
});
