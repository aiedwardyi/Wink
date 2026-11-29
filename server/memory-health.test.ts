import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { createMemoryHealthCheck, memoryNotice } from "./memory-health.ts";
import type { MemoryHealth } from "./workspace.ts";

const NOW = new Date(2026, 9, 16, 12).getTime();
const SINCE = new Date(2026, 9, 14, 9).getTime();
const HEALTHY: MemoryHealth = { longLines: 0, orphans: [] };

describe("memoryNotice", () => {
  it("names every problem in one line", () => {
    expect(memoryNotice({ longLines: 26, orphans: ["x.md"] }, { dropped: 4, since: SINCE })).toBe(
      "[Memory check: 26 lines are over 300 bytes; memory/x.md has no pointer line in MEMORY.md; 4 auto notes since 10-14 went to memory/auto-notes-overflow.md because MEMORY.md is full. This session, move details into memory/ side files, one topic each, with a short pointer line in MEMORY.md saying when to read it. Keep every fact and exact value whole. Add the missing pointer lines too. Put pointer lines in the first 200 lines. Use the file edit tool, not scripts. Recheck no original line was lost.]",
    );
  });

  it("keeps only the parts that apply", () => {
    expect(memoryNotice({ longLines: 1, orphans: [] })).toBe(
      "[Memory check: 1 line is over 300 bytes. This session, move details into memory/ side files, one topic each, with a short pointer line in MEMORY.md saying when to read it. Keep every fact and exact value whole. Put pointer lines in the first 200 lines. Use the file edit tool, not scripts. Recheck no original line was lost.]",
    );
    expect(memoryNotice(HEALTHY, { dropped: 1, since: SINCE })).toBe(
      "[Memory check: 1 auto note since 10-14 went to memory/auto-notes-overflow.md because MEMORY.md is full. This session, move details into memory/ side files, one topic each, with a short pointer line in MEMORY.md saying when to read it. Keep every fact and exact value whole. Put pointer lines in the first 200 lines. Use the file edit tool, not scripts. Recheck no original line was lost.]",
    );
    expect(memoryNotice({ longLines: 0, orphans: ["a.md", "b.md"] })).toBe(
      "[Memory check: memory/a.md and memory/b.md have no pointer line in MEMORY.md. This session, add a short pointer line in MEMORY.md for each, saying when to read it. Put pointer lines in the first 200 lines. Use the file edit tool, not scripts. Recheck no original line was lost.]",
    );
    expect(memoryNotice({ longLines: 0, orphans: ["a.md", "b.md", "c.md", "d.md", "e.md"] })).toContain(
      "memory/a.md, memory/b.md, memory/c.md and 2 more have no pointer line in MEMORY.md",
    );
  });

  it("moves details and adds the missing pointers", () => {
    expect(memoryNotice({ longLines: 2, orphans: ["a.md"] })).toBe(
      "[Memory check: 2 lines are over 300 bytes; memory/a.md has no pointer line in MEMORY.md. This session, move details into memory/ side files, one topic each, with a short pointer line in MEMORY.md saying when to read it. Keep every fact and exact value whole. Add the missing pointer lines too. Put pointer lines in the first 200 lines. Use the file edit tool, not scripts. Recheck no original line was lost.]",
    );
  });

  it("asks for when to read a side file whose pointer never says", () => {
    expect(memoryNotice({ longLines: 0, orphans: [], untriggered: ["glasses-v1.md"] })).toBe(
      '[Memory check: memory/glasses-v1.md has a pointer line that never says when to read it. This session, end each of those pointer lines with when to read the file, like "read memory/glasses-v1.md before X". Put pointer lines in the first 200 lines. Use the file edit tool, not scripts. Recheck no original line was lost.]',
    );
  });

  it("is empty for a healthy bot", () => {
    expect(memoryNotice(HEALTHY)).toBe("");
    expect(memoryNotice(HEALTHY, undefined)).toBe("");
  });
});

