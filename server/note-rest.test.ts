import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { buildBrief } from "./live-call.ts";
import { sha8 } from "./memory-clean.ts";
import { backNow, mergeResting, parseResting, pickMark, renderResting, restingItems, restingPicks, restLost, salvageResting, standing, type RestLine, type RestNight } from "./note-rest.ts";
import { applyPicks, currentPicks, picksBlock, PICKS_PROMPT_TOKENS } from "./picks.ts";
import type { BotRecord } from "./store.ts";
import { withSystemChanges } from "./turn-context.ts";
import { memoryHealth, memorySystemPrompt, picksPrompt, restingNow, returnedSince, workspaceDir, writeMemoryFile } from "./workspace.ts";

const NOW = Date.UTC(2026, 11, 20, 3, 12, 45);
const DAY = 24 * 60 * 60_000;
const NIGHT = NOW + DAY;

const pick = (key: string, picked: string, at: number) => ({ kind: "pick" as const, key, picked, said: picked, at });
const timeline = applyPicks("", [
  pick("Sidebar width", "240 px", NOW - 60 * DAY),
  pick("Merge the login fix", "Yes, go ahead", NOW - 50 * DAY),
  pick("Card corners", "Round | soft", NOW - 40 * DAY),
  { kind: "goal", key: "Launch", goal: "Ship the beta in January", at: NOW - 30 * DAY },
])!.text;
const entry = (key: string, text = timeline) => currentPicks(text).find((each) => each.key === key)!;
const rests = (key: string, text = timeline): RestLine => {
  const { id, picked } = entry(key, text);
  return { back: false, kind: "pick", id, mark: pickMark(entry(key, text)), text: `${key}: ${picked}`, why: "small-unused", lastUsed: "2026-11-02" };
};
const night = (runId: string, lines: RestLine[], at = NIGHT, undoneAt?: number): RestNight => ({ runId, at, lines, ...(undoneAt ? { undoneAt } : {}) });
const NOTE: RestLine = { back: false, kind: "note", id: "3fa9c1d2", mark: "00000000", text: "- Likes tea | green, not black  (noted 2026-10-01)", why: "small-unused" };

describe("the rest list file", () => {
  it("reads back what it wrote, one readable line per item under its night", () => {
    const nights = [night("a1b2c3d4", [rests("Card corners"), NOTE]), night("b2c3d4e5", [{ ...rests("Card corners"), back: true }], NIGHT + DAY, NIGHT + 2 * DAY)];
    const text = renderResting(nights);
    expect(parseResting(text)).toEqual(nights);
    expect(text).toContain("## 2026-12-21 03:12:45 UTC (run a1b2c3d4)\n- rests: pick ");
    expect(text).toContain("| Card corners: Round | soft | small-unused | last used 2026-11-02\n");
    expect(text).toContain("| - Likes tea | green, not black  (noted 2026-10-01) | small-unused | last used never\n");
    expect(text).toContain("(run b2c3d4e5), undone 2026-12-23 03:12:45 UTC\n- loads again: pick ");
  });

  it("gives a line the newest last use any of its rows names, also a row another PC wrote", () => {
    const line = rests("Card corners");
    const never = { ...line };
    delete never.lastUsed;
    const both = parseResting(mergeResting(renderResting([night("a1b2c3d4", [line])]), renderResting([night("a1b2c3d4", [never])])))!;
    expect([...standing(both).values()]).toEqual([line]);
    const again = night("b2c3d4e5", [{ ...line, lastUsed: "2026-12-20" }], NIGHT + DAY);
    expect([...standing([...both, again]).values()]).toEqual([{ ...line, lastUsed: "2026-12-20" }]);
  });

  it("hands on when an undone return was made, and only while it is undone", () => {
    const line = rests("Card corners");
    // the day it names can be the day of a later use too, once a flight moved both
    const back = night("b2c3d4e5", [{ ...line, back: true, lastUsed: "2026-12-20" }], NIGHT + DAY, NIGHT + 2 * DAY);
    expect([...standing([night("a1b2c3d4", [line]), back]).values()]).toEqual([{ ...line, undone: NIGHT + DAY }]);
    expect([...standing([night("a1b2c3d4", [line]), { ...back, at: NIGHT + 9 * DAY }]).values()]).toEqual([{ ...line, undone: NIGHT + 2 * DAY }]);
    delete back.undoneAt;
    expect([...standing([night("a1b2c3d4", [line]), back]).values()]).toEqual([{ ...line, back: true, lastUsed: "2026-12-20" }]);
  });

  it("reads a file cut anywhere, or with a line it does not know, as no list", () => {
    const text = renderResting([night("a1b2c3d4", [rests("Card corners"), NOTE])]);
    for (let end = 0; end < text.trimEnd().length; end += 1) expect(parseResting(text.slice(0, end))).toBeNull();
    expect(parseResting(text.replace("- rests: note", "- rest: note"))).toBeNull();
    expect(parseResting("<<<<<<< mine\n" + text)).toBeNull();
    expect(parseResting(text.replaceAll("\n", "\r\n"))).toHaveLength(1);
  });

  it("joins two PCs' lists without losing an item, the same both ways", () => {
    const shared = night("a1b2c3d4", [rests("Card corners")]);
    const mine = renderResting([shared, night("b2c3d4e5", [rests("Sidebar width")], NIGHT + DAY)]);
    const theirs = renderResting([{ ...shared, undoneAt: NIGHT + DAY }, night("c3d4e5f6", [NOTE], NIGHT + 2 * DAY)]);
    const both = mergeResting(mine, theirs);
    expect(mergeResting(theirs, mine)).toBe(both);
    expect(parseResting(both)).toEqual([{ ...shared, undoneAt: NIGHT + DAY }, night("b2c3d4e5", [rests("Sidebar width")], NIGHT + DAY), night("c3d4e5f6", [NOTE], NIGHT + 2 * DAY)]);
    // a torn copy still gives up the lines it holds, and the joined list stays torn: the next night loads them again
    const torn = mergeResting(mine.slice(0, -20), theirs);
    expect(torn).toBe(mergeResting(theirs, mine.slice(0, -20)));
    expect(parseResting(torn)).toBeNull();
    expect(salvageResting(torn).nights.map(({ runId, lines }) => [runId, lines.length])).toEqual([["a1b2c3d4", 1], ["b2c3d4e5", 0], ["c3d4e5f6", 1]]);
  });
});

