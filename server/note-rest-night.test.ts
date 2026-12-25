import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createDreamLive } from "./dream-live.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import type { NoteGenerator } from "./memory-pass.ts";
import { syncBotMemory, type MemorySyncLedger } from "./memory-sync.ts";
import { createMemorySleep, SLEEP_GAP_MS, SLEEP_IDLE_MS, type MemorySleep } from "./memory-sleep.ts";
import { restartWaits, restPlan, type RestItem, type RestPlan } from "./note-rest-plan.ts";
import { backNow, mergeResting, parseResting, renderResting, RESTING_FILE, restingItems, retireCorrected, standing } from "./note-rest.ts";
import { loadedItems } from "./note-use.ts";
import { sha8 } from "./memory-clean.ts";
import { applyPicks, currentPicks, PICKS_FILE } from "./picks.ts";
import { createRestBack } from "./rest-back.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { memoryFileRaw, memorySystemPrompt, readMemoryTopic, restingNow, returnedSince, workspaceDir, writeMemoryFile } from "./workspace.ts";

const lock = vi.hoisted(() => ({ path: "", reads: 0, writes: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync(...args: Parameters<typeof readFileSync>) {
      if (args[0] === lock.path) {
        lock.reads++;
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      }
      return fs.readFileSync(...args);
    },
  };
});
vi.mock("./atomic.ts", async (original) => {
  const atomic = await original<typeof import("./atomic.ts")>();
  return {
    ...atomic,
    writeFileAtomic(...args: Parameters<typeof atomic.writeFileAtomic>) {
      if (args[0] === lock.path) lock.writes++;
      atomic.writeFileAtomic(...args);
    },
  };
});