describe("createMemoryHealthCheck", () => {
  it("shows the notice once per session and only while it holds", () => {
    let health: MemoryHealth = { longLines: 2, orphans: [] };
    const check = createMemoryHealthCheck({ health: () => health, dropped: () => undefined, now: () => NOW });
    expect(check.take("bot", "t1", undefined)).toBe("");
    check.refresh("bot");
    expect(check.take("bot", "t1", undefined)).toContain("2 lines are over 300 bytes");
    check.settled("bot", "t1", { sessionId: "s1" });
    expect(check.take("bot", "t1", { sessionId: "s1" })).toBe("");
    expect(check.take("bot", "t1", { sessionId: "s2" })).toContain("Memory check");
    health = HEALTHY;
    check.settled("bot", "t1", { sessionId: "s3" });
    expect(check.take("bot", "t1", { sessionId: "s4" })).toBe("");
  });

  it("names the overflow file again in a fresh session after compaction", () => {
    const check = createMemoryHealthCheck({ health: () => HEALTHY, dropped: () => ({ dropped: 2, since: SINCE }), now: () => NOW });
    check.refresh("bot");
    expect(check.take("bot", "t1", { sessionId: "s1" })).toContain("2 auto notes since 10-14 went to memory/auto-notes-overflow.md");
    check.settled("bot", "t1", { sessionId: "s1" });
    expect(check.take("bot", "t1", { sessionId: "s1" })).toBe("");
    expect(check.take("bot", "t1", { sessionId: "s2" })).toContain("memory/auto-notes-overflow.md");
  });

  it("refreshAll reads nothing on the calling turn", async () => {
    const health = vi.fn(() => ({ longLines: 2, orphans: [] }));
    const check = createMemoryHealthCheck({ health, dropped: () => undefined, now: () => NOW });
    const done = check.refreshAll(["a", "b"]);
    expect(health).not.toHaveBeenCalled();
    await done;
    expect(health.mock.calls).toEqual([["a"], ["b"]]);
    expect(check.take("b", "t1", undefined)).toContain("Memory check");
  });

  it("lets a failed read reach the caller", () => {
    const check = createMemoryHealthCheck({ health: () => { throw new Error("read failed"); }, dropped: () => undefined, now: () => NOW });
    expect(() => check.refresh("bot")).toThrow("read failed");
  });

  it("take reads only the cached notice", () => {
    const health = vi.fn(() => ({ longLines: 2, orphans: [] }));
    const dropped = vi.fn(() => undefined);
    const check = createMemoryHealthCheck({ health, dropped, now: () => NOW });
    check.refresh("bot");
    health.mockClear();
    dropped.mockClear();
    expect(check.take("bot", "t1", { sessionId: "s1" })).toContain("Memory check");
    expect(check.take("bot", "t2", { sessionId: "s1" })).toContain("Memory check");
    expect(check.take("bot", "t1", { sessionId: "s1" })).toBe("");
    expect(health).not.toHaveBeenCalled();
    expect(dropped).not.toHaveBeenCalled();
  });
});

describe("memory check refresh sites", () => {
  it("refreshes the check after a Memory box save", () => {
    const bots = readFileSync(new URL("./bot-routes.ts", import.meta.url), "utf8");
    expect(bots).toMatch(/const saved = saveMemoryFile\(m\[1\], parsed\.data\.text, parsed\.data\.baseRevision\);\s*if \(saved\.conflict\) return json\(res, 409[^;]*;\s*deps\.noteTalked\(m\[1\]\);\s*memoryHealthCheck\.refresh\(m\[1\]\);/);
  });

  it("refreshes the check and page only when sync pulled or conflicted", () => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const sync = index.slice(index.indexOf("async function syncMemoryPass("), index.indexOf("async function syncMemoryOnce("));
    expect(sync).toContain("const results = syncBotMemory(");
    expect(sync).toMatch(/if \(Object\.values\(results\)\.some\(\(result\) => result === "pulled" \|\| result === "conflict"\)\) \{\s*memoryHealthCheck\.refresh\(botId\);\s*broadcast\(\{ kind: "memory.changed", botId \}\);\s*\}/);
  });
});
