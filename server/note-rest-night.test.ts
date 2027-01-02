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
import { lineMark, mergeResting, parseResting, pickMark, renderResting, restedKeys, RESTING_FILE, restingPicks, standing, type RestNight } from "./note-rest.ts";
import { applyPicks, currentPicks, PICKS_FILE, picksBlock, pickShown, pickStamp, promptTokens, renderTimeline, REST, shownPicks, type PickEntry } from "./picks.ts";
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

  const was = { ...REST };
  beforeEach(() => {
    Object.assign(REST, { bytes: 0, names: Infinity, newest: 0 });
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
    Object.assign(REST, was);
    for (const each of open.splice(0)) each.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps the subject and the other words of what left, through the file, a second PC and Undo", async () => {
    const keys = ["make it narrower", "왼쪽 메뉴 너무 넓어", "a; b | c", "x".repeat(41), ...Array.from({ length: 12 }, (_, i) => `word ${i}`)];
    asked.mockResolvedValue({ rest: currentPicks(topic(PICKS_FILE)).slice(0, 2).map(({ id, key, picked }) => ({ kind: "pick", id, text: `${key}: ${picked}`, why: "go-ahead", about: "sidebar", keys })), back: [] });
    await quiet();
    const list = topic(RESTING_FILE)!;
    const [first] = restedKeys(nights()).values();
    expect(first).toEqual({ topic: "sidebar", keys: ["make it narrower", "왼쪽 메뉴 너무 넓어", "a b c", ...Array.from({ length: 7 }, (_, i) => `word ${i}`)] });
    expect(renderResting(nights())).toBe(list);
    expect(mergeResting(list, "")).toBe(list);
    expect(restingNow(bot).every(({ text }) => !text.includes("narrower"))).toBe(true);
    sleep.undo(bot, sleep.latest(bot)!.runId);
    expect(restedKeys(nights()).size).toBe(0);
  });

  it("gives a night with many parts longer than one answer may take", async () => {
    sleep.dispose();
    bot = `rest-night-${++seq}`;
    writeMemoryFile(bot, NOTES);
    writeFileSync(picksPath(), TIMELINE);
    let stopped: AbortSignal | undefined;
    let free = () => {};
    sleep = start({ restPlan: (_id, signal) => { stopped = signal; return new Promise((ok) => { free = () => ok(null); }); } });
    await vi.advanceTimersByTimeAsync(900_000);
    expect(stopped?.aborted).toBe(false);
    free();
    await sleep.idle();
  });

  it("never makes a front heavier, nor costs a small window a choice it showed", async () => {
    writeFileSync(picksPath(), applyPicks("", Array.from({ length: 5 }, (_, i) => pick(`Small ${i}`, "Blue", NOW - (20 + i) * DAY)))!.text);
    asked.mockResolvedValue({ rest: currentPicks(topic(PICKS_FILE)).map(({ id, key, picked }) => ({ kind: "pick", id, text: `${key}: ${picked}`, why: "small-unused", about: "page" })), back: [] });
    const before = memorySystemPrompt(bot);
    await quiet();
    expect(before.startsWith(memorySystemPrompt(bot))).toBe(true);
    const text = applyPicks("", Array.from({ length: 5 }, (_, i) => pick(`Choice ${i}`, `Blue ${i} ${"and wide ".repeat(i === 2 ? 30 : 8)}`, NOW - (20 + i) * DAY)))!.text;
    const gone = currentPicks(text)[2]!.id;
    const away = Object.assign(new Set([gone]), { notice: "\nSettled before. When a message touches one of these, read it before you act or answer: one search for the subject in memory/resting.md gives the question, the whole answer and the day.\n[1 older choice: page]" });
    for (const max of [60, 120, 200, 300, 600, 1_000]) {
      const [was, now] = [picksBlock(text, max, NOW), picksBlock(text, max, NOW, away)];
      const shown = (block: string) => currentPicks(text).filter((entry) => entry.id !== gone && pickShown(entry, shownPicks(block))).length;
      expect(Buffer.byteLength(now)).toBeLessThanOrEqual(Buffer.byteLength(was));
      expect(promptTokens(now)).toBeLessThanOrEqual(Math.max(max, promptTokens(was)));
      expect(shown(now)).toBeGreaterThanOrEqual(shown(was));
    }
  });

  /** `days` of `count` answers each, every fifth a rule, and the night after each day. */
  const filled = (days: number, count: number) => {
    const entries = Array.from({ length: days * count }, (_, n): PickEntry => {
      const [day, i] = [Math.floor(n / count), n % count];
      return { id: pickStamp(NOW + day * DAY + i * 60_000), key: `${n % 5 ? "Order" : "Rule"} ${day}x${i}`, picked: `${n % 5 ? "Packed and sent" : "Only with a yes"} ${"and so on ".repeat((day + i) % 7)}`.trim(), over: [], overPictures: [], files: [], tweaks: [], extra: [] };
    });
    const list = Array.from({ length: days }, (_, day): RestNight => ({
      runId: `n${day}-choices`, at: NOW + day * DAY + 3_600_000,
      lines: entries.slice(day * count, (day + 1) * count).map((entry, i) => ({ kind: "pick", id: entry.id, text: `${entry.key}: ${entry.picked}`, why: "go-ahead", mark: pickMark(entry), ...((day * count + i) % 5 ? { back: false, about: `parcel ${day}x${i}`, keys: ["box"] } : { back: true, reach: "always" as const, about: `rule ${day}x${i}`, keys: ["box"] }) })),
    }));
    const text = (to: number) => renderTimeline({ head: "", entries: entries.slice(0, to) });
    return { entries, list, text };
  };
  const reread = (list: RestNight[]) => parseResting(renderResting(list))!;

  it.each([3, 10, 18])("stays within its size for a year of %i answers a day, one in and one out", (count) => {
    Object.assign(REST, was);
    const { entries, list, text } = filled(365, count);
    for (const day of [3, 90, 364]) {
      let before: Set<string> | undefined;
      for (let n = day * count; n <= (day + 1) * count; n++) {
        const nights = reread(list.slice(0, n === (day + 1) * count ? day + 1 : day));
        const away = restingPicks(text(n), nights);
        const block = picksBlock(text(n), Infinity, NOW + day * DAY, away);
        expect(Buffer.byteLength(block)).toBeLessThanOrEqual(REST.bytes);
        const own = entries.slice(0, n);
        expect(own.slice(-20).every(({ id }) => !away.has(id))).toBe(true);
        const left = own.filter(({ id }) => away.has(id));
        const size = ({ key, picked }: PickEntry) => (key.startsWith("Rule") ? key.length + picked.length : 0);
        const kinds = ["Order", "Rule"].map((kind) => own.slice(0, -20).filter(({ key }) => key.startsWith(kind)).sort((a, b) => size(b) - size(a)).map(({ id }) => away.has(id)));
        // the oldest first, of the rules the longest, and no rule before the last of the others
        for (const gone of kinds) expect(gone).toEqual(gone.toSorted((a, b) => +b - +a));
        if (kinds[1]!.includes(true)) expect(kinds[0]).not.toContain(false);
        const names = /older choices: (.*)\]/.exec(away.notice ?? "")?.[1] ?? "";
        const most = left.reduce((sum, { key }) => sum + Buffer.byteLength(key) + 4, 0);
        const firm = left.filter(({ key }) => key.startsWith("Rule"));
        // once a rule has to leave, the names take only what is over
        if (left.length && !firm.length) expect(Buffer.byteLength(names)).toBeGreaterThan(Math.min(REST.names - 30, most / 2));
        const full = away.notice?.includes("Older rules");
        if (names) expect(names.startsWith((firm.length ? firm : left).at(-1)!.key.replace("Order", "parcel").replace("R", "r"))).toBe(true);
        if (!full) expect(firm.filter(({ key }) => !names.split(", ").includes(key.replace("R", "r")))).toEqual([]);
        if (before && n < (day + 1) * count) expect([...away].filter((id) => !before!.has(id)).length).toBeLessThanOrEqual(8);
        before = away;
      }
    }
  });

  it.each([390, 430])("gives the names only what is left when answers of %i bytes that must stand whole fill the front", (size) => {
    Object.assign(REST, was);
    const entries = Array.from({ length: 550 }, (_, n): PickEntry => ({
      id: pickStamp(NOW + n * 3_600_000), key: n < 450 ? `Parcel ${n}` : `Slot ${n}`, picked: n < 450 || n === 549 ? "Packed and sent" : `Keep <slot> ${"and so on ".repeat(60)}`.slice(0, size - 40).trim(), over: [], overPictures: [], files: [], tweaks: [], extra: [],
    }));
    // the newest has its label too: the sorting is done
    const nights = reread([{ runId: "n-choices", at: NOW + 600 * 3_600_000, lines: [...entries.slice(0, 450), entries.at(-1)!].map((entry, n) => ({
      kind: "pick", id: entry.id, text: `${entry.key}: ${entry.picked}`, why: "go-ahead", mark: pickMark(entry), back: false, about: `parcel with its own long name ${n}`, keys: ["box"],
    })) }]);
    const text = renderTimeline({ head: "", entries });
    const block = picksBlock(text, Infinity, NOW + 600 * 3_600_000, restingPicks(text, nights));
    const whole = Buffer.byteLength(block.slice(0, block.indexOf("\nSettled before")));
    expect(block).toMatch(size === 390 ? /\n\[450 older choices: parcel/ : /\n\[450 older choices\]/);
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(Math.max(REST.bytes, whole + 400));
  });

  it("shows the same front on both PCs, whatever the order of nights and the hour", () => {
    Object.assign(REST, was);
    const { list, text } = filled(200, 10);
    const show = (nights: RestNight[], at: number) => {
      vi.setSystemTime(at);
      const away = restingPicks(text(2_000), nights);
      return [picksBlock(text(2_000), Infinity, NOW + 200 * DAY, away), ...away];
    };
    const one = show(reread(list), NOW + 200 * DAY);
    const two = mergeResting(renderResting(list.slice(100)), renderResting(list.slice(0, 120)));
    for (const at of [new Date(2027, 5, 6, 23, 59).getTime(), new Date(2027, 5, 7, 0, 1).getTime(), NOW - 400 * DAY]) expect(show(parseResting(two)!, at)).toEqual(one);
  });

  it("never makes a name of what no night sorted, an Undo brought back or the lookup holds back", () => {
    Object.assign(REST, { bytes: 3_000, newest: 0 });
    const { entries, list, text } = filled(10, 10);
    const show = (nights: RestNight[], own = text(100)) => restingPicks(own, reread(nights));
    expect(show(list).has(entries[1]!.id)).toBe(true);
    expect(show([{ ...list[0]!, undoneAt: list[9]!.at }, ...list.slice(1)]).has(entries[1]!.id)).toBe(false);
    expect(show([{ ...list[0]!, lines: list[0]!.lines.filter(({ id }) => id !== entries[1]!.id) }, ...list.slice(1)]).has(entries[1]!.id)).toBe(false);
    const secret = renderTimeline({ head: "", entries: entries.map((entry, i) => i === 1 ? { ...entry, picked: "password is hunter2hunter2" } : entry) });
    const marks = currentPicks(secret).find(({ id }) => id === entries[1]!.id)!;
    expect(show([{ ...list[0]!, lines: list[0]!.lines.map((line) => line.id === marks.id ? { ...line, mark: pickMark(marks) } : line) }, ...list.slice(1)], secret).has(marks.id)).toBe(false);
  });

  it("shows the newest words in every window, never the old ones alone", () => {
    const text = applyPicks("", [
      pick("Mail to members", "Yes, always send it", NOW - 9 * DAY), ...Array.from({ length: 12 }, (_, i) => pick(`Box ${i}`, "Sent off today", NOW - (8 - i / 2) * DAY)),
      { kind: "tweak" as const, key: "Mail to members", said: "No, ask me first", at: NOW - DAY },
    ])!.text;
    for (let max = 20; max < 400; max += 3) {
      const block = picksBlock(text, max, NOW);
      if (block.includes("always send it")) expect(block).toContain("ask me first");
    }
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
    await quiet(3_600_000);
    sleep.onSettled(bot);
    await quiet(0);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(memorySystemPrompt(bot)).not.toContain("Sidebar width");
  });

  it("starts at the first finish from four local time, also on a busy day", async () => {
    sleep.dispose();
    vi.setSystemTime(NOW - 8 * 3_600_000 - 1);
    sleep = start();
    sleep.onSettled(bot);
    await quiet(0);
    expect(asked).not.toHaveBeenCalled();
    await quiet(1);
    expect(asked).not.toHaveBeenCalled();
    sleep.onSettled(bot);
    await quiet(0);
    expect(asked).toHaveBeenCalledTimes(1);
    for (let n = 0; n < 70; n++) {
      sleep.onSettled(bot);
      await quiet(600_000);
    }
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("counts failed attempts across restarts, and waits for both an hour and another reply", async () => {
    plan = null;
    await quiet(0);
    expect(asked).toHaveBeenCalledTimes(1);
    sleep.onSettled(bot);
    await quiet(3_600_000);
    sleep.dispose();
    sleep = start();
    await quiet(0);
    expect(asked).toHaveBeenCalledTimes(1);
    for (const count of [2, 3, 3]) {
      sleep.onSettled(bot);
      await quiet(0);
      expect(asked).toHaveBeenCalledTimes(count);
      await quiet(3_600_000);
    }
    await nextNight(full());
    expect(asked).toHaveBeenCalledTimes(4);
  });

  it("reviews one bot at a time and never starts a queued reply before four the next day", async () => {
    sleep.dispose();
    const other = `rest-night-${++seq}`;
    writeMemoryFile(other, NOTES);
    mkdirSync(join(workspaceDir(other), "memory"), { recursive: true });
    writeFileSync(join(workspaceDir(other), "memory", PICKS_FILE), TIMELINE);
    let finish!: (plan: RestPlan) => void;
    asked.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    vi.setSystemTime(NOW + DAY / 2 - 60_000);
    sleep = start({ bots: () => [bot, other] });
    sleep.onSettled(other);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked.mock.calls.map(([id]) => id)).toEqual([bot]);
    await vi.advanceTimersByTimeAsync(60_000);
    finish(full());
    await sleep.idle();
    expect(asked.mock.calls.map(([id]) => id)).toEqual([bot]);
    await vi.advanceTimersByTimeAsync(4 * 3_600_000);
    sleep.onSettled(other);
    sleep.onSettled(bot);
    await quiet(0);
    expect(asked.mock.calls.map(([id]) => id)).toEqual([bot, other, bot]);
  });

  it("asks while busy, skips Auto Notes off, then writes the one answer at the next idle finish", async () => {
    enabled = false;
    await quiet();
    expect(asked).not.toHaveBeenCalled();
    enabled = busy = true;
    duringPlan = () => sleep.onTurn(bot);
    sleep.onSettled(bot);
    await quiet(0);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(topic(RESTING_FILE)).toBeNull();
    busy = false;
    sleep.onSettled(bot);
    await quiet(0);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(memorySystemPrompt(bot)).not.toContain("Sidebar width");
  });

  it("writes nothing when nothing moved, without hiding yesterday's Undo", async () => {
    await quiet();
    const before = sleep.latest(bot);
    await nextNight(full());
    expect(asked).toHaveBeenCalledTimes(2);
    expect(nights().map(({ lines }) => lines.length)).toEqual([2]);
    expect(sleep.latest(bot)).toEqual(before);
    expect(archived).toHaveBeenCalledTimes(1);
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