const temps = createTempDirs();
afterAll(() => temps.remove());
const NOW = new Date(2026, 10, 19, 12).getTime();
const DAY = 24 * 60 * 60_000;
const NOTES = "# Memory\r\n\r\n- Works in Lisbon\r\n- Likes tea\r\n- Goal: open a bakery\r\n## Home\n- Cat is called Miso\n- Uses pnpm";
const pick = (key: string, picked: string, at: number) => ({ kind: "pick" as const, key, picked, said: picked, at });
const TIMELINE = applyPicks("", [
  { ...pick("Sidebar width", "240 px", NOW - 60 * DAY), said: "make the sidebar 240 px wide" },
  pick("Merge the login fix", "Yes, go ahead, and put the same change on both release branches once the checks there are green", NOW - 50 * DAY),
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
  let judge: NoteGenerator | null;
  let duringPlan: () => void;
  let busy: boolean;
  let archived: ReturnType<typeof vi.fn<(botId: string, run: { runId: string; count: number }) => void>>;
  let sleep: MemorySleep;

  const picksPath = () => join(workspaceDir(bot), "memory", PICKS_FILE);
  const topic = (name: string) => readMemoryTopic(bot, name);
  const idOf = (key: string) => currentPicks(topic(PICKS_FILE)).find((entry) => entry.key === key)?.id ?? /^## (.+?) \| Launch/m.exec(TIMELINE)![1]!;
  const choice = (key: string, picked: string, why: RestItem["why"] = "small-unused"): RestItem => ({ kind: "pick", id: idOf(key), text: `${key}: ${picked}`, why, lastUsed: "2026-10-02" });
  const note = (text: string): RestItem => ({ kind: "note", id: sha8(text), text, why: "small-unused" });
  const dream = () => createDreamLive({ dataDir, pc: () => "pc-1", threads: () => [], packet: () => null, busy: () => false, cite: async () => {}, merged: () => null, checked: async () => {}, reverted: async () => () => false });
  const start = (judged = true) => createMemorySleep({
    dataDir, bots: () => [bot], live: () => mode === "live", ...(judged ? { judges: () => ({ claude: judge, gemini: judge }) } : {}), enabled: () => true, busy: () => busy, changed: () => {},
    archived, restPlan: asked, dream: dream(),
  });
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
  const full = () => ({ rest: [choice("Sidebar width", "240 px"), choice("Merge the login fix", "Yes, go ahead", "go-ahead"), note("- Likes tea"), note("- Uses pnpm")], back: [] });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(console, "info").mockImplementation(() => {});
    dataDir = temps.make(join(tmpdir(), "note-rest-"));
    bot = `rest-night-${++seq}`;
    mode = "live";
    judge = async () => "{}";
    duringPlan = () => {};
    busy = false;
    archived = vi.fn<(botId: string, run: { runId: string; count: number }) => void>();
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
    lock.path = "";
    sleep.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const small = async (notes: string[], timeline: string) => {
    writeMemoryFile(bot, `# Memory\n\n${notes.join("\n")}\n`);
    writeFileSync(picksPath(), timeline);
    asked.mockImplementation((id) => restPlan(id, {
      folder: workspaceDir, dataDir, resting: restingNow, since: () => NOW - 60 * DAY,
      rows: (_bot, from) => Array.from({ length: 20 }, () => ({ at: from, who: "user", text: "hello" })),
      generate: async (prompt) => JSON.stringify({
        used: [], broken: [], replaced: [], once: [], keep: [],
        harm: Object.fromEntries([...prompt.matchAll(/^(\d+)\* [NC] /gm)].map(([, n]) => [n, 1])),
      }),
    }));
    vi.setSystemTime(NOW - 7 * DAY);
    await asked(bot);
    vi.setSystemTime(NOW);
    await quiet();
  };

  it("keeps a returned note and choice through the next quiet spell that day", async () => {
    const pdf = "- Reports go out as PDF (noted 2026-10-20)";
    await small([pdf], "## 2026-10-21 09:00 | Page colour | current\n- Picked: Green\n");
    expect(memoryFileRaw(bot)).not.toContain(pdf);
    expect(memorySystemPrompt(bot)).not.toContain("Page colour");
    await vi.advanceTimersByTimeAsync(5 * 3_600_000);
    expect(sleep.back(bot, restingNow(bot))).toBe(true);
    writeMemoryFile(bot, memoryFileRaw(bot) + "- Uses pnpm (noted 2026-11-19)\n");
    sleep.onSettled(bot);
    await quiet(SLEEP_GAP_MS);
    expect(asked).toHaveBeenCalledTimes(3);
    expect(memoryFileRaw(bot)).toContain(pdf);
    expect(memorySystemPrompt(bot)).toContain("Page colour");
    expect(archived).toHaveBeenCalledTimes(1);
    expect(topic("dreamed.md")!.split(pdf)).toHaveLength(2);
  });

  it("rests nothing once a sync changed the chat it read, and still brings back what a day needed", async () => {
    await quiet();
    expect(memoryFileRaw(bot)).not.toContain("- Likes tea");
    const before = memoryFileRaw(bot);
    await nextNight({ rest: [choice("Card corners", "Round")], back: [note("- Likes tea")], stands: () => false });
    expect(memorySystemPrompt(bot)).toContain("Card corners");
    expect(memoryFileRaw(bot)).toContain("- Likes tea");
    expect(memoryFileRaw(bot)).not.toBe(before);
  });

  it("leaves a note at rest when another PC's undo of its return comes in while the plan is made", async () => {
    await quiet();
    const nights = parseResting(topic(RESTING_FILE)!)!;
    const line = nights[0]!.lines.find(({ text }) => text === "- Likes tea")!;
    const undone = { runId: "other-pc", at: nights[0]!.at + 3_600_000, undoneAt: nights[0]!.at + 7_200_000, lines: [{ ...line, back: true, lastUsed: "2026-11-18" }] };
    duringPlan = () => writeFileSync(join(workspaceDir(bot), "memory", RESTING_FILE), renderResting([...nights, undone]));
    await nextNight({ rest: [], back: [{ ...note("- Likes tea"), lastUsed: "2026-11-18" }] });
    expect(memoryFileRaw(bot)).not.toContain("- Likes tea");
    await nextNight({ rest: [], back: [{ ...note("- Likes tea"), lastUsed: "2026-11-20", undone: undone.at }] });
    expect(memoryFileRaw(bot)).toContain("- Likes tea");
  });

  it("keeps standing rules in English and Korean even when every label says small", async () => {
    const rules = [
      "Always answer customers in formal language", "고객에게는 항상 존댓말로 답한다",
      "Never deploy on a Friday", "금요일에는 배포 금지",
      "Do not post photos of the team", "팀 사진은 올리지 마세요",
      "Commit messages must be in English", "커밋 메시지는 반드시 영어로 쓴다",
    ].map((text) => `- ${text} (noted 2026-10-20)`);
    await small([...rules, "- Likes tea (noted 2026-10-20)"], "");
    expect(memoryFileRaw(bot).trim()).toBe(`# Memory\n\n${rules.join("\n")}`);
  });

  it("keeps standing choices even when a saved plan wants them to rest", async () => {
    const rules = ["Never answer clients in English", "Always write them in English", "They must go out as PDF with the VAT line", "고객에게는 항상 존댓말로 답하기", "금요일에는 배포 금지"];
    const timeline = rules.map((picked, n) => `## 2026-10-21 09:0${n} | Item ${n} | current\n- Picked: ${picked}\n`).join("\n");
    await small([], timeline);
    expect((await asked(bot))!.rest).toEqual([]);
    expect(sleep.rest(bot, { rest: rules.map((picked, n) => choice(`Item ${n}`, picked)), back: [] }, NOW)).toBeNull();
    for (const picked of rules) expect(memorySystemPrompt(bot)).toContain(picked);
  });

  it("returns notes and choices silently with Auto Notes off and starts their waits again when enabled", async () => {
    const pdf = "- Reports go out as PDF (noted 2026-10-20)";
    await small([pdf], TIMELINE);
    expect(memorySystemPrompt(bot)).not.toContain(pdf);
    expect(memorySystemPrompt(bot)).not.toContain("240 px");
    const generate = vi.fn(() => null);
    const back = createRestBack({
      resting: restingNow, timeline: () => topic(PICKS_FILE), notes: memoryFileRaw, generate, enabled: () => false, busy: () => false, alone: () => false,
      back: sleep.back, returned: returnedSince,
    });
    back.look(bot, "thread", [{ id: "m1", at: NOW, role: "user", kind: "text", text: "Send the report as usual" }], "m1");
    await back.idle();
    expect(generate).not.toHaveBeenCalled();
    expect(archived).toHaveBeenCalledTimes(1);
    expect(memorySystemPrompt(bot, false, false)).toContain(pdf);
    expect(memorySystemPrompt(bot, false, false)).toContain("240 px");
    vi.setSystemTime(NOW + 30 * DAY);
    restartWaits(dataDir, bot);
    expect((await asked(bot))!.rest).toEqual([]);
    vi.setSystemTime(NOW + 45 * DAY);
    expect((await asked(bot))!.rest.map(({ text }) => text)).toContain("Sidebar width: 240 px");
    expect((await asked(bot))!.rest.map(({ text }) => text)).not.toContain(pdf);
    vi.setSystemTime(NOW + 52 * DAY);
    expect((await asked(bot))!.rest.map(({ text }) => text)).toContain(pdf);
  });

  it.each([
    ["owner", 0, true], ["owner", 170, true], ["group", 170, false], ["none", 0, false],
  ] as const)("sends a returned note once to a fresh %s chat at line %i", async (view, at, loads) => {
    const pdf = "- Reports go out as PDF (noted 2026-11-10)";
    const facts = Array.from({ length: 260 }, (_, n) => `- Fact ${n} about the harbor`);
    facts.splice(at, 0, pdf);
    writeMemoryFile(bot, facts.join("\n"));
    expect(sleep.rest(bot, { rest: [note(pdf)], back: [] }, NOW)).not.toBeNull();
    const back = createRestBack({
      resting: restingNow, timeline: () => topic(PICKS_FILE), notes: memoryFileRaw, generate: () => async () => '{"sure": [1], "maybe": []}', enabled: () => true, busy: () => false,
      alone: () => false, back: sleep.back, returned: returnedSince,
    });
    back.look(bot, "thread", [{ id: "m1", at: NOW, role: "user", kind: "text", text: "Send the report as usual" }], "m1");
    await back.idle();
    const system = view === "none" ? "" : memorySystemPrompt(bot, false, true, view === "owner");
    expect(system.includes(pdf)).toBe(loads);
    expect(Boolean(back.opens(bot, "thread", undefined, view)?.text.includes("Reports go out as PDF"))).toBe(!loads);
    if (loads) expect(back.waiting(bot, "thread")).toBeUndefined();
  });

  it("gives the chat the note it needs when that goes back to a part of long notes no chat loads", async () => {
    const pdf = "- Reports go out as PDF";
    const facts = Array.from({ length: 260 }, (_, n) => `- Fact ${n} about the harbor`);
    writeMemoryFile(bot, [...facts.slice(0, 170), pdf, ...facts.slice(170)].join("\n"));
    expect(sleep.rest(bot, { rest: [note(pdf)], back: [] }, NOW)).not.toBeNull();
    const back = createRestBack({
      resting: restingNow, timeline: () => topic(PICKS_FILE), notes: memoryFileRaw, generate: () => async () => '{"sure": [1], "maybe": []}', enabled: () => true, busy: () => false,
      alone: () => false, back: sleep.back, returned: returnedSince,
    });
    back.look(bot, "thread", [{ id: "m1", at: NOW, role: "user", kind: "text", text: "Send the report as usual" }], "m1");
    await back.idle();
    expect(memoryFileRaw(bot)).toContain(pdf);
    expect(memorySystemPrompt(bot)).not.toContain(pdf);
    expect(back.opens(bot, "thread")!.text).toContain("Reports go out as PDF");
    expect(back.waiting(bot, "thread")!.text).toContain("Reports go out as PDF");
    writeMemoryFile(bot, memoryFileRaw(bot).replace(pdf, "- Reports go out as Word files"));
    expect(back.waiting(bot, "thread")).toBeUndefined();
  });

  it.each(["\u2028", "\u2029"])("keeps a pasted separator through two nights and a return (%j)", async (separator) => {
    const text = "- Invoices go to billing@harbor.test" + separator + "cc the owner (noted 2026-10-20)";
    const pdf = "- Reports go out as PDF (noted 2026-10-20)";
    await small([pdf, text], "## 2026-10-21 09:00 | Page colour | current\n- Picked: Green\n");
    expect(memoryFileRaw(bot)).not.toContain(text);
    expect(parseResting(topic("resting.md")!)).not.toBeNull();
    expect(restingNow(bot).map((item) => item.text).sort()).toEqual([pdf, text, "Page colour: Green"].sort());
    await nextNight({ rest: [], back: [] });
    expect(restingNow(bot).map((item) => item.text)).toContain(text);
    expect(sleep.back(bot, [note(text)])).toBe(true);
    expect(memoryFileRaw(bot)).toContain(text);
  });

  it("rests the choices, moves the notes word for word and leaves decisions.md as it is", async () => {
    await quiet();
    expect(topic(PICKS_FILE)).toBe(TIMELINE);
    expect(memoryFileRaw(bot)).toBe("# Memory\r\n\r\n- Works in Lisbon\r\n- Goal: open a bakery\r\n## Home\n- Cat is called Miso");
    expect(topic("dreamed.md")).toContain("\n- Likes tea\n  - from MEMORY.md:4 on 2026-11-19: ");
    const [night] = parseResting(topic("resting.md")!)!;
    expect(night!.lines.map(({ kind, text, why, lastUsed }) => [kind, text, why, lastUsed])).toEqual([
      ["pick", "Sidebar width: 240 px", "small-unused", "2026-10-02"],
      ["pick", "Merge the login fix: Yes, go ahead", "go-ahead", "2026-10-02"],
      ["note", "- Likes tea", "small-unused", undefined],
      ["note", "- Uses pnpm", "small-unused", undefined],
    ]);
    const text = memorySystemPrompt(bot);
    expect(text).not.toMatch(/240 px|login fix|Likes tea|pnpm/);
    expect(text).toContain("[2 older choices rest");
    const run = sleep.latest(bot)!;
    expect(run).toMatchObject({ runId: night!.runId, moved: 0, undoable: true, rest: { goAheads: 1, choices: 1, notes: 2, back: 0, kept: 4 } });
    expect(run.rest).toHaveProperty("items", [
      { text: "Sidebar width: 240 px", back: false, kind: "choice" },
      { text: "Merge the login fix: Yes, go ahead", back: false, kind: "go-ahead" },
      { text: "- Likes tea", back: false, kind: "note" },
      { text: "- Uses pnpm", back: false, kind: "note" },
    ]);
    expect(run.rest!.beforeBytes).toBeGreaterThan(run.rest!.afterBytes);
    expect(archived).toHaveBeenCalledWith(bot, expect.objectContaining({ runId: night!.runId, rest: expect.objectContaining({ goAheads: 1, choices: 1, notes: 2 }) }));
  });

  it("a resting choice said again is not saved a second time, and loads once when it comes back", async () => {
    await quiet();
    expect(applyPicks(topic(PICKS_FILE)!, [{ ...pick("Sidebar width", "240 px", NOW + DAY), said: "keep the sidebar 240 px wide" }])).toBeNull();
    await nextNight({ rest: [], back: [choice("Sidebar width", "240 px")] });
    expect(memorySystemPrompt(bot).split("240 px")).toHaveLength(2);
  });

  it("a yes that is over is no line that loads and none that rests", async () => {
    const over = "## 2026-11-18 09:00 | Push the login fix? | current\n- Picked: Push it\n- Asked: Push the login fix?\n- Said: \"Push it\"\n- Tapped: yes\n";
    writeFileSync(picksPath(), `${TIMELINE.trimEnd()}\n\n${over}`);
    plan = { rest: [choice("Merge the login fix", "Yes, go ahead", "go-ahead"), { kind: "pick", id: "2026-11-18 09:00", text: "Push the login fix?: Push it", why: "go-ahead" }], back: [] };
    await quiet();
    expect(memorySystemPrompt(bot)).not.toContain("Push the login fix");
    expect(memorySystemPrompt(bot)).toContain("[1 older choice rests");
    expect(loadedItems(memoryFileRaw(bot), topic(PICKS_FILE)!).map(({ text }) => text).join()).not.toContain("Push the login fix");
  });

  it("remembers when a note came back once the person undid that night", async () => {
    await quiet();
    await nextNight({ rest: [], back: [{ ...note("- Likes tea"), lastUsed: "2026-11-19" }] });
    expect(memoryFileRaw(bot)).toContain("- Likes tea");
    const { at } = parseResting(topic("resting.md")!)!.at(-1)!;
    expect(sleep.undo(bot, sleep.latest(bot)!.runId).ok).toBe(true);
    expect(restingNow(bot).find(({ text }) => text === "- Likes tea")?.undone).toBe(at);
  });

  it("still shows and undoes a night saved before it said what it kept", async () => {
    await quiet();
    const path = join(dataDir, "memory-sleep.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    const { rest } = state.bots[bot].night;
    delete rest.kept;
    for (const item of rest.items) delete item.kind;
    sleep.dispose();
    writeFileSync(path, JSON.stringify(state));
    sleep = start();
    const run = sleep.latest(bot)!;
    expect(run).toMatchObject({ undoable: true, rest: { goAheads: 1, choices: 1, notes: 2 } });
    expect(run.rest).not.toHaveProperty("kept");
    expect(sleep.undo(bot, run.runId)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot)).toBe(NOTES);
  });

  it.each(["here", "on another PC", "before restart"])("never finishes a pending night undone %s", async (where) => {
    await quiet();
    const path = join(dataDir, "memory-sleep.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    const night = state.bots[bot].night;
    night.open = topic("resting.md");
    night.untold = true;
    sleep.dispose();
    writeMemoryFile(bot, NOTES);
    if (where === "before restart") night.undoneAt = Date.now();
    if (where !== "here") {
      const list = parseResting(night.open)!;
      list[0]!.undoneAt = Date.now();
      writeFileSync(join(workspaceDir(bot), "memory", "resting.md"), renderResting(list));
    }
    writeFileSync(path, JSON.stringify(state));
    if (where === "here") lock.path = join(workspaceDir(bot), "MEMORY.md");
    sleep = start();
    lock.path = "";
    if (where === "here") expect(sleep.undo(bot, night.runId)).toMatchObject({ ok: true });
    expect(sleep.back(bot, [])).toBe(true);
    expect(memoryFileRaw(bot)).toBe(NOTES);
    expect(restingNow(bot)).toEqual([]);
    const saved = JSON.parse(readFileSync(path, "utf8")).bots[bot].night;
    expect(saved.undoneAt).toBeDefined();
    expect(saved.open).toBeUndefined();
    expect(saved.untold).toBeUndefined();
  });

  it("undoes the whole night byte for byte and never takes those items again", async () => {
    await quiet();
    expect(sleep.undo(bot, sleep.latest(bot)!.runId)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot)).toBe(NOTES);
    expect(memorySystemPrompt(bot)).toContain("240 px");
    await nextNight(full());
    expect(asked).toHaveBeenCalledTimes(2);
    expect(memoryFileRaw(bot)).toBe(NOTES);
    expect(memorySystemPrompt(bot)).toMatch(/240 px[\s\S]*|login fix/);
    expect(memorySystemPrompt(bot)).not.toContain("older choice");
  });

  it("undoes an older night byte for byte, on this PC and the other, and the later night stays", async () => {
    const shared = temps.make(join(tmpdir(), "note-rest-sync-"));
    const [here, there] = [{ bots: {} }, { bots: {} }] as MemorySyncLedger[];
    const other = `${bot}-pc2`;
    const sync = () => {
      for (let round = 0; round < 2; round++) {
        syncBotMemory(shared, "bot-1", workspaceDir(bot), here!, { host: "desk" });
        syncBotMemory(shared, "bot-1", workspaceDir(other), there!, { host: "travel" });
      }
    };
    const both = () => [memoryFileRaw(other) === memoryFileRaw(bot), memorySystemPrompt(other).replaceAll(other, bot) === memorySystemPrompt(bot)];
    await quiet();
    const first = sleep.latest(bot)!.runId;
    await nextNight({ rest: [choice("Card corners", "Round"), note("- Works in Lisbon"), note("- Cat is called Miso")], back: [] });
    const second = sleep.latest(bot)!.runId;
    sync();
    expect(both()).toEqual([true, true]);
    sleep.dispose();
    sleep = start();
    expect(sleep.latest(bot)).toMatchObject({ runId: second, undoable: true, older: [first] });
    expect(sleep.undo(bot, first)).toMatchObject({ ok: true, restored: 2 });
    expect(memoryFileRaw(bot)).toBe("# Memory\r\n\r\n- Likes tea\r\n- Goal: open a bakery\r\n## Home\n- Uses pnpm");
    expect(memorySystemPrompt(bot)).toContain("240 px");
    expect(memorySystemPrompt(bot)).not.toContain("Card corners");
    expect(sleep.latest(bot)).toMatchObject({ runId: second, undoable: true, older: [] });
    sync();
    expect(both()).toEqual([true, true]);
    expect(sleep.undo(bot, second)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot)).toBe(NOTES);
    sync();
    expect(both()).toEqual([true, true]);
  });

  it.each(["mixed", "returns only"])("offers and takes back a night on a PC that never ran one (%s)", async (kind) => {
    const shared = temps.make(join(tmpdir(), "note-rest-sync-"));
    const [here, there] = [{ bots: {} }, { bots: {} }] as MemorySyncLedger[];
    const other = `${bot}-pc2`;
    const sync = () => {
      for (let round = 0; round < 2; round++) {
        syncBotMemory(shared, "bot-1", workspaceDir(bot), here!, { host: "desk" });
        syncBotMemory(shared, "bot-1", workspaceDir(other), there!, { host: "travel" });
      }
    };
    const second = createMemorySleep({ dataDir: temps.make(join(tmpdir(), "note-rest-")), bots: () => [], live: () => true, enabled: () => true, busy: () => false, changed: () => {} });
    await quiet();
    const first = sleep.latest(bot)!;
    await nextNight({ rest: kind === "mixed" ? [choice("Card corners", "Round"), note("- Works in Lisbon")] : [], back: [note("- Likes tea")] });
    const { runId, rest } = sleep.latest(bot)!;
    const text = memoryFileRaw(bot);
    sync();
    expect(second.latest(other)).toMatchObject({ runId, undoable: true, older: [first.runId], rest });
    expect(second.undo(other, runId)).toMatchObject({ ok: true });
    expect(memoryFileRaw(other)).toBe("# Memory\r\n\r\n- Works in Lisbon\r\n- Goal: open a bakery\r\n## Home\n- Cat is called Miso");
    sync();
    expect(memoryFileRaw(bot)).toBe(memoryFileRaw(other));
    expect(sleep.latest(bot)).toMatchObject({ runId, undoable: false, older: [first.runId] });
    expect(sleep.undo(bot, runId)).toEqual({ ok: false, error: "undone" });
    expect(second.undo(other, first.runId)).toMatchObject({ ok: true });
    expect(memorySystemPrompt(other)).toContain("240 px");
    expect(memorySystemPrompt(other)).toContain("Uses pnpm");
    sync();
    expect(memoryFileRaw(bot)).toBe(memoryFileRaw(other));
    expect(sleep.latest(bot)).toMatchObject({ undoable: false, older: [] });
    expect(text).toContain("Likes tea");
    second.dispose();
  });

  it("keeps a note whose heading states a rule, a permission or a goal", async () => {
    const notes = ["## Never publish these names", "- Blue Orchard", "### Clients", "- Red Lantern", "- Partners:", "- Green Kettle", "## Written permission required before", "- A preview", "## 공개 금지", "- 푸른 정원", "## 이번 달 목표", "- 책 한 권", "## Home", "- Tea at noon", "- Blue mug"];
    writeMemoryFile(bot, `# Memory\n${notes.join("\n")}\n`);
    plan = { rest: notes.filter((line) => line.startsWith("- ")).map(note), back: [] };
    await quiet();
    expect(memoryFileRaw(bot)).toBe(`# Memory\n${notes.slice(0, -2).join("\n")}\n`);
  });

  it("keeps at rest what a later night rested again when an older night is undone", async () => {
    await quiet();
    const first = sleep.latest(bot)!.runId;
    await nextNight({ rest: [], back: [choice("Sidebar width", "240 px"), note("- Likes tea")] });
    const second = sleep.latest(bot)!.runId;
    await nextNight({ rest: [choice("Sidebar width", "240 px"), note("- Likes tea")], back: [] });
    expect(sleep.latest(bot)!.older).toEqual([first, second]);
    expect(sleep.undo(bot, first)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot)).toBe(NOTES.replace("- Likes tea\r\n", ""));
    expect(memorySystemPrompt(bot)).toContain("login fix");
    expect(memorySystemPrompt(bot)).not.toMatch(/240 px|Likes tea/);
    expect(sleep.undo(bot, sleep.latest(bot)!.runId)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot)).toBe(NOTES);
    expect(memorySystemPrompt(bot)).toContain("240 px");
  });

  it("brings back what a night asks for, a note to the place it left, and Undo takes that back too", async () => {
    await quiet();
    const rested = memoryFileRaw(bot);
    await nextNight({ rest: [choice("Card corners", "Round")], back: [choice("Sidebar width", "240 px"), note("- Likes tea")] });
    expect(memoryFileRaw(bot)).toBe("# Memory\r\n\r\n- Works in Lisbon\r\n- Likes tea\r\n- Goal: open a bakery\r\n## Home\n- Cat is called Miso");
    expect(memorySystemPrompt(bot)).toContain("240 px");
    expect(memorySystemPrompt(bot)).not.toMatch(/Card corners|login fix/);
    expect(sleep.latest(bot)!.rest).toMatchObject({ choices: 1, notes: 0, back: 2 });
    expect(sleep.undo(bot, sleep.latest(bot)!.runId)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot)).toBe(rested);
    expect(memorySystemPrompt(bot)).not.toMatch(/240 px|login fix/);
    expect(memorySystemPrompt(bot)).toContain("Card corners");
  });

  it.each(["another PC's chat brought it back too", "the night it left in is undone already"])("keeps a note loaded when the night that brought it back is undone and %s", async (why) => {
    plan = { rest: [note("- Likes tea")], back: [] };
    await quiet();
    const left = sleep.latest(bot)!.runId;
    await nextNight({ rest: [], back: [note("- Likes tea")] });
    const returned = sleep.latest(bot)!.runId;
    if (why.startsWith("the night")) expect(sleep.undo(bot, left)).toMatchObject({ ok: true });
    else {
      const nights = parseResting(topic("resting.md")!)!;
      writeFileSync(join(workspaceDir(bot), "memory", "resting.md"), renderResting(backNow(nights, nights.at(-1)!.lines, Date.now())));
    }
    expect(sleep.undo(bot, returned)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot)).toBe(NOTES);
  });

  it("never offers a chat return as a night to undo on another PC", async () => {
    await quiet();
    const first = sleep.latest(bot)!.runId;
    expect(sleep.back(bot, [note("- Likes tea")])).toBe(true);
    const other = createMemorySleep({ dataDir: temps.make(join(tmpdir(), "note-rest-")), bots: () => [], live: () => true, enabled: () => true, busy: () => false, changed: () => {} });
    try {
      expect(other.latest(bot)?.runId).toBe(first);
    } finally {
      other.dispose();
    }
  });

  it("may rest again what a night brought back, never a note or choice a person did", async () => {
    await quiet();
    await nextNight({ rest: [], back: [choice("Sidebar width", "240 px"), note("- Likes tea")] });
    writeMemoryFile(bot, `${memoryFileRaw(bot)}\n- Uses pnpm`);
    writeFileSync(picksPath(), applyPicks(topic(PICKS_FILE)!, [{ kind: "tweak", key: "Merge the login fix", said: "only after the tests", at: Date.now() }])!.text);
    await nextNight(full());
    const text = memorySystemPrompt(bot);
    expect(text).not.toMatch(/240 px|Likes tea/);
    expect(text).toMatch(/only after the tests/);
    expect(text).toContain("- Uses pnpm");
  });

  it("never rests a goal, a rule, or what was typed or changed while the plan was made", async () => {
    plan!.rest.push({ kind: "pick", id: idOf("Launch"), text: "Launch: Ship the beta in January", why: "small-unused" }, note("- Goal: open a bakery"), choice("Card corners", "Round"));
    duringPlan = () => writeFileSync(picksPath(), applyPicks(TIMELINE, [
      { kind: "tweak", key: "Sidebar width", said: "wider", at: NOW },
      pick("Card corners", "Square", NOW),
    ])!.text);
    await quiet();
    const text = memorySystemPrompt(bot);
    for (const kept of ["Ship the beta in January", "- Goal: open a bakery", "240 px", "Square"]) expect(text).toContain(kept);
    expect(text).not.toContain("login fix");
    expect(text).toContain("[1 older choice rests");
  });

  it("takes a note and a choice off the list between two nights, and the last night keeps its Undo", async () => {
    await quiet();
    const { runId } = sleep.latest(bot)!;
    const before = topic("resting.md")!;
    expect(sleep.back(bot, [choice("Sidebar width", "240 px"), note("- Likes tea")])).toBe(true);
    expect(memoryFileRaw(bot)).toBe("# Memory\r\n\r\n- Works in Lisbon\r\n- Likes tea\r\n- Goal: open a bakery\r\n## Home\n- Cat is called Miso");
    expect(memorySystemPrompt(bot)).toContain("240 px");
    expect(memorySystemPrompt(bot)).not.toContain("login fix");
    expect(archived).toHaveBeenCalledTimes(1);
    // the other PC still has the list of last night
    expect(restingItems(TIMELINE, memoryFileRaw(bot), parseResting(mergeResting(before, topic("resting.md")!))!).map(({ text }) => text)).toEqual(["Merge the login fix: Yes, go ahead", "- Uses pnpm"]);
    expect(sleep.back(bot, [note("- Likes tea")])).toBe(true);
    expect(sleep.latest(bot)).toMatchObject({ runId, undoable: true });
    expect(sleep.undo(bot, runId)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot).split(/\r?\n/).sort()).toEqual(NOTES.split(/\r?\n/).sort());
    expect([...standing(parseResting(topic("resting.md")!)!).values()].every(({ kept }) => kept)).toBe(true);
  });

  it.each(["here", "on a PC that never ran the night"])("leaves out of an Undo %s what was corrected or said again since", async (where) => {
    plan = { rest: [note("- Works in Lisbon"), note("- Likes tea"), note("- Uses pnpm")], back: [] };
    await quiet();
    const { runId } = sleep.latest(bot)!;
    const list = join(workspaceDir(bot), "memory", "resting.md");
    writeFileSync(list, retireCorrected(readFileSync(list, "utf8"), new Set(["- Likes tea"]), Date.now()));
    const now = "# Memory\r\n\r\n- Likes coffee\r\n- Goal: open a bakery\r\n## Home\n- Cat is called Miso\n- Uses pnpm (noted 2026-11-19)";
    writeMemoryFile(bot, now);
    if (where !== "here") {
      sleep.dispose();
      dataDir = temps.make(join(tmpdir(), "note-rest-"));
      sleep = start();
    }
    expect(sleep.undo(bot, runId)).toMatchObject({ ok: true, restored: 1 });
    expect(memoryFileRaw(bot)).toBe(now.replace("- Likes coffee", "- Works in Lisbon\r\n- Likes coffee"));
  });

  it("brings a note back beside one that differs in a sign only", async () => {
    writeMemoryFile(bot, "# Memory\n- Writes C++\n- Writes C#\n");
    plan = { rest: [note("- Writes C++")], back: [] };
    await quiet();
    expect(restingItems(TIMELINE, memoryFileRaw(bot), parseResting(topic("resting.md")!)!).map(({ text }) => text)).toEqual(["- Writes C++"]);
    expect(sleep.back(bot, [note("- Writes C++")])).toBe(true);
    expect(memoryFileRaw(bot)).toBe("# Memory\n- Writes C++\n- Writes C#\n");
  });

  it.each(["- Likes tea", "- Likes tea\n", "- Likes tea\r\n", "- Likes tea\n- Uses pnpm", "- Likes tea\r\n- Uses pnpm\r\n"])("gives back every byte of a file whose every line rested: %j", async (text) => {
    writeMemoryFile(bot, text);
    await quiet();
    expect(memoryFileRaw(bot)).toBe("");
    expect(sleep.undo(bot, sleep.latest(bot)!.runId)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot)).toBe(text);
  });

  it("brings the last line of a file back with no line end it never had", async () => {
    const text = "# Memory\r\n- Works in Lisbon\r\n- Likes tea";
    writeMemoryFile(bot, text);
    await quiet();
    expect(sleep.back(bot, [note("- Likes tea")])).toBe(true);
    expect(memoryFileRaw(bot)).toBe(text);
  });

  it("leaves a note in overflow when a pending return lands after it was restated", async () => {
    await quiet();
    const before = memoryFileRaw(bot);
    writeFileSync(join(workspaceDir(bot), "memory", "auto-notes-overflow.md"), "- Likes tea (noted 2026-11-19)\n");
    expect(sleep.back(bot, [note("- Likes tea")])).toBe(true);
    expect(memoryFileRaw(bot)).toBe(before);
  });

  it("leaves a note in overflow when the night is undone after it was restated", async () => {
    await quiet();
    const { runId } = sleep.latest(bot)!;
    writeFileSync(join(workspaceDir(bot), "memory", "auto-notes-overflow.md"), "- Likes tea (noted 2026-11-19)\n");
    expect(sleep.undo(bot, runId)).toMatchObject({ ok: true, skipped: 1 });
    expect(memoryFileRaw(bot)).toBe(NOTES.replace("- Likes tea\r\n", ""));
  });

  it("checks the current notes before returning an older copy with a different stamp", async () => {
    await quiet();
    const changed = `${memoryFileRaw(bot)}\n- Likes tea (noted 2026-11-19)`;
    writeMemoryFile(bot, changed);
    expect(restingItems(TIMELINE, changed, parseResting(topic("resting.md")!)!).map(({ text }) => text)).not.toContain("- Likes tea");
    sleep.back(bot, [note("- Likes tea")]);
    expect(memoryFileRaw(bot)).toBe(changed);
  });

  it.each(["chat", "night"])("leaves returns pending when MEMORY.md is locked during a %s", async (when) => {
    await quiet();
    const raw = memoryFileRaw(bot);
    const list = topic("resting.md");
    const back = [note("- Likes tea"), choice("Sidebar width", "240 px")];
    lock.reads = 0;
    lock.writes = 0;
    const block = () => { lock.path = join(workspaceDir(bot), "MEMORY.md"); };
    if (when === "chat") {
      block();
      expect(sleep.back(bot, back)).toBe(false);
    } else {
      duringPlan = block;
      await nextNight({ rest: [], back });
    }
    lock.path = "";
    expect(lock.writes).toBe(0);
    expect(lock.reads).toBe(1);
    expect(memoryFileRaw(bot)).toBe(raw);
    expect(topic("resting.md")).toBe(list);
    duringPlan = () => {};
    if (when === "chat") expect(sleep.back(bot, back)).toBe(true);
    else await nextNight({ rest: [], back });
    expect(memoryFileRaw(bot)).toContain("- Likes tea");
    expect(memorySystemPrompt(bot)).toContain("240 px");
  });

  it.each(["- Cat is called Miso", "- Uses pnpm"])("keeps two notes that left side by side in their order when a chat brought %s back before the Undo", async (first) => {
    plan = { rest: [note("- Cat is called Miso"), note("- Uses pnpm")], back: [] };
    await quiet();
    expect(memoryFileRaw(bot)).not.toMatch(/Miso|pnpm/);
    expect(sleep.back(bot, [note(first)])).toBe(true);
    expect(sleep.undo(bot, sleep.latest(bot)!.runId)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot).trimEnd()).toBe(NOTES);
  });

  it("leaves the list alone for a bot that is not live", async () => {
    await quiet();
    const list = topic("resting.md");
    mode = "dry";
    expect(sleep.back(bot, [note("- Likes tea")])).toBe(false);
    expect(topic("resting.md")).toBe(list);
  });

  it("changes nothing for a null plan, and rests even when a judge is out", async () => {
    plan = null;
    await quiet();
    expect(topic("resting.md")).toBeNull();
    expect(memoryFileRaw(bot)).toBe(NOTES);
    judge = null;
    await nextNight(full());
    expect(memorySystemPrompt(bot)).not.toContain("240 px");
    expect(sleep.latest(bot)!.rest).toMatchObject({ notes: 2 });
  });

  it("looks again the same day when it could not look", async () => {
    plan = null;
    await quiet();
    plan = full();
    sleep.onSettled(bot);
    await quiet(SLEEP_GAP_MS);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(sleep.latest(bot)!.rest).toMatchObject({ notes: 2 });
  });

  it("rests at the next quiet spell what a running chat held up", async () => {
    sleep.dispose();
    sleep = start(false);
    duringPlan = () => void (busy = true);
    await quiet();
    expect(memoryFileRaw(bot)).toBe(NOTES);
    [busy, duringPlan] = [false, () => {}];
    await quiet();
    expect(sleep.latest(bot)!.rest).toMatchObject({ notes: 2 });
  });

  it("does nothing the second time a plan names what already rests", async () => {
    await quiet();
    const before = [memoryFileRaw(bot), topic("resting.md"), topic("dreamed.md"), sleep.latest(bot)];
    await nextNight(full());
    expect([memoryFileRaw(bot), topic("resting.md"), topic("dreamed.md"), sleep.latest(bot)]).toEqual(before);
  });

  it("keeps a returned choice loaded after a clock that ran ahead is set right", async () => {
    await quiet();
    vi.setSystemTime(NOW - 2 * DAY);
    await nextNight({ rest: [], back: [choice("Sidebar width", "240 px")] });
    expect(memorySystemPrompt(bot)).toContain("240 px");
    expect(parseResting(topic("resting.md")!)!.map(({ lines }) => lines[0]!.back)).toEqual([false, true]);
  });

  it("sets a torn list aside and loads again all it still named, notes too", async () => {
    await quiet();
    const path = join(workspaceDir(bot), "memory", "resting.md");
    // a line that loads the choice again may stand behind the cut
    writeFileSync(path, topic("resting.md")!.slice(0, -10));
    expect(memorySystemPrompt(bot)).toContain("240 px");
    await nextNight({ rest: [choice("Card corners", "Round")], back: [] });
    expect(memorySystemPrompt(bot)).toMatch(/240 px/);
    expect(memorySystemPrompt(bot)).toContain("[1 older choice rests");
    expect(memoryFileRaw(bot)).toBe(NOTES);
    expect(sleep.latest(bot)!.rest).toMatchObject({ choices: 1, notes: 0, back: 4 });
    expect(readdirSync(join(workspaceDir(bot), "memory")).filter((name) => /^resting\.conflict-[0-9a-f]{8}\.md$/.test(name))).toHaveLength(1);
  });

  it("only says what it would do in practice, and writes no note, list or archive", async () => {
    mode = "dry";
    for (const dir of [DATA_DIR, dataDir]) writeFileSync(join(dir, "dream-live.json"), JSON.stringify({ bots: { [bot]: "dry" } }));
    const before = memorySystemPrompt(bot);
    await quiet();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(memorySystemPrompt(bot)).toBe(before);
    expect(memoryFileRaw(bot)).toBe(NOTES);
    expect([topic("resting.md"), topic("dreamed.md")]).toEqual([null, null]);
    const run = dream().latest(bot)!;
    expect(run.dream.rest).toMatchObject({ goAheads: 1, choices: 1, notes: 2, back: 0 });
    expect(run.dream.rest!.items.map(({ text }) => text)).toContain("- Likes tea");
    expect(run.dream.rest!.beforeBytes).toBeGreaterThan(run.dream.rest!.afterBytes);
  });

  it("takes a plan put in by hand once, and the running app then shows and undoes it", async () => {
    asked.mockResolvedValue(null);
    await quiet();
    const other = start();
    try {
      expect(other.rest(bot, full(), Date.now())).toMatchObject({ rest: { goAheads: 1, choices: 1, notes: 2 } });
    } finally {
      other.dispose();
    }
    const run = sleep.latest(bot)!;
    expect(run.rest).toMatchObject({ notes: 2 });
    expect(sleep.undo(bot, run.runId)).toMatchObject({ ok: true });
    expect(memoryFileRaw(bot)).toBe(NOTES);
  });

  it("skips a choice changed after a plan put in by hand was made", async () => {
    asked.mockResolvedValue(null);
    writeFileSync(picksPath(), applyPicks(TIMELINE, [{ kind: "tweak", key: "Sidebar width", said: "wider", at: NOW }])!.text);
    sleep.rest(bot, full(), NOW - 2 * DAY);
    expect(memorySystemPrompt(bot)).toContain("240 px");
    expect(memorySystemPrompt(bot)).not.toContain("login fix");
  });

  it("finds a resting choice and a moved note in the search as before", async () => {
    vi.useRealTimers();
    const rows = async () => {
      const lookup = createMemoryLookup({ dataDir, notesPath: () => undefined });
      await lookup.refresh(bot);
      return ["how wide did we make the sidebar", "cat called miso and tea"].map((text) => lookup.take(bot, "t1", undefined, text).join("\n"));
    };
    writeFileSync(join(workspaceDir(bot), "memory", "garden.md"), ["tomatoes need shade", "roses want pruning in March", "compost bin is full", "ladder leans by the shed", "hose leaks at the tap", "seeds arrive on Monday", "paint the fence green", "gravel path needs edging"].map((line) => `- ${line}\n`).join(""));
    expect((await rows())[0]).toContain("240 px");
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    sleep.dispose();
    sleep = start();
    plan = { rest: [choice("Sidebar width", "240 px"), note("- Cat is called Miso")], back: [] };
    await quiet();
    vi.useRealTimers();
    expect(memorySystemPrompt(bot)).not.toMatch(/240 px|Miso/);
    const [width, cat] = await rows();
    expect(width).toContain("240 px");
    expect(cat).toContain("Cat is called Miso");
    expect(`${width}${cat}`).not.toContain("resting.md");
  });

  it("reads an older build's saved nights, and leaves that build a file it can still read", async () => {
    await quiet();
    const saved = JSON.parse(readFileSync(join(dataDir, "memory-sleep.json"), "utf8")) as { bots: Record<string, { run?: unknown; night?: unknown }> };
    expect(saved.bots[bot]!.run).toBeUndefined();
    expect(saved.bots[bot]!.night).toBeDefined();
    expect(SLEEP_GAP_MS).toBeGreaterThan(0);
  });
});
