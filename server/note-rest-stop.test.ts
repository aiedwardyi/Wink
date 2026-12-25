import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MemorySleep } from "./memory-sleep.ts";
import type { RestItem } from "./note-rest-plan.ts";
import { parseResting, retireCorrected, standing } from "./note-rest.ts";
import { createTempDirs } from "./testing/cleanup.ts";

const stop = vi.hoisted(() => ({ after: Infinity, writes: 0, locked: "" }));

// the write a stop lands on is done, none after it is
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const counted = Object.fromEntries((["writeFileSync", "appendFileSync", "renameSync", "linkSync", "rmSync", "unlinkSync", "truncateSync"] as const).map((name) => [name, (...args: unknown[]) => {
    if (stop.writes >= stop.after) throw new Error("the app has stopped");
    const done = (actual[name] as (...all: unknown[]) => unknown)(...args);
    stop.writes += 1;
    return done;
  }]));
  const readFileSync = (...args: Parameters<typeof actual.readFileSync>) => {
    if (args[0] === stop.locked) throw Object.assign(new Error("locked"), { code: "EBUSY" });
    return actual.readFileSync(...args);
  };
  return { ...actual, ...counted, readFileSync };
});
vi.resetModules();
const { createMemorySleep, SLEEP_IDLE_MS } = await import("./memory-sleep.ts");
const { sha8 } = await import("./memory-clean.ts");
const { applyPicks, currentPicks } = await import("./picks.ts");
const { memoryFileRaw, memorySystemPrompt, readMemoryTopic, workspaceDir, writeMemoryFile } = await import("./workspace.ts");

const temps = createTempDirs();
afterAll(() => temps.remove());
const NOW = new Date(2026, 10, 19, 12).getTime();
const DAY = 24 * 60 * 60_000;
const NOTES = "# Memory\r\n\r\n- Works in Lisbon\r\n- Likes tea\r\n- Cat is called Miso\r\n- Uses pnpm\r\n";
const TIMELINE = applyPicks("", [{ kind: "pick", key: "Sidebar width", picked: "240 px", said: "240 px", at: NOW - 60 * DAY }])!.text;
const note = (text: string): RestItem => ({ kind: "note", id: sha8(text), text, why: "small-unused" });
const width: RestItem = { kind: "pick", id: currentPicks(TIMELINE)[0]!.id, text: "Sidebar width: 240 px", why: "small-unused" };
const first = { rest: [note("- Likes tea"), note("- Uses pnpm")], back: [] };
const second = { rest: [width, note("- Cat is called Miso")], back: [note("- Likes tea")] };

