import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createDreamLive } from "./dream-live.ts";
import { sha8 } from "./memory-clean.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import { createMemorySleep, SLEEP_GAP_MS, SLEEP_IDLE_MS, type MemorySleep, type MemorySleepDeps } from "./memory-sleep.ts";
import type { RestItem, RestPlan } from "./note-rest-plan.ts";
import { lineMark, mergeResting, parseResting, renderResting, RESTING_FILE, restingPicks, standing, type RestNight } from "./note-rest.ts";
import { pickOutcome, savePickResult, type ResultReader } from "./pick-results.ts";
import { applyPicks, currentPicks, PICKS_FILE, pickStamp, renderTimeline } from "./picks.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { memoryFileRaw, memorySystemPrompt, readMemoryTopic, restingNow, returnedSince, workspaceDir, writeMemoryFile } from "./workspace.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());
const NOW = new Date(2026, 10, 19, 12).getTime();
const DAY = 24 * 60 * 60_000;
const NOTES = "# Memory\r\n\r\n- Works in Lisbon\r\n- Likes tea\r\n- Goal: open a bakery\r\n## Home\n- Cat is called Miso\n- Uses pnpm";
const pick = (key: string, picked: string, at: number) => ({ kind: "pick" as const, key, picked, said: picked, at });
// says every number and word the small choices need, and is long enough for them to be a fifth
const HOUSE = pick("House style", `Always a sidebar of 240 px, card corners that are round, square or 8 px, a merge with a yes, a page colour. ${"plain words ".repeat(60)}`, NOW - 70 * DAY);
const TIMELINE = applyPicks("", [
  HOUSE,
  { ...pick("Sidebar width", "240 px", NOW - 60 * DAY), said: "make the sidebar 240 px wide" },
  pick("Merge the login fix", "Yes, go ahead, and put the same change on both release branches", NOW - 50 * DAY),
  pick("Card corners", "Round", NOW - 40 * DAY),
  { kind: "goal", key: "Launch", goal: "Ship the beta in January", at: NOW - 30 * DAY },
])!.text;

