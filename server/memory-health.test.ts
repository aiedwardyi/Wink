import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { createMemoryHealthCheck, memoryNotice } from "./memory-health.ts";
import type { MemoryHealth } from "./workspace.ts";

const NOW = new Date(2026, 9, 16, 12).getTime();
const HEALTHY: MemoryHealth = { longLines: 0, orphans: [] };

describe("memoryNotice", () => {
  it("names every problem in one line", () => {
    expect(memoryNotice({ longLines: 26, orphans: ["x.md"], untriggered: ["y.md"] })).toBe(
      "[Memory check: 26 lines are over 300 bytes; memory/x.md has no pointer line in MEMORY.md; memory/y.md has a pointer line that never says when to read it. This session, move details into memory/ side files, one topic each, with a short pointer line in MEMORY.md saying when to read it. Keep every fact and exact value whole. Add the missing pointer lines too. This session, end each of those pointer lines with when to read the file, like \"read memory/y.md before X\". Put pointer lines near the top. Use the file edit tool, not scripts. Recheck no original line was lost.]",
    );
  });

  it("keeps only the parts that apply", () => {
    expect(memoryNotice({ longLines: 1, orphans: [] })).toBe(
      "[Memory check: 1 line is over 300 bytes. This session, move details into memory/ side files, one topic each, with a short pointer line in MEMORY.md saying when to read it. Keep every fact and exact value whole. Put pointer lines near the top. Use the file edit tool, not scripts. Recheck no original line was lost.]",
    );
    expect(memoryNotice({ longLines: 0, orphans: ["a.md", "b.md"] })).toBe(
      "[Memory check: memory/a.md and memory/b.md have no pointer line in MEMORY.md. This session, add a short pointer line in MEMORY.md for each, saying when to read it. Put pointer lines near the top. Use the file edit tool, not scripts. Recheck no original line was lost.]",
    );
    expect(memoryNotice({ longLines: 0, orphans: ["a.md", "b.md", "c.md", "d.md", "e.md"] })).toContain(
      "memory/a.md, memory/b.md, memory/c.md and 2 more have no pointer line in MEMORY.md",
    );
  });

  it("moves details and adds the missing pointers", () => {
    expect(memoryNotice({ longLines: 2, orphans: ["a.md"] })).toBe(
      "[Memory check: 2 lines are over 300 bytes; memory/a.md has no pointer line in MEMORY.md. This session, move details into memory/ side files, one topic each, with a short pointer line in MEMORY.md saying when to read it. Keep every fact and exact value whole. Add the missing pointer lines too. Put pointer lines near the top. Use the file edit tool, not scripts. Recheck no original line was lost.]",
    );
  });

  it("asks for when to read a side file whose pointer never says", () => {
    expect(memoryNotice({ longLines: 0, orphans: [], untriggered: ["glasses-v1.md"] })).toBe(
      '[Memory check: memory/glasses-v1.md has a pointer line that never says when to read it. This session, end each of those pointer lines with when to read the file, like "read memory/glasses-v1.md before X". Put pointer lines near the top. Use the file edit tool, not scripts. Recheck no original line was lost.]',
    );
  });

  it("is empty for a healthy bot", () => {
    expect(memoryNotice(HEALTHY)).toBe("");
  });
});

describe("createMemoryHealthCheck", () => {
  it("shows the notice once per session and only while it holds", () => {
    let health: MemoryHealth = { longLines: 2, orphans: [] };
    const check = createMemoryHealthCheck({ health: () => health, now: () => NOW });
    expect(check.take("bot", "t1", undefined)).toBe("");
    check.refresh("bot");
    const marks: Array<() => void> = [];
    expect(check.take("bot", "fallback", "old", [])).toContain("2 lines are over 300 bytes");
    expect(check.take("bot", "fallback", "old", marks)).toContain("2 lines are over 300 bytes");
    for (const mark of marks) mark();
    check.settled("bot", "fallback", "new");
    expect(check.take("bot", "fallback", "new", [])).toBe("");
    expect(check.take("bot", "t1", undefined)).toContain("2 lines are over 300 bytes");
    check.settled("bot", "t1", { sessionId: "s1" });
    expect(check.take("bot", "t1", { sessionId: "s1" })).toBe("");
    expect(check.take("bot", "t1", { sessionId: "s2" })).toContain("Memory check");
    health = HEALTHY;
    check.settled("bot", "t1", { sessionId: "s3" });
    expect(check.take("bot", "t1", { sessionId: "s4" })).toBe("");
  });

  it("names a side file again in a fresh session after compaction", () => {
    const check = createMemoryHealthCheck({ health: () => ({ longLines: 0, orphans: ["x.md"] }), now: () => NOW });
    check.refresh("bot");
    expect(check.take("bot", "t1", { sessionId: "s1" })).toContain("memory/x.md has no pointer line in MEMORY.md");
    check.settled("bot", "t1", { sessionId: "s1" });
    expect(check.take("bot", "t1", { sessionId: "s1" })).toBe("");
    expect(check.take("bot", "t1", { sessionId: "s2" })).toContain("memory/x.md");
  });

  it("refreshAll reads nothing on the calling turn", async () => {
    const health = vi.fn(() => ({ longLines: 2, orphans: [] }));
    const check = createMemoryHealthCheck({ health, now: () => NOW });
    const done = check.refreshAll(["a", "b"]);
    expect(health).not.toHaveBeenCalled();
    await done;
    expect(health.mock.calls).toEqual([["a"], ["b"]]);
    expect(check.take("b", "t1", undefined)).toContain("Memory check");
  });

  it("take reads only the cached notice", () => {
    const health = vi.fn(() => ({ longLines: 2, orphans: [] }));
    const check = createMemoryHealthCheck({ health, now: () => NOW });
    check.refresh("bot");
    health.mockClear();
    expect(check.take("bot", "t1", { sessionId: "s1" })).toContain("Memory check");
    expect(check.take("bot", "t2", { sessionId: "s1" })).toContain("Memory check");
    expect(check.take("bot", "t1", { sessionId: "s1" })).toBe("");
    expect(health).not.toHaveBeenCalled();
  });
});

describe("memory check refresh sites", () => {
  it("refreshes the check after a Memory box save", () => {
    const bots = readFileSync(new URL("./bot-routes.ts", import.meta.url), "utf8");
    expect(bots).toMatch(/const saved = saveMemoryFile\(m\[1\], parsed\.data\.text, parsed\.data\.baseRevision\);\s*if \(saved\.conflict\) return json\(res, 409[^;]*;\s*deps\.noteTalked\(m\[1\]\);\s*memoryHealthCheck\.refresh\(m\[1\]\);\s*void deps\.refreshLookup\(m\[1\]\);/);
  });

  it("refreshes the check, recall and page only when sync pulled or conflicted", () => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const sync = index.slice(index.indexOf("async function syncMemoryPass("), index.indexOf("async function syncMemoryOnce("));
    expect(sync).toContain("const results = syncBotMemory(");
    expect(sync).toMatch(/if \(Object\.values\(results\)\.some\(\(result\) => result === "pulled" \|\| result === "conflict"\)\) \{\s*memoryHealthCheck\.refresh\(botId\);\s*void memoryLookup\.refresh\(botId, true\);\s*broadcast\(\{ kind: "memory.changed", botId \}\);\s*\}/);
  });
});