describe("a stop in the middle of a night", () => {
  let seq = 0;
  let archived: ReturnType<typeof vi.fn<(botId: string, run: { runId: string; count: number }) => void>>;
  /** the lines the chats hold */
  let said: string[];
  const open: MemorySleep[] = [];
  const start = (dataDir: string, bots: string[] = [], tidied?: (botId: string, before: string, after: string) => void) => {
    const sleep = createMemorySleep({ dataDir, bots: () => bots, live: () => true, enabled: () => true, busy: () => false, changed: () => {}, tidied, archived, told: (_, runId) => said.includes(runId), restPlan: async () => ({ rest: [], back: [] }) });
    open.push(sleep);
    return sleep;
  };
  const made = (night: { rest: RestItem[]; back: RestItem[] } = first) => {
    const bot = `rest-stop-${++seq}`;
    const dataDir = temps.make(join(tmpdir(), "note-rest-stop-"));
    writeMemoryFile(bot, NOTES);
    mkdirSync(join(workspaceDir(bot), "memory"), { recursive: true });
    writeFileSync(join(workspaceDir(bot), "memory", "decisions.md"), TIMELINE);
    start(dataDir).rest(bot, night, NOW);
    vi.setSystemTime(NOW + DAY);
    return { bot, dataDir };
  };
  const loads = (bot: string) => ({ notes: memoryFileRaw(bot), prompt: memorySystemPrompt(bot).replaceAll(bot, "bot") });
  const files = (bot: string) => [memoryFileRaw(bot), readMemoryTopic(bot, "resting.md"), readMemoryTopic(bot, "dreamed.md")];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    said = [];
    archived = vi.fn<(botId: string, run: { runId: string; count: number }) => void>((_, { runId }) => { said.push(runId); });
    stop.after = Infinity;
  });
  afterEach(() => {
    stop.after = Infinity;
    stop.locked = "";
    for (const sleep of open.splice(0)) sleep.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is a whole night or none after the next start, with its Undo and its line in the chat", async () => {
    const whole = made();
    const before = loads(whole.bot);
    stop.writes = 0;
    start(whole.dataDir).rest(whole.bot, second, NOW + DAY);
    const writes = stop.writes;
    const after = loads(whole.bot);
    expect(after.notes).toBe("# Memory\r\n\r\n- Works in Lisbon\r\n- Likes tea\r\n");
    let ended = 0;
    for (let at = 1; at < writes; at++) {
      vi.setSystemTime(NOW);
      const { bot, dataDir } = made();
      const sleep = start(dataDir);
      said = [];
      stop.writes = 0;
      stop.after = at;
      try { sleep.rest(bot, second, NOW + DAY); } catch { /* the stop */ }
      stop.after = Infinity;
      const next = start(dataDir, [bot]);
      const now = loads(bot);
      const landed = now.prompt === after.prompt;
      expect(now, `stopped after write ${at} of ${writes}`).toEqual(landed ? after : before);
      const same = files(bot);
      const again = start(dataDir);
      expect(files(bot)).toEqual(same);
      if (!landed) continue;
      ended += 1;
      await vi.advanceTimersByTimeAsync(SLEEP_IDLE_MS);
      await next.idle();
      const { runId, undoable } = again.latest(bot)!;
      expect(said.filter((each) => each === runId), `the line after write ${at}`).toEqual([runId]);
      expect(undoable).toBe(true);
      expect(again.undo(bot, runId)).toMatchObject({ ok: true });
      expect(loads(bot)).toEqual(before);
    }
    expect(ended).toBeGreaterThan(3);
  });

  it("says a night in the chat once when the chat could not save its line", async () => {
    const { bot, dataDir } = made();
    said = [];
    archived.mockImplementationOnce(() => { throw new Error("the app has stopped"); });
    expect(() => start(dataDir).rest(bot, second, NOW + DAY)).toThrow();
    for (let day = 2; day < 4; day++) {
      vi.setSystemTime(NOW + day * DAY);
      const next = start(dataDir, [bot]);
      await vi.advanceTimersByTimeAsync(SLEEP_IDLE_MS);
      await next.idle();
      expect(said).toEqual([next.latest(bot)!.runId]);
    }
  });

  it.each(["the last", "an older"])("is a whole Undo of %s night or none after the next start", (which) => {
    const nights = () => {
      vi.setSystemTime(NOW);
      const { bot, dataDir } = made();
      const older = start(dataDir).latest(bot)!.runId;
      start(dataDir).rest(bot, second, NOW + DAY);
      return { bot, dataDir, runId: which === "the last" ? start(dataDir).latest(bot)!.runId : older };
    };
    const whole = nights();
    const before = loads(whole.bot);
    stop.writes = 0;
    expect(start(whole.dataDir).undo(whole.bot, whole.runId)).toMatchObject({ ok: true });
    const writes = stop.writes;
    const after = loads(whole.bot);
    let ended = 0;
    for (let at = 1; at < writes; at++) {
      const { bot, dataDir, runId } = nights();
      const sleep = start(dataDir);
      stop.writes = 0;
      stop.after = at;
      try { sleep.undo(bot, runId); } catch { /* the stop */ }
      stop.after = Infinity;
      const next = start(dataDir, [bot]);
      const now = loads(bot);
      const landed = now.prompt === after.prompt;
      expect(now, `stopped after write ${at} of ${writes}`).toEqual(landed ? after : before);
      const same = files(bot);
      start(dataDir, [bot]);
      expect(files(bot)).toEqual(same);
      expect(next.undo(bot, runId).ok).toBe(!landed);
      expect(loads(bot)).toEqual(after);
      if (landed) ended += 1;
    }
    expect(ended).toBeGreaterThan(3);
  }, 60_000);

  it("ends a stopped night before an Undo takes it back, so it cannot run again later", () => {
    const { bot, dataDir } = made();
    begun(bot, dataDir, "night");
    stop.locked = join(workspaceDir(bot), "MEMORY.md");
    const sleep = start(dataDir, [bot]);
    stop.locked = "";
    const { runId } = JSON.parse(readFileSync(join(dataDir, "memory-sleep.json"), "utf8")).bots[bot].night;
    const { notes } = loads(bot);
    expect(sleep.undo(bot, runId)).toMatchObject({ ok: true });
    start(dataDir, [bot]);
    expect(memoryFileRaw(bot)).toBe(notes);
  });

  it("is a whole return or none after the next start or the next try, and the note is never gone or there twice", () => {
    const night = { rest: [width, ...first.rest], back: [] };
    const items = [width, note("- Likes tea")];
    const rows = (bot: string) => memoryFileRaw(bot).split("\r\n").filter((row) => row === "- Likes tea").length;
    const rests = (bot: string) => !standing(parseResting(readMemoryTopic(bot, "resting.md")!)!).get(`note ${sha8("- Likes tea")}`)!.back;
    const whole = made(night);
    const before = loads(whole.bot);
    stop.writes = 0;
    expect(start(whole.dataDir).back(whole.bot, items)).toBe(true);
    const writes = stop.writes;
    const after = loads(whole.bot);
    expect(after.notes).toBe("# Memory\r\n\r\n- Works in Lisbon\r\n- Likes tea\r\n- Cat is called Miso\r\n");
    let ended = 0;
    for (const again of ["start", "try"]) for (let at = 1; at < writes; at++) {
      vi.setSystemTime(NOW);
      const { bot, dataDir } = made(night);
      let sleep = start(dataDir);
      stop.writes = 0;
      stop.after = at;
      try { sleep.back(bot, items); } catch { /* the stop */ }
      stop.after = Infinity;
      const where = `stopped after write ${at} of ${writes}, then the next ${again}`;
      expect(rows(bot) === 1 || (rows(bot) === 0 && rests(bot)), where).toBe(true);
      if (again === "start") sleep = start(dataDir, [bot]);
      else expect(sleep.back(bot, items), where).toBe(true);
      const now = loads(bot);
      const landed = again === "try" || now.prompt === after.prompt;
      expect(now, where).toEqual(landed ? after : before);
      expect([rows(bot), rests(bot)], where).toEqual(landed ? [1, false] : [0, true]);
      if (landed) ended += 1;
      const same = files(bot);
      start(dataDir);
      expect(files(bot)).toEqual(same);
      expect(sleep.undo(bot, sleep.latest(bot)!.runId), where).toMatchObject({ ok: true });
      expect(memoryFileRaw(bot), where).toBe(NOTES);
    }
    expect(ended).toBeGreaterThan(writes);
  }, 60_000);

  it.each(["night", "undo"] as const)("leaves no second name of MEMORY.md after the next start, wherever a stop met the %s", (how) => {
    const names = (bot: string) => readdirSync(workspaceDir(bot)).filter((name) => name.startsWith("MEMORY.md"));
    const act = (sleep: MemorySleep, bot: string) => (how === "night" ? sleep.rest(bot, second, NOW + DAY) : sleep.undo(bot, sleep.latest(bot)!.runId));
    const whole = made();
    stop.writes = 0;
    act(start(whole.dataDir), whole.bot);
    let met = 0;
    for (let at = 1, writes = stop.writes; at < writes; at++) {
      vi.setSystemTime(NOW);
      const { bot, dataDir } = made();
      const sleep = start(dataDir);
      stop.writes = 0;
      stop.after = at;
      try { act(sleep, bot); } catch { /* the stop */ }
      stop.after = Infinity;
      if (statSync(join(workspaceDir(bot), "MEMORY.md")).nlink > 1) met += 1;
      start(dataDir, [bot]);
      expect(statSync(join(workspaceDir(bot), "MEMORY.md")).nlink, `stopped after write ${at}`).toBe(1);
      expect(names(bot).filter((name) => name.endsWith(".held"))).toEqual([]);
      expect(readdirSync(join(workspaceDir(bot), "memory")).filter((name) => name.includes(".conflict-"))).toEqual([]);
    }
    expect(met).toBeGreaterThan(0);
  });

  // the record is saved, nothing else is
  const begun = (bot: string, dataDir: string, how: "night" | "return") => {
    const sleep = start(dataDir);
    stop.writes = 0;
    stop.after = 2;
    try { if (how === "night") sleep.rest(bot, second, NOW + DAY); else sleep.back(bot, [note("- Likes tea")]); } catch { /* the stop */ }
    stop.after = Infinity;
  };

  it.each(["night", "return"] as const)("leaves a stopped %s as it is while MEMORY.md cannot be read, then ends it", (how) => {
    const { bot, dataDir } = made();
    begun(bot, dataDir, how);
    const before = files(bot);
    stop.locked = join(workspaceDir(bot), "MEMORY.md");
    const sleep = start(dataDir, [bot]);
    expect(sleep.back(bot, [note("- Likes tea")])).toBe(false);
    expect(sleep.undo(bot, sleep.latest(bot)!.runId)).toEqual({ ok: false, error: "busy" });
    stop.locked = "";
    expect(files(bot)).toEqual(before);
    start(dataDir, [bot]);
    expect(memoryFileRaw(bot)).toBe(`# Memory\r\n\r\n- Works in Lisbon\r\n- Likes tea\r\n${how === "night" ? "" : "- Cat is called Miso\r\n"}`);
  });

  it.each(["night", "return"] as const)("does not bring an old wording back beside a note corrected after a stopped %s", (how) => {
    for (const now of ["- Likes coffee", "- Likes tea (noted 2026-11-20)"]) {
      const { bot, dataDir } = made();
      begun(bot, dataDir, how);
      const list = join(workspaceDir(bot), "memory", "resting.md");
      if (now === "- Likes coffee") writeFileSync(list, retireCorrected(readFileSync(list, "utf8"), new Set(["- Likes tea"]), Date.now() + 1000));
      writeMemoryFile(bot, `${memoryFileRaw(bot)}${now}\r\n`);
      start(dataDir, [bot]);
      expect(memoryFileRaw(bot).split("\r\n").filter((row) => row.startsWith("- Likes"))).toEqual([now]);
      expect(standing(parseResting(readMemoryTopic(bot, "resting.md")!)!).get(`note ${sha8("- Likes tea")}`)!.back).toBe(true);
    }
  });

  it("tells the sync at the next start of a returned note the stop kept from being told", () => {
    const { bot, dataDir } = made();
    const rested = memoryFileRaw(bot);
    expect(() => start(dataDir, [], () => { throw new Error("the app has stopped"); }).back(bot, [note("- Likes tea")])).toThrow("the app has stopped");
    const returned = memoryFileRaw(bot);
    expect(returned).toContain("- Likes tea");
    const tidied = vi.fn();
    start(dataDir, [bot], tidied);
    expect(tidied.mock.calls).toEqual([[bot, rested, returned]]);
    expect(memoryFileRaw(bot)).toBe(returned);
  });

  it("brings nothing back while the record of it cannot be saved", () => {
    const { bot } = made();
    const before = files(bot);
    const dataDir = temps.make(join(tmpdir(), "note-rest-stop-"));
    mkdirSync(join(dataDir, "memory-sleep.json"));
    expect(start(dataDir).back(bot, [note("- Likes tea")])).toBe(false);
    expect(files(bot)).toEqual(before);
  });

  it("rests nothing while the record Undo reads cannot be saved", () => {
    const { bot } = made();
    const before = files(bot);
    const dataDir = temps.make(join(tmpdir(), "note-rest-stop-"));
    mkdirSync(join(dataDir, "memory-sleep.json"));
    expect(() => start(dataDir).rest(bot, second, NOW + DAY)).toThrow();
    expect(files(bot)).toEqual(before);
    expect(readdirSync(workspaceDir(bot)).filter((name) => name.endsWith(".held"))).toEqual([]);
    expect(readFileSync(join(workspaceDir(bot), "memory", "decisions.md"), "utf8")).toBe(TIMELINE);
  });
});