describe("a night with a rest plan", () => {
  let bot: string;
  let seq = 0;
  let dataDir: string;
  let mode: "live" | "dry";
  let plan: RestPlan | null;
  let asked: ReturnType<typeof vi.fn<(botId: string) => Promise<RestPlan | null>>>;
  let duringPlan: () => void;
  let busy: boolean;
  let enabled: boolean;
  let routines: string[];
  let archived: ReturnType<typeof vi.fn<NonNullable<MemorySleepDeps["archived"]>>>;
  let sleep: MemorySleep;
  const open: MemorySleep[] = [];

  const picksPath = () => join(workspaceDir(bot), "memory", PICKS_FILE);
  const listPath = () => join(workspaceDir(bot), "memory", RESTING_FILE);
  const topic = (name: string) => readMemoryTopic(bot, name);
  const nights = () => parseResting(topic(RESTING_FILE)!)!;
  const idOf = (key: string) => currentPicks(topic(PICKS_FILE)).find((entry) => entry.key === key)?.id ?? /^## (.+?) \| Launch/m.exec(TIMELINE)![1]!;
  const choice = (key: string, picked: string, why: RestItem["why"] = "small-unused"): RestItem => ({ kind: "pick", id: idOf(key), text: `${key}: ${picked}`, why, lastUsed: "2026-10-02" });
  const width = () => choice("Sidebar width", "240 px");
  const dream = () => createDreamLive({ dataDir, pc: () => "pc-1", threads: () => [], packet: () => null, busy: () => false, cite: async () => {}, merged: () => null, checked: async () => {}, reverted: async () => () => false });
  const start = (over: Partial<MemorySleepDeps> = {}) => {
    const made = createMemorySleep({
      dataDir, bots: () => [bot], live: () => mode === "live", enabled: () => enabled, busy: () => busy, changed: () => {}, archived, routines: () => routines, restPlan: asked, dream: dream(), ...over,
    });
    open.push(made);
    return made;
  };
  const quiet = async (wait = SLEEP_IDLE_MS) => {
    await vi.advanceTimersByTimeAsync(wait);
    await sleep.idle();
  };
  const nextNight = async (next: RestPlan) => {
    plan = next;
    await vi.advanceTimersByTimeAsync(DAY);
    sleep.onSettled(bot);
    await quiet();
  };
  const full = () => ({ rest: [width(), choice("Merge the login fix", "Yes, go ahead", "go-ahead")], back: [] });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(console, "info").mockImplementation(() => {});
    dataDir = temps.make(join(tmpdir(), "note-rest-"));
    bot = `rest-night-${++seq}`;
    mode = "live";
    duringPlan = () => {};
    [busy, enabled, routines] = [false, true, []];
    archived = vi.fn<NonNullable<MemorySleepDeps["archived"]>>();
    writeMemoryFile(bot, NOTES);
    mkdirSync(join(workspaceDir(bot), "memory"), { recursive: true });
    writeFileSync(picksPath(), TIMELINE);
    writeFileSync(join(DATA_DIR, "dream-live.json"), JSON.stringify({ bots: { [bot]: "live" } }));
    plan = full();
    asked = vi.fn(async () => {
      const answer = plan;
      duringPlan();
      return answer;
    });
    sleep = start();
  });
  afterEach(() => {
    for (const each of open.splice(0)) each.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("accepts only quoted results from the pick's chat when a night reader is supplied", async () => {
    sleep.dispose();
    const notes = applyPicks("", [{ ...pick("Layout", "Tiles", NOW - DAY), thread: "chat", messageId: "a" }])!.text;
    writeFileSync(picksPath(), notes);
    const row = { role: "bot" as const, kind: "text" as const, id: "after", text: "The menu fits", at: NOW };
    const messages = vi.fn(() => [row]);
    const result = { who: "bot" as const, text: row.text, at: row.at, messageId: row.id };
    const read = vi.fn(() => result).mockReturnValueOnce({ ...result, text: "It was perfect" });
    plan = { rest: [], back: [] };
    const prompt = memorySystemPrompt(bot);
    sleep = start({ pickResults: { read, messages } });
    await quiet();
    expect(messages).toHaveBeenCalledWith("chat");
    expect(read).toHaveBeenCalledTimes(1);
    expect(topic(PICKS_FILE)).toBe(notes);
    await nextNight(plan);
    expect(pickOutcome(currentPicks(topic(PICKS_FILE))[0]!).actual?.text).toBe(row.text);
    expect(memorySystemPrompt(bot)).toBe(prompt);
  });

  it("opens a 100,000-row chat once for 600 picks and skips picks with results", async () => {
    sleep.dispose();
    const entries = Array.from({ length: 602 }, (_, i) => {
      const at = NOW - DAY + i * 60_000;
      const thread = i === 1 ? "other" : i === 2 ? "settled" : "chat";
      return { id: pickStamp(at), at, thread, messageId: "a" + i, key: "Layout " + i, picked: "Tiles", over: [], overPictures: [], files: [], tweaks: [], extra: [] };
    });
    const row = { role: "bot" as const, kind: "text" as const, id: "after", text: "The menu fits", at: NOW };
    const result = { who: "bot" as const, messageId: row.id, text: row.text, at: NOW };
    for (const i of [2, 3]) expect(savePickResult(entries[i]!, result, row)).toBe(true);
    writeFileSync(picksPath(), renderTimeline({ head: "", entries }));
    let scans = 0;
    const rows = Array.from({ length: 100_000 }, (_, i) => ({ ...row, id: String(i) }));
    rows[50_000] = { ...row, get id() { scans++; return "middle"; } };
    const messages = vi.fn((thread: string) => thread === "chat" ? rows : [row]);
    const read = vi.fn<ResultReader>((pick, history) => ({ ...result, messageId: pick.messageId === "a0" ? "0" : history.at(-1)!.id }));
    plan = { rest: [], back: [] };
    sleep = start({ pickResults: { read, messages } });
    await quiet();
    expect({ opens: messages.mock.calls.length, picks: read.mock.calls.length, scans }).toEqual({ opens: 2, picks: 600, scans: 1 });
    expect(messages.mock.calls).toEqual([["chat"], ["other"]]);
    expect(currentPicks(topic(PICKS_FILE)).filter((entry) => pickOutcome(entry).actual).length).toBe(602);
    await nextNight(plan);
    expect(messages).toHaveBeenCalledTimes(2);
  });

  it("rests the choices and leaves MEMORY.md and decisions.md byte for byte as they are", async () => {
    await quiet();
    const text = memorySystemPrompt(bot);
    expect(text).not.toMatch(/Sidebar width|login fix/);
    expect(text).toContain("[2 older choices rest");
    expect(memoryFileRaw(bot)).toBe(NOTES);
    expect(topic(PICKS_FILE)).toBe(TIMELINE);
    expect(topic("dreamed.md")).toBeNull();
    const { runId, rest, undoable } = sleep.latest(bot)!;
    expect(undoable).toBe(true);
    expect(rest).toMatchObject({ goAheads: 1, choices: 1, notes: 0, back: 0 });
    expect(rest!.beforeBytes - rest!.afterBytes).toBeGreaterThan(0);
    expect(archived).toHaveBeenCalledExactlyOnceWith(bot, expect.objectContaining({ runId, count: 0 }));
    expect(sleep.undo(bot, runId)).toMatchObject({ ok: true, restored: 0 });
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    expect(memoryFileRaw(bot)).toBe(NOTES);
    await nextNight(full());
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
  });

  it("puts no note on the list, whatever a saved plan names", async () => {
    expect(sleep.rest(bot, { rest: [{ kind: "note", id: sha8("- Likes tea"), text: "- Likes tea", why: "small-unused" }], back: [] }, NOW)).toBeNull();
    expect([memoryFileRaw(bot), topic(RESTING_FILE)]).toEqual([NOTES, null]);
  });

  it("keeps a returned choice through the next quiet spell that day", async () => {
    await quiet();
    expect(sleep.back(bot, restingNow(bot))).toBe(true);
    sleep.onSettled(bot);
    await quiet(SLEEP_GAP_MS);
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    expect(archived).toHaveBeenCalledTimes(1);
  });

  it("rests nothing once a sync changed the chat it read, and still brings back what a day needed", async () => {
    await quiet();
    await nextNight({ rest: [choice("Card corners", "Round")], back: [width()], stands: () => false });
    expect(memorySystemPrompt(bot)).toContain("Card corners");
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    expect(memorySystemPrompt(bot)).not.toContain("login fix");
  });

  it("leaves a choice at rest when another PC's undo of its return comes in while the plan is made", async () => {
    await quiet();
    const list = nights();
    const line = list[0]!.lines.find(({ id }) => id === idOf("Sidebar width"))!;
    const undone = { runId: "other-pc", at: list[0]!.at + 3_600_000, undoneAt: list[0]!.at + 7_200_000, lines: [{ ...line, back: true, lastUsed: "2026-11-18" }] };
    duringPlan = () => writeFileSync(listPath(), renderResting([...list, undone]));
    await nextNight({ rest: [], back: [{ ...width(), lastUsed: "2026-11-18" }] });
    expect(memorySystemPrompt(bot)).not.toContain("Sidebar width");
    await nextNight({ rest: [], back: [{ ...width(), lastUsed: "2026-11-20", undone: undone.at }] });
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
  });

  it("keeps standing choices even when a saved plan wants them to rest", () => {
    const rules = ["Never answer clients in English", "Always write them in English", "They must go out as PDF with the VAT line", "고객에게는 항상 존댓말로 답하기", "금요일에는 배포 금지"];
    writeFileSync(picksPath(), `${TIMELINE}\n${rules.map((picked, n) => `## 2026-10-21 09:0${n} | Item ${n} | current\n- Picked: ${picked}\n`).join("\n")}`);
    expect(sleep.rest(bot, { rest: rules.map((picked, n) => choice(`Item ${n}`, picked)), back: [] }, NOW)).toBeNull();
  });

  it("a resting choice said again is not saved a second time, and loads once when it comes back", async () => {
    await quiet();
    expect(applyPicks(topic(PICKS_FILE)!, [{ ...pick("Sidebar width", "240 px", NOW + DAY), said: "keep the sidebar 240 px wide" }])).toBeNull();
    await nextNight({ rest: [], back: [width()] });
    expect(memorySystemPrompt(bot).split("Sidebar width")).toHaveLength(2);
  });

  it("may rest again what a night brought back, never what a person changed or put back", async () => {
    await quiet();
    await nextNight({ rest: [], back: [width()] });
    writeFileSync(picksPath(), applyPicks(topic(PICKS_FILE)!, [{ kind: "tweak", key: "Merge the login fix", said: "on Friday", at: Date.now() }])!.text);
    await nextNight(full());
    expect(memorySystemPrompt(bot)).not.toContain("Sidebar width");
    expect(memorySystemPrompt(bot)).toContain("on Friday");
  });

  it("never rests a goal, or what was typed or changed while the plan was made", async () => {
    plan!.rest.push({ kind: "pick", id: idOf("Launch"), text: "Launch: Ship the beta in January", why: "small-unused" }, choice("Card corners", "Round"));
    duringPlan = () => writeFileSync(picksPath(), applyPicks(TIMELINE, [{ kind: "tweak", key: "Sidebar width", said: "wider", at: NOW }, pick("Card corners", "Square", NOW)])!.text);
    await quiet();
    const text = memorySystemPrompt(bot);
    for (const kept of ["Ship the beta in January", "Sidebar width", "Square"]) expect(text).toContain(kept);
    expect(text).not.toContain("login fix");
  });

  it("tells what rests now apart from what the newest night did", async () => {
    await quiet();
    await nextNight({ rest: [], back: [width()] });
    const { rest, resting } = sleep.latest(bot)!;
    expect(rest).toMatchObject({ goAheads: 0, choices: 0, back: 1 });
    expect(resting).toEqual([{ text: expect.stringContaining("Merge the login fix"), kind: "go-ahead" }]);
    expect(sleep.undo(bot, sleep.latest(bot)!.runId)).toMatchObject({ ok: true });
    expect(sleep.latest(bot)!.resting).toHaveLength(2);
  });

  it("keeps at rest what a later night rested again when an older night is undone, on this PC and one that never ran a night", async () => {
    await quiet();
    const first = sleep.latest(bot)!.runId;
    await nextNight({ rest: [], back: [width()] });
    await nextNight(full());
    const other = start({ dataDir: temps.make(join(tmpdir(), "note-rest-")) });
    expect(other.latest(bot)).toMatchObject({ undoable: true });
    expect(other.undo(bot, first)).toMatchObject({ ok: true });
    expect(memorySystemPrompt(bot)).not.toContain("Sidebar width");
    expect(memorySystemPrompt(bot)).toContain("login fix");
  });

  it("takes a choice off the list between two nights, which is no night of its own, and the last night keeps its Undo", async () => {
    await quiet();
    const { runId } = sleep.latest(bot)!;
    const before = topic(RESTING_FILE)!;
    busy = true;
    expect(sleep.back(bot, [width()])).toBe(true);
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    // the other PC still has the list of last night
    expect([...restingPicks(TIMELINE, parseResting(mergeResting(before, topic(RESTING_FILE)!))!)]).toEqual([idOf("Merge the login fix")]);
    expect(sleep.latest(bot)).toMatchObject({ runId, undoable: true });
    busy = false;
    expect(sleep.undo(bot, runId)).toMatchObject({ ok: true });
    expect([...standing(nights()).values()].every(({ kept }) => kept)).toBe(true);
  });

  it("changes nothing for a null plan, and looks again the same day", async () => {
    plan = null;
    await quiet();
    expect(topic(RESTING_FILE)).toBeNull();
    plan = full();
    sleep.onSettled(bot);
    await quiet(SLEEP_GAP_MS);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(memorySystemPrompt(bot)).not.toContain("Sidebar width");
  });

  it("waits while the bot is busy or its Auto Notes are off, then rests at the next quiet spell", async () => {
    busy = true;
    await quiet();
    enabled = false;
    busy = false;
    await quiet();
    expect(asked).not.toHaveBeenCalled();
    enabled = true;
    duringPlan = () => void (busy = true);
    sleep.onSettled(bot);
    await quiet();
    expect(topic(RESTING_FILE)).toBeNull();
    [busy, duringPlan] = [false, () => {}];
    await quiet();
    expect(memorySystemPrompt(bot)).not.toContain("Sidebar width");
  });

  it("does nothing the second time a plan names what already rests", async () => {
    await quiet();
    const before = [topic(RESTING_FILE), sleep.latest(bot)];
    await nextNight(full());
    expect([topic(RESTING_FILE), sleep.latest(bot)]).toEqual(before);
  });

  it("keeps a returned choice loaded after a clock that ran ahead is set right", async () => {
    await quiet();
    vi.setSystemTime(NOW - 2 * DAY);
    await nextNight({ rest: [], back: [width()] });
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    expect(nights().map(({ lines }) => lines[0]!.back)).toEqual([false, true]);
  });

  it("sets a torn list aside and loads again all it still named", async () => {
    await quiet();
    // a line that loads the choice again may stand behind the cut
    writeFileSync(listPath(), topic(RESTING_FILE)!.slice(0, -10));
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    await nextNight({ rest: [choice("Card corners", "Round")], back: [] });
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    expect(memorySystemPrompt(bot)).toContain("[1 older choice rests");
    expect(sleep.latest(bot)!.rest).toMatchObject({ choices: 1, back: 2 });
    expect(readdirSync(join(workspaceDir(bot), "memory")).filter((name) => /^resting\.conflict-[0-9a-f]{8}\.md$/.test(name))).toHaveLength(1);
  });

  it("only says what it would do in practice, and writes no list", async () => {
    mode = "dry";
    for (const dir of [DATA_DIR, dataDir]) writeFileSync(join(dir, "dream-live.json"), JSON.stringify({ bots: { [bot]: "dry" } }));
    const before = memorySystemPrompt(bot);
    await quiet();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(memorySystemPrompt(bot)).toBe(before);
    expect(topic(RESTING_FILE)).toBeNull();
    expect(sleep.back(bot, [width()])).toBe(false);
    const { rest } = dream().latest(bot)!.dream;
    expect(rest).toMatchObject({ goAheads: 1, choices: 1, notes: 0, back: 0 });
    expect(rest!.items.map(({ text }) => text)).toContain("Sidebar width: 240 px");
    expect(rest!.beforeBytes).toBeGreaterThan(rest!.afterBytes);
  });

  it("takes a plan put in by hand once, and the running app then shows and undoes it", async () => {
    asked.mockResolvedValue(null);
    await quiet();
    expect(start().rest(bot, full(), Date.now())).toMatchObject({ live: true, rest: { goAheads: 1, choices: 1 } });
    expect(sleep.undo(bot, sleep.latest(bot)!.runId)).toMatchObject({ ok: true });
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
  });

  it("skips a choice changed after a plan put in by hand was made", () => {
    writeFileSync(picksPath(), applyPicks(TIMELINE, [{ kind: "tweak", key: "Sidebar width", said: "wider", at: NOW }])!.text);
    sleep.rest(bot, full(), NOW - 2 * DAY);
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    expect(memorySystemPrompt(bot)).not.toContain("login fix");
  });

  it("closes the row of a choice a routine now works by, so it stays loaded when the routine goes", async () => {
    await quiet();
    routines = ["Check the sidebar width every morning"];
    sleep.wake(bot);
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    routines = [];
    sleep.wake(bot);
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    expect(memorySystemPrompt(bot)).not.toContain("login fix");
  });

  it("closes a row that lost the fact it leaned on, so it does not drop out again later", async () => {
    await quiet();
    const other = pick("House style", `Always plain. A sidebar, a merge with a yes. ${"plain words ".repeat(60)}`, NOW);
    writeFileSync(picksPath(), applyPicks(TIMELINE, [other])!.text);
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
    sleep.wake(bot);
    writeFileSync(picksPath(), applyPicks(topic(PICKS_FILE)!, [{ ...HOUSE, at: NOW + DAY }])!.text);
    expect(memorySystemPrompt(bot)).toContain("Sidebar width");
  });

  it("rests one choice on both PCs when each rested another and only one fits", () => {
    writeFileSync(picksPath(), TIMELINE);
    const lists = [width(), choice("Merge the login fix", "Yes, go ahead")].map((item, n) => {
      const made = start({ dataDir: temps.make(join(tmpdir(), "note-rest-")) });
      writeFileSync(listPath(), renderResting([]));
      made.rest(bot, { rest: [item], back: [] }, NOW + n);
      return topic(RESTING_FILE)!;
    });
    const short = applyPicks("", [{ ...HOUSE, picked: HOUSE.picked.replace("plain words ".repeat(60), "plain words ".repeat(18)) }])!.text + TIMELINE.slice(TIMELINE.indexOf("\n## 2026-09-20"));
    const rests = [mergeResting(lists[0]!, lists[1]!), mergeResting(lists[1]!, lists[0]!)].map((text) => [...restingPicks(short, parseResting(text)!)]);
    expect(rests[0]).toHaveLength(1);
    expect(rests[1]).toEqual(rests[0]);
  });

  it("hides nothing while Auto Notes are off, and tells a running chat what it kept out", async () => {
    await quiet();
    const held = memorySystemPrompt(bot);
    expect(memorySystemPrompt(bot, true, false)).toContain("Sidebar width");
    expect(returnedSince(bot, held)).toEqual([]);
    expect(returnedSince(bot, held, false).map(({ id }) => id).sort()).toEqual([idOf("Sidebar width"), idOf("Merge the login fix")].sort());
  });

  it("finds a resting choice in the search", async () => {
    writeFileSync(join(workspaceDir(bot), "memory", "garden.md"), ["tomatoes need shade", "roses want pruning in March", "compost bin is full", "ladder leans by the shed", "hose leaks at the tap", "seeds arrive on Monday"].map((line) => `- ${line}\n`).join(""));
    await quiet();
    vi.useRealTimers();
    const lookup = createMemoryLookup({ dataDir, notesPath: () => undefined });
    await lookup.refresh(bot);
    const found = lookup.take(bot, "t1", undefined, "what sidebar width did we pick").join("\n");
    expect(found).toContain("240 px");
    expect(found).not.toContain("resting.md");
  });

  describe("a stop in the middle", () => {
    it("tells the night once in the chat, and not at all when nothing rested", async () => {
      const said: string[] = [];
      const told = (_bot: string, runId: string) => said.includes(runId);
      sleep.dispose();
      const stopped = start({ told, archived: (_bot, { runId }) => { said.push(runId); throw new Error("the app has stopped"); } });
      expect(() => stopped.rest(bot, full(), NOW)).toThrow("stopped");
      stopped.dispose();
      sleep = start({ told });
      await quiet();
      expect(said).toHaveLength(1);
      expect(archived).not.toHaveBeenCalled();
      expect(sleep.latest(bot)).toMatchObject({ runId: said[0], undoable: true });
    });
  });

  describe("a night an older version ran", () => {
    const OLD = "## Moved 2026-11-10 (run old1)";
    const row = (text: string, above?: string) => ({ kind: "note" as const, id: sha8(text), text, why: "small-unused" as const, back: false, mark: lineMark(above) });
    const oldNight = (rows: RestNight["lines"], notes: string) => {
      writeFileSync(listPath(), renderResting([{ runId: "a".repeat(16), at: NOW - 5 * DAY, lines: rows }]));
      writeFileSync(join(workspaceDir(bot), "memory", "dreamed.md"), `# Dreamed notes\n\n${OLD}\n${rows.map(({ text }) => `${text}\n`).join("")}`);
      writeMemoryFile(bot, notes);
      sleep.dispose();
      sleep = start({ restPlan: async () => ({ rest: [], back: [] }) });
    };

    it("changes MEMORY.md at no start, night, look or sync, only at Undo", async () => {
      const notes = "# Memory\n\n- Works in Lisbon\n\n## Home\n- Uses pnpm\n";
      oldNight([row("- Likes tea", "- Works in Lisbon"), row("- Cat is called Miso", "## Home")], notes);
      await quiet();
      await nextNight({ rest: [], back: [{ kind: "note", id: sha8("- Likes tea"), text: "- Likes tea", why: "small-unused" }] });
      expect(memoryFileRaw(bot)).toBe(notes);
      const run = sleep.latest(bot)!;
      expect(run.rest).toMatchObject({ notes: 2 });
      expect(run).toMatchObject({ resting: [], movedOut: [{ runId: run.runId, at: NOW - 5 * DAY, items: [{ text: "- Likes tea", kind: "note" }, { text: "- Cat is called Miso", kind: "note" }], choices: 0 }] });
      expect(sleep.undo(bot, run.runId)).toMatchObject({ ok: true, restored: 2 });
      const after = memoryFileRaw(bot);
      for (const line of ["- Likes tea", "- Cat is called Miso"]) expect(after.split("\n").filter((each) => each === line)).toHaveLength(1);
      for (const line of notes.split("\n").filter(Boolean)) expect(after.split("\n")).toContain(line);
      expect(topic("dreamed.md")).toContain("- Likes tea");
      expect(sleep.latest(bot)!.movedOut).toEqual([]);
      expect(sleep.undo(bot, run.runId)).toMatchObject({ ok: false });
      expect(memoryFileRaw(bot)).toBe(after);
    });

    it("names the choices an old night's Undo loads again with its lines", async () => {
      await quiet();
      const night = parseResting(topic(RESTING_FILE)!)!.at(-1)!;
      oldNight([row("- Sings in a choir"), ...night.lines], NOTES);
      expect(sleep.latest(bot)).toMatchObject({ resting: [{}, {}], movedOut: [{ items: [{ text: "- Sings in a choir" }], choices: 2 }] });
      expect(sleep.undo(bot, "a".repeat(16))).toMatchObject({ ok: true, restored: 1 });
      expect(sleep.latest(bot)).toMatchObject({ resting: [], movedOut: [] });
    });

    it("only closes the row when the line stands already, also past what loads", () => {
      const notes = `# Memory\n\n- Likes tea\n${Array.from({ length: 260 }, (_, n) => `- filler ${n}\n`).join("")}- Cat is called Miso\n`;
      oldNight([row("- Likes tea"), row("- Cat is called Miso"), row("- filler 150")], notes);
      expect(sleep.undo(bot, "a".repeat(16))).toMatchObject({ ok: true, restored: 0 });
      expect(memoryFileRaw(bot)).toBe(notes);
      expect(sleep.latest(bot)).toMatchObject({ undoable: false });
    });

    it("leaves the person's newer note beside the old one it puts back", () => {
      oldNight([row("- Dentist is on May 3", "## Dates")], "# Memory\n\n## Dates\n- Dentist is on May 9\n");
      sleep.undo(bot, "a".repeat(16));
      expect(memoryFileRaw(bot).split("\n").filter((line) => line.startsWith("- Dentist"))).toEqual(["- Dentist is on May 9", "- Dentist is on May 3"]);
    });

    it("shows and undoes the last tidy of a version that kept it in its own file", () => {
      sleep.dispose();
      const run = { runId: "tidy1", at: NOW - DAY, beforeBytes: 90, afterBytes: 60, moves: [{ text: "- Likes coffee", why: "replaced", after: "- Likes tea" }] };
      writeFileSync(join(dataDir, "memory-sleep.json"), JSON.stringify({ bots: { [bot]: { hash: "x", at: 1, run, night: { runId: "n", lines: [] } } } }));
      sleep = start();
      expect(sleep.latest(bot)).toMatchObject({ runId: "tidy1", replaced: 1, undoable: true });
      expect(sleep.undo(bot, "tidy1")).toMatchObject({ ok: true, restored: 1 });
      expect(memoryFileRaw(bot)).toContain("- Likes coffee");
    });
  });
});