describe("a note that should load and is in no file", () => {
  const listed = (text: string) => renderResting([night("a1b2c3d4", [{ ...NOTE, id: sha8(text), text }]), night("b2c3d4e5", [{ ...NOTE, id: sha8(text), text, back: true }], NIGHT + DAY)]);
  const resting = (list: string, memory: string) => restingItems("", memory, parseResting(list)!).map(({ text }) => text);

  it.each([
    ["- 09:15 ferry to Pine Island", "- 09:45 train to Willow Park"],
    ["- https://docs.example.com has the plan", "- https://shop.example.com sells the parts"],
    ["- C:\\Work is backed up every night", "- C:\\Games is not backed up"],
  ])("rests again although another note starts alike: %s", (lost, other) => {
    expect(resting(restLost(listed(lost), [other]), other)).toEqual([lost]);
  });

  it.each(["- Ferry to Pine Island: ", "- Docs: https://docs.example.com/"])("stays out when a note about the same thing took its place: %s", (label) => {
    const now = `${label}09:45`;
    expect(resting(restLost(listed(`${label}09:15`), [now]), now)).toEqual([]);
  });

  it.each([
    ["rests again when both stood in one copy", ["- Travel: ferry to Pine Island\n- Travel: train to Willow Park"], ["- Travel: ferry to Pine Island"]],
    ["stays out when no copy had both", ["- Travel: ferry to Pine Island", "- Travel: train to Willow Park"], []],
  ])("%s, another note under the same label", (_, copies, expected) => {
    const now = "- Travel: train to Willow Park";
    expect(resting(restLost(listed("- Travel: ferry to Pine Island"), [now], copies), now)).toEqual(expected);
  });
});

