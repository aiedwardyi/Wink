import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { DATA_DIR } from "./config.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import { pickMark, renderResting, RESTING_FILE } from "./note-rest.ts";
import { applyPicks, currentPicks, PICKS_FILE, REST } from "./picks.ts";
import { parseJson } from "./schema.ts";
import { ensureWorkspace, restingNow, workspaceDir } from "./workspace.ts";

const phrases = Array.from({ length: 18 }, (_, n) => `foyer${n} glare${n}`);
Object.assign(REST, { bytes: 0, newest: 50 });
const logRow = z.object({ botId: z.string(), fired: z.boolean(), reason: z.string(), cut: z.number().optional() });

async function fixture() {
  const botId = randomUUID();
  ensureWorkspace(botId);
  const save = (name: string, text: string) => writeFileSync(join(workspaceDir(botId), "memory", name), text);
  const text = applyPicks("", Array.from({ length: REST.newest + phrases.length }, (_, n) => ({
    kind: "pick" as const, key: `Panel ${n}`, picked: `Material ${n} selected`, said: "", at: Date.UTC(2026, 10, 2, 0, n),
  })))!.text;
  const lines = currentPicks(text).map((entry, n) => ({
    kind: "pick" as const, id: entry.id, text: `${entry.key}: ${entry.picked}`, why: "small-unused" as const,
    back: false, mark: pickMark(entry), about: `sign ${n}`, keys: [phrases[n] ?? `lobby ${n}`],
  }));
  save(PICKS_FILE, text);
  save(RESTING_FILE, renderResting([{ runId: "night-1-choices", at: Date.now(), lines }]));
  expect(restingNow(botId)).toHaveLength(phrases.length);
  const path = join(DATA_DIR, `${botId}.md`);
  writeFileSync(path, [`- ${phrases[0]} north entrance`, "- silver sparrow parcel", ...Array.from({ length: 120 }, (_, n) => `- Filler kettle${n} harbor${n} note`)].join("\n"));
  let tick = 0;
  let delay = 0;
  const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => path, clock: () => tick++ ? delay : 0 });
  await lookup.refresh(botId);
  const ask = (query: string, ms: number) => {
    tick = 0;
    delay = ms;
    return lookup.take(botId, "t", "c", query).join("\n");
  };
  const logs = async () => {
    await setImmediate();
    return readFileSync(join(DATA_DIR, "lookup-log.jsonl"), "utf8").trim().split("\n").map((line) => logRow.parse(parseJson(line))).filter((entry) => entry.botId === botId);
  };
  return { ask, logs };
}

describe("a slow first lookup", () => {
  it("finds all 18 rested choices when the first clock check is 26 ms late", async () => {
    const { ask } = await fixture();
    const found = (ms: number) => phrases.filter((query, n) => ask(query, ms).includes(`Material ${n} selected`)).length;
    const slow = found(26);
    expect(found(0)).toBe(18);
    expect(slow).toBe(18);
  });

  it("counts the cut in the log even when a choice reaches the turn", async () => {
    const { ask, logs } = await fixture();
    const slow = ask(phrases[0]!, 26);
    expect(ask(phrases[0]!, 0)).toContain("north entrance");
    const rows = await logs();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.cut).toBeGreaterThan(0);
    expect(rows[0]?.fired).toBe(true);
    expect(rows[1]?.cut ?? 0).toBe(0);
    expect(slow).toContain("Material 0 selected");
    expect(slow).not.toContain("north entrance");
  });

  it("keeps the 25 ms deadline for ordinary notes", async () => {
    const { ask, logs } = await fixture();
    expect(ask("silver sparrow", 26)).toBe("");
    expect(ask("silver sparrow", 25)).toContain("silver sparrow parcel");
    const rows = await logs();
    expect(rows[0]).toMatchObject({ fired: false, reason: "budget" });
    expect(rows[0]?.cut).toBeGreaterThan(0);
    expect(rows[1]?.cut ?? 0).toBe(0);
  });
});