describe("which choices rest", () => {
  const ids = (text: string, nights: RestNight[]) => [...restingPicks(text, nights)];

  it("rests a choice until a later night brings it back or its night is undone", () => {
    const line = rests("Sidebar width");
    expect(ids(timeline, [night("a1b2c3d4", [line])])).toEqual([line.id]);
    expect(ids(timeline, [night("a1b2c3d4", [line]), night("b2c3d4e5", [{ ...line, back: true }], NIGHT + DAY)])).toEqual([]);
    expect(ids(timeline, [night("a1b2c3d4", [line]), night("b2c3d4e5", [{ ...line, back: true }], NIGHT + DAY, NIGHT + 2 * DAY)])).toEqual([line.id]);
    expect(ids(timeline, [night("a1b2c3d4", [line], NIGHT, NIGHT + DAY)])).toEqual([]);
  });

  it("brings a choice back at once, also after a clock that ran ahead was set right", () => {
    const nights = [night("a1b2c3d4", [rests("Card corners")])];
    expect(restingPicks(timeline, backNow(nights, nights[0]!.lines, NIGHT + DAY))).toEqual(new Set());
    const text = renderResting(backNow(nights, nights[0]!.lines, NIGHT - DAY));
    expect(restingPicks(timeline, parseResting(text)!)).toEqual(new Set());
  });

  it("loads a choice again the moment the person changes it", () => {
    const line = rests("Sidebar width");
    const tweaked = applyPicks(timeline, [{ kind: "tweak", key: "Sidebar width", said: "a bit wider on big screens", at: NIGHT + DAY }])!.text;
    const replaced = applyPicks(timeline, [pick("Sidebar width", "280 px", NIGHT + DAY)])!.text;
    for (const text of [tweaked, replaced]) {
      expect(ids(text, [night("a1b2c3d4", [line])])).toEqual([]);
      expect(picksBlock(text, Infinity, NIGHT + DAY, restingPicks(text, [night("a1b2c3d4", [line])]))).toBe(picksBlock(text, Infinity, NIGHT + DAY));
    }
  });

  it("never rests a goal", () => {
    const goal = { ...rests("Sidebar width"), id: /^## (.+?) \| Launch/m.exec(timeline)![1]! };
    expect(ids(timeline, [night("a1b2c3d4", [goal])])).toEqual([]);
  });

  it("leaves the choices out of the full block and the call block, with one line saying how many rest", () => {
    const some = restingPicks(timeline, [night("a1b2c3d4", [rests("Sidebar width"), rests("Merge the login fix")])]);
    const full = picksBlock(timeline, Infinity, NOW, some);
    expect(full).not.toContain("Sidebar width");
    expect(full).toContain("Ship the beta in January");
    expect(full).toMatch(/Card corners .*\n\[2 older choices rest in memory\/decisions\.md\. Search there before you say something was never decided\.\]$/);
    const call = picksBlock(timeline, PICKS_PROMPT_TOKENS, NOW, some);
    expect(call).not.toMatch(/Sidebar width|login fix/);
    expect(call).toContain("[2 older choices rest in memory/decisions.md.");
    const one = picksBlock(timeline, Infinity, NOW, restingPicks(timeline, [night("a1b2c3d4", [rests("Sidebar width")])]));
    expect(one).toContain("[1 older choice rests in memory/decisions.md.");
  });
});

describe("what a bot's prompt loads", () => {
  let bot: string;
  let seq = 0;
  const memoryFile = (name: string, text: string) => {
    const path = join(workspaceDir(bot), "memory", name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const setMode = (mode?: string) => writeFileSync(join(DATA_DIR, "dream-live.json"), JSON.stringify({ bots: mode ? { [bot]: mode } : {} }));
  const list = (...nights: RestNight[]) => memoryFile("resting.md", renderResting(nights));
  const prompt = (delivered?: string, ownerTurn = true) => memorySystemPrompt(bot, false, true, ownerTurn, delivered);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    bot = `note-rest-${++seq}`;
    writeMemoryFile(bot, "# Memory\n\n- Works in Lisbon\n- Uses pnpm\n");
    memoryFile("decisions.md", timeline);
    setMode("live");
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(join(DATA_DIR, "dream-live.json"), { force: true });
  });

  it("does not call a note resting that loads, or a choice the person changed", () => {
    const note = (text: string): RestLine => ({ back: false, kind: "note", id: sha8(text), mark: "00000000", text, why: "small-unused" });
    list(night("a1b2c3d4", [rests("Sidebar width"), note("- Uses pnpm"), note("- Likes tea")]));
    expect(restingNow(bot).map(({ text }) => text)).toEqual([expect.stringContaining("Sidebar width"), "- Likes tea"]);
    memoryFile("decisions.md", applyPicks(timeline, [{ kind: "tweak", key: "Sidebar width", said: "wider", at: NOW }])!.text);
    expect(restingNow(bot).map(({ text }) => text)).toEqual(["- Likes tea"]);
  });

  it("leaves a restated overflow note off the return list", () => {
    list(night("a1b2c3d4", [NOTE]));
    expect(restingNow(bot)).toHaveLength(1);
    memoryFile("auto-notes-overflow.md", "- Likes tea | green, not black (noted 2026-12-19)\n");
    expect(restingNow(bot)).toEqual([]);
  });

  it("rests for every bot, with or without a mode file, unless the file sets it to practice", () => {
    list(night("a1b2c3d4", [rests("Sidebar width")]));
    rmSync(join(DATA_DIR, "dream-live.json"), { force: true });
    expect(prompt()).not.toContain("240 px");
    setMode();
    expect(prompt()).not.toContain("240 px");
    setMode("dry");
    expect(prompt()).toContain("240 px");
    writeFileSync(join(DATA_DIR, "dream-live.json"), "{ bots: ");
    expect(prompt()).toContain("240 px");
  });

  it("leaves a resting choice out of chats, groups and calls of a live bot", async () => {
    list(night("a1b2c3d4", [rests("Sidebar width")]));
    // SAFETY: buildBrief reads only these fields
    const record = { id: bot, name: "Ava", modelSelection: { instanceId: "claude", model: "haiku" } } as unknown as BotRecord;
    const brief = await buildBrief(record, [], "Sam", NOW);
    for (const text of [prompt(), memorySystemPrompt(bot, true), memorySystemPrompt(bot, false, false), picksPrompt(bot), brief]) {
      expect(text).not.toContain("240 px");
      expect(text).toContain("[1 older choice rests in memory/decisions.md.");
      expect(text).toContain("Card corners");
    }
  });

  it("changes not one byte for a bot that is not live", () => {
    for (const mode of ["dry", "practice"]) {
      setMode(mode);
      rmSync(join(workspaceDir(bot), "memory", "resting.md"), { force: true });
      const before = [prompt(), memorySystemPrompt(bot, true), picksPrompt(bot)];
      list(night("a1b2c3d4", [rests("Sidebar width")]));
      expect([prompt(), memorySystemPrompt(bot, true), picksPrompt(bot)]).toEqual(before);
    }
  });

  it("loads everything when the list is missing, torn or unreadable", () => {
    const all = prompt();
    const text = renderResting([night("a1b2c3d4", [rests("Sidebar width")])]);
    for (const broken of [text.slice(0, -8), "", "\u0000\u0000", "not a list\n"]) {
      memoryFile("resting.md", broken);
      expect(prompt()).toBe(all);
    }
  });

  it("keeps the list, a torn copy of it and the archive out of the notes check and the set-aside notice", () => {
    const health = memoryHealth(bot);
    list(night("a1b2c3d4", [rests("Sidebar width")]));
    memoryFile("resting.conflict-1234abcd.md", "torn");
    memoryFile("dreamed.md", "# Dreamed notes\n");
    expect(memoryHealth(bot)).toEqual(health);
    expect(prompt()).not.toMatch(/set aside|resting/);
  });

  describe("in a chat that is already running", () => {
    const TEA = "- Likes tea";
    const night1 = () => night("a1b2c3d4", [rests("Sidebar width"), rests("Merge the login fix"), { ...NOTE, id: "11111111", text: TEA }]);

    it("keeps the text the chat started with when a night rests choices and notes", () => {
      writeMemoryFile(bot, `# Memory\n\n- Works in Lisbon\n${TEA}\n- Uses pnpm\n`);
      const started = prompt();
      writeMemoryFile(bot, "# Memory\n\n- Works in Lisbon\n- Uses pnpm\n");
      list(night1());
      expect(prompt(started)).toBe(started);
      expect(withSystemChanges("hi", started, prompt(started))).toBe("hi");
      expect(prompt()).not.toContain(TEA);
      expect(prompt()).not.toContain("240 px");
    });

    it.each(["", "\n"])("holds the last note when a night empties the file, ending %j", (end) => {
      writeMemoryFile(bot, TEA + end);
      const started = prompt();
      writeMemoryFile(bot, "");
      list(night("a1b2c3d4", [{ ...NOTE, text: TEA }]));
      expect(prompt(started)).toBe(started);
      expect(prompt()).not.toContain(TEA);
    });

    it("keeps the cut middle out of the head when many more notes rest beside the file", () => {
      const facts = Array.from({ length: 230 }, (_, n) => `- Harbor rule ${n}`);
      const side = Array.from({ length: 80 }, (_, n) => `- Old pier ${n} (noted 2026-08-01)`);
      memoryFile("auto-notes-overflow.md", side.join("\n"));
      writeMemoryFile(bot, facts.join("\n"));
      const started = prompt();
      const text = facts.splice(166, 1)[0]!;
      expect(started).not.toContain(text);
      writeMemoryFile(bot, facts.join("\n"));
      list(night("a1b2c3d4", [{ ...NOTE, text }]));
      expect(prompt(started)).toBe(started);
    });

    it.each([true, false])("keeps the first visible tail notes after a night, owner turn: %s", (ownerTurn) => {
      const facts = Array.from({ length: 300 }, (_, n) => `- Harbor rule ${n}`);
      writeMemoryFile(bot, facts.join("\n") + "\n");
      const started = prompt(undefined, ownerTurn);
      const first = facts.findIndex((text, at) => at > 0 && started.includes(text + "\n") && !started.includes(facts[at - 1] + "\n"));
      expect(first).toBeGreaterThan(200);
      const gone = facts.splice(first, 2);
      writeMemoryFile(bot, facts.join("\n") + "\n");
      list(night("a1b2c3d4", gone.map((text, n) => ({ ...NOTE, id: `1111111${n}`, text }))));
      expect(prompt(started, ownerTurn)).toBe(started);
    });

    it("keeps it too when a night brings some back or is undone", () => {
      list(night1());
      const started = prompt();
      writeMemoryFile(bot, `# Memory\n\n- Works in Lisbon\n${TEA}\n- Uses pnpm\n`);
      const back = night("b2c3d4e5", [{ ...rests("Sidebar width"), back: true }, { ...NOTE, id: "11111111", text: TEA, back: true }], NIGHT + DAY);
      for (const nights of [[night1(), back], [{ ...night1(), undoneAt: NIGHT + DAY }]]) {
        list(...nights);
        expect(prompt(started)).toBe(started);
        expect(prompt()).toContain(TEA);
        expect(prompt()).toContain("240 px");
      }
    });

    it.each([[true, "older notes are not shown here"], [false, "older lines of MEMORY.md were cut here"]])("keeps it when MEMORY.md is over its budget and lines from the cut middle rest, owner turn: %s", (ownerTurn, count) => {
      const lines = Array.from({ length: 260 }, (_, n) => `- Fact ${n} about the harbor`);
      const gone = [lines[20]!, lines[170]!, lines[171]!, lines[250]!];
      writeMemoryFile(bot, `${lines.join("\n")}\n`);
      const started = prompt(undefined, ownerTurn);
      expect(started).toContain(count);
      writeMemoryFile(bot, `${lines.filter((line) => !gone.includes(line)).join("\n")}\n`);
      list(night("a1b2c3d4", gone.map((text, n) => ({ ...NOTE, id: `1111111${n}`, text }))));
      expect(prompt(started, ownerTurn)).toBe(started);
      expect(prompt(undefined, ownerTurn)).not.toContain(lines[20]);
    });

    it.each([[true, 1], [false, 0]])("names each note that came back and it keeps out, also from the middle of long notes, Auto Notes: %s", (notesOn, loads) => {
      const facts = (from: number, count: number, day: string) => Array.from({ length: count }, (_, n) => `- Fact ${from + n} about the harbor (noted ${day})`);
      const fact = "- Harbor Dental pays on the 5th (noted 2026-12-10)";
      const [above, below] = [facts(0, 150, "2026-09-01"), facts(150, 45, "2026-12-15")];
      const rested = night("a1b2c3d4", [{ ...NOTE, text: fact }]);
      const shown = (delivered?: string) => memorySystemPrompt(bot, false, notesOn, true, delivered);
      writeMemoryFile(bot, [...above, ...below].join("\n"));
      list(rested);
      const started = shown();
      writeMemoryFile(bot, [...above, fact, ...below, ...facts(195, 10, "2026-12-20")].join("\n"));
      list(rested, night("b2c3d4e5", [{ ...NOTE, text: fact, back: true }], NIGHT + DAY));
      expect(shown().split(fact)).toHaveLength(loads + 1);
      expect(shown(started)).not.toContain(fact);
      expect(returnedSince(bot, started, notesOn).map(({ text }) => text)).toEqual(loads ? [fact] : []);
    });

    it("still tells the chat what the person changed", () => {
      list(night1());
      const started = prompt();
      memoryFile("decisions.md", applyPicks(timeline, [pick("Sidebar width", "280 px", NOW)])!.text);
      writeMemoryFile(bot, "# Memory\n\n- Works in Porto\n- Uses pnpm\n");
      const told = withSystemChanges("hi", started, prompt(started))!;
      expect(told).toContain("280 px");
      expect(told).toContain("- Works in Porto");
      expect(told).not.toMatch(/login fix|Likes tea/);
    });
  });
});
