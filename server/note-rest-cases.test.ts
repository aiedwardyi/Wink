import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createMemorySleep, type MemorySleep, type MemorySleepDeps } from "./memory-sleep.ts";
import type { RestItem } from "./note-rest-plan.ts";
import { lineMark, pickMark, renderResting, RESTING_FILE, type RestLine } from "./note-rest.ts";
import { applyPicks, currentPicks, PICKS_FILE } from "./picks.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { removeTestData } from "./testing/test-home.ts";
import { loadedMemory, MEMORY_SEED, memoryFileRaw, memorySystemPrompt, ownerMemory, shownMemory, workspaceDir, writeMemoryFile } from "./workspace.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());
const NOW = new Date(2026, 11, 25, 12).getTime();
const DAY = 24 * 60 * 60_000;
const words = (n: number) => String.fromCharCode(97 + (n % 26), 97 + Math.floor(n / 26));
const row = (n: number, bytes: number) => `${`- sample ${n} `.padEnd(bytes - 1, "x")}\n`;
const rows = (count: number, bytes: number, from = 0) => Array.from({ length: count }, (_, n) => row(from + n, bytes)).join("");
const views = (raw: string) => [loadedMemory(raw), ownerMemory(raw, 24_000, NOW)].map(shownMemory);

describe("what a person wrote or chose, beside a night", () => {
  let bot: string;
  let seq = 0;
  let dataDir: string;
  let sleep: MemorySleep;
  let halfway: { state: string; list: string } | undefined;
  const open: MemorySleep[] = [];
  const statePath = () => join(dataDir, "memory-sleep.json");
  const memory = (name: string) => join(workspaceDir(bot), "memory", name);
  const text = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  const put = (raw: string) => writeMemoryFile(bot, raw);
  const raw = () => memoryFileRaw(bot);
  const note = (line: string): RestItem => ({ kind: "note", id: lineMark(line), text: line, why: "small-unused" });
  const start = (over: Partial<MemorySleepDeps> = {}) => {
    const made = createMemorySleep({
      dataDir, bots: () => [], live: () => true, enabled: () => true, busy: () => false, changed: () => {}, now: () => NOW,
      tidied: () => { halfway = { state: text(statePath()), list: text(memory(RESTING_FILE)) }; }, ...over,
    });
    open.push(made);
    return made;
  };
  const night = (...lines: string[]) => sleep.rest(bot, { rest: lines.map(note), back: [] }, NOW);
  const returns = (...lines: string[]) => sleep.rest(bot, { rest: [], back: lines.map(note) }, NOW);
  const undo = () => sleep.undo(bot, sleep.latest(bot)?.runId ?? "");
  /** The app stops while the files say what they said halfway through the last write, and starts again. */
  const stopHalfway = (edited?: string) => {
    sleep.dispose();
    if (halfway) {
      writeFileSync(statePath(), halfway.state);
      if (halfway.list) writeFileSync(memory(RESTING_FILE), halfway.list);
    }
    if (edited !== undefined) put(edited);
    sleep = start();
  };

  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    dataDir = temps.make(join(tmpdir(), "note-rest-"));
    bot = `rest-case-${++seq}`;
    halfway = undefined;
    mkdirSync(join(workspaceDir(bot), "memory"), { recursive: true });
    writeFileSync(join(DATA_DIR, "dream-live.json"), JSON.stringify({ bots: { [bot]: "live" } }));
    sleep = start();
  });
  afterEach(() => {
    for (const each of open.splice(0)) each.dispose();
    rmSync(join(DATA_DIR, "dream-live.json"), { force: true });
    vi.restoreAllMocks();
  });

  const BADGE = "- badge goes in the side pocket";
  const EAST = "## East\n- kit is packed\n";
  const WEST = "## West\n- kit is packed\n";

  it("keeps the same line written under another heading when a night is undone", () => {
    put(`${EAST}${BADGE}\n${WEST}`);
    night(BADGE);
    returns(BADGE);
    put(`${EAST.replace("is packed", "at reception")}${BADGE}\n${WEST}${BADGE}\n`);
    undo();
    expect(raw()).toContain(`${WEST}${BADGE}\n`);
  });

  it("keeps a line with the child written under it when a night is undone", () => {
    put(`${EAST}${BADGE}\n${WEST}`);
    night(BADGE);
    returns(BADGE);
    put(raw().replace(BADGE, `${BADGE}\n  - includes the loaner key`));
    undo();
    expect(raw()).toContain(`${BADGE}\n  - includes the loaner key\n`);
  });

  it("keeps a correction of the same length in the prompt when a night is undone", () => {
    const [moved, rule] = [BADGE.padEnd(149, "x"), "- Never send the draft to room 8".padEnd(149, ".")];
    put(`${rows(50, 150)}${moved}\n${rows(69, 150, 51)}${rule}\n${rows(40, 150, 121)}`);
    night(moved);
    put(raw().replace("room 8", "room 9"));
    const before = views(raw()).map((view) => view.includes("room 9"));
    undo();
    expect(views(raw()).map((view) => view.includes("room 9"))).toEqual(before);
  });

  it("leaves a line deleted that a person deleted before a start", () => {
    put("## Storage\n- red locker\n- oak desk\n");
    night("- red locker");
    sleep.back(bot, [note("- red locker")]);
    stopHalfway("## Storage\n- oak desk\n");
    expect(raw()).toBe("## Storage\n- oak desk\n");
  });

  it("takes no line for a correction of another that shares a word with it", () => {
    put("## Storage\n- red locker\n- oak desk\n");
    night("- red locker");
    const pending = { state: text(statePath()), list: text(memory(RESTING_FILE)) };
    const without = raw();
    sleep.back(bot, [note("- red locker")]);
    halfway = { state: halfway?.state ?? pending.state, list: pending.list };
    stopHalfway(without.replace("## Storage\n", "## Storage\n- blue locker\n"));
    sleep.back(bot, [note("- red locker")]);
    expect(raw()).toContain("- blue locker\n");
    expect(raw()).toContain("- red locker\n");
  });

  const RUN = "bb8d2cd735c81bf4";
  const SHELF = "- Cards are on shelf 4";
  const HEAD = "# Resting notes\n\nChoices and small notes.\n\n";
  const RESTS = `## 2026-12-25 03:00:00 UTC (run ${RUN})\n- rests: note 29768b37 #a71e63e0 | ${SHELF} | small-unused | last used never\n\n`;
  const AGAIN = `## 2026-12-25 03:00:01 UTC (run 380aeaf68d00d89f)\n- loads again: note 29768b37 #a71e63e0 | ${SHELF} | small-unused | last used never\n\n`;
  const MOVE = { at: 3, text: SHELF, by: "", why: "unused", after: "- Works in Lisbon", cr: false, left: 0 };
  // what 1.0.355 has on disk when it stops right after it put the line back
  const STOPPED = {
    "an Undo": {
      state: { at: NOW - DAY, older: [], undoing: RUN, night: { runId: RUN, at: NOW - DAY, beforeBytes: 63, afterBytes: 40, moves: [MOVE], returned: [], rest: { goAheads: 0, choices: 0, notes: 1, back: 0, beforeBytes: 63, afterBytes: 40, kept: 2, items: [{ text: SHELF, back: false, kind: "note" }] } } },
      list: `${HEAD}${RESTS}(end of list)\n`,
    },
    "a return": {
      state: { at: NOW - DAY, older: [{ runId: RUN, moves: [MOVE], returned: [] }], night: { runId: "380aeaf68d00d89f", at: NOW - DAY, beforeBytes: 40, afterBytes: 63, moves: [], returned: [{ at: 3, text: SHELF }], untold: true, open: `${HEAD}${AGAIN}(end of list)\n`, rest: { goAheads: 0, choices: 0, notes: 0, back: 1, beforeBytes: 40, afterBytes: 63, kept: 3, items: [{ text: SHELF, back: true, kind: "note" }] } } },
      list: `${HEAD}${RESTS}${AGAIN}(end of list)\n`,
    },
  };
  const updated = (how: keyof typeof STOPPED) => {
    sleep.dispose();
    writeFileSync(statePath(), JSON.stringify({ bots: { [bot]: STOPPED[how].state } }));
    writeFileSync(memory(RESTING_FILE), STOPPED[how].list);
    writeFileSync(memory("dreamed.md"), `# Dreamed notes\n\n## 2026-12-25 (run ${RUN})\n${SHELF}\n  - from MEMORY.md:4 on 2026-12-25: small and unused, so it no longer loads\n`);
  };

  it.each(["an Undo", "a return"] as const)("loads only the corrected line after an update in the middle of %s", (how) => {
    updated(how);
    const corrected = "# Memory\n\n- Works in Lisbon\n- Cards are on shelf 8\n- Uses pnpm\n";
    put(corrected);
    sleep = start({ bots: () => [bot] });
    expect(raw()).toBe(corrected);
    sleep.back(bot, [note(SHELF)]);
    expect(raw()).toBe(corrected);
  });

  it.each(["an Undo", "a return"] as const)("writes nothing for a deleted bot whose record stopped in %s", (how) => {
    updated(how);
    removeTestData(workspaceDir(bot));
    start();
    expect(existsSync(workspaceDir(bot))).toBe(false);
  });

  it("loads every note of a full file with Auto Notes off, also what a night would have moved", () => {
    const line = "- carry the amber folder for reception".padEnd(149, "x");
    put(`${row(0, 150)}${line}\n${rows(158, 150, 2)}`);
    night(line);
    put(raw() + rows(Math.floor((24_000 - Buffer.byteLength(raw())) / 150), 150, 201));
    expect(memorySystemPrompt(bot, false, false)).toContain(line);
  });

  it("keeps no copy of the notes in the record of a night", () => {
    const seen: string[] = [];
    const look = () => { seen.push(text(statePath())); };
    sleep.dispose();
    sleep = start({ tidied: look, changed: look });
    put(`${EAST}${BADGE}\n${WEST}- the vault is behind the oak door\n`);
    night(BADGE);
    returns(BADGE);
    undo();
    sleep.back(bot, [note(BADGE)]);
    look();
    expect(seen.filter((state) => state.includes("oak door"))).toEqual([]);
  });

  it("returns forty items to a full file in under 50 ms", () => {
    const lines = Array.from({ length: 40 }, (_, n) => `- carry folder ${n} for reception`.padEnd(149, "x"));
    put(`${lines.join("\n")}\n${rows(120, 150)}`);
    night(...lines);
    put(raw() + rows(Math.floor((24_000 - Buffer.byteLength(raw())) / 150), 150, 201));
    const took = Array.from({ length: 9 }, () => {
      const from = performance.now();
      sleep.back(bot, lines.map(note));
      return performance.now() - from;
    }).sort((a, b) => a - b);
    expect(took[4]).toBeLessThan(50);
  });

  it("opens the memory page in under 50 ms when 20 of 50 nights still hold moved notes", () => {
    const at = (n: number) => `2026-10-${String(1 + Math.floor(n / 60)).padStart(2, "0")} 09:${String(n % 60).padStart(2, "0")}`;
    const timeline = `# Decision timeline\n\n${Array.from({ length: 620 }, (_, n) => `## ${at(n)} | order file ${words(n)} | current\n- Picked: use the trim on the display case in the ${words(n)} room with linen over the table by the doorway\n`).join("\n")}`;
    const picks = currentPicks(timeline);
    const pick = (n: number, back: boolean): RestLine => ({ kind: "pick", id: picks[n]!.id, text: `${picks[n]!.key}: ${picks[n]!.picked}`, why: "small-unused", mark: pickMark(picks[n]!), back });
    writeFileSync(memory(PICKS_FILE), timeline);
    writeFileSync(memory(RESTING_FILE), renderResting(Array.from({ length: 50 }, (_, n) => ({
      runId: (n + 1).toString(16).padStart(16, "0"), at: NOW - (50 - n) * DAY,
      lines: [...(n < 20 ? [{ ...note(`- story ${n} was told`), mark: lineMark("## Inventory"), back: false }] : []), ...Array.from({ length: 19 }, (_, k) => pick((n % 5) * 20 + k, n % 10 >= 5 && n < 45))],
    }))));
    put("# Memory\n- Uses pnpm\n");
    const took = Array.from({ length: 9 }, () => {
      const from = performance.now();
      expect(sleep.latest(bot)).toMatchObject({ movedOut: { length: 20 }, resting: { length: 95 } });
      return performance.now() - from;
    }).sort((a, b) => a - b);
    expect(took[4]).toBeLessThan(50);
  });

  it("puts an old night's line back however much the notes grew since", () => {
    const line = row(50, 131).trimEnd();
    const file = rows(170, 131) + row(170, 230);
    put(file.replace(`${line}\n`, ""));
    writeFileSync(memory(RESTING_FILE), renderResting([{ runId: RUN, at: NOW - DAY, lines: [{ ...note(line), back: false, mark: lineMark(row(49, 131).trimEnd()) }] }]));
    writeFileSync(memory("dreamed.md"), `# Dreamed notes\n\n## 2026-12-24 (run ${RUN})\n${line}\n`);
    put(`${raw()}${"- Tram 4 ".padEnd(1_700, "x")}\n`);
    expect(sleep.undo(bot, RUN)).toMatchObject({ ok: true, restored: 1 });
    expect(raw().split("\n").filter((each) => each === line)).toHaveLength(1);
  });

  it("puts an old night's line back into untouched notes without the seed's instructions", () => {
    put(MEMORY_SEED);
    const seedOnly = memorySystemPrompt(bot);
    writeFileSync(memory(RESTING_FILE), renderResting([{ runId: RUN, at: NOW - DAY, lines: [{ ...note(BADGE), back: false, mark: lineMark(undefined) }] }]));
    expect(sleep.undo(bot, RUN)).toMatchObject({ ok: true, restored: 1 });
    expect(memorySystemPrompt(bot)).toContain(BADGE);
    expect(seedOnly).not.toContain("Durable notes this bot keeps");
    expect(memorySystemPrompt(bot)).not.toContain("Durable notes this bot keeps");
  });

  const choose = (...choices: Array<[key: string, picked: string]>) => {
    const before = text(memory(PICKS_FILE));
    writeFileSync(memory(PICKS_FILE), applyPicks(before, choices.map(([key, picked], n) => ({ kind: "pick" as const, key, picked, said: picked, at: NOW - (before ? 1 : 60 - n) * DAY })))!.text);
  };
  const rests = (...keys: string[]) => sleep.rest(bot, { rest: currentPicks(text(memory(PICKS_FILE))).filter(({ key }) => keys.includes(key)).map(({ id, key, picked }) => ({ kind: "pick", id, text: `${key}: ${picked}`, why: "small-unused" })), back: [] }, NOW);
  const PLAIN = `Always plain. ${"plain words ".repeat(28)}`;
  const away = (...keys: string[]) => keys.filter((key) => !memorySystemPrompt(bot).includes(`- ${key} (`));

  it.each([
    ["alone says its number", "Locker", "837", "a locker"],
    ["alone says its number with that sign", "Shed", "-8", "a shed, 8"],
    ["is a habit", "Digest", "every morning", "a digest"],
    ["is about how to talk", "Answers", "friendly tone", "short answers"],
    ["sets a condition", "Porch lamp", "on if it rains", "a porch lamp"],
  ])("keeps a choice loaded that %s", (_, key, picked, house) => {
    choose(["House style", `${PLAIN}${house}`], [key, picked]);
    rests(key);
    expect(away(key)).toEqual([]);
  });

  it("loads a choice again when the last other one with its number changes", () => {
    choose(["House style", `${PLAIN}shed and attic boxes`], ["Shed boxes", "8 days"], ["Attic boxes", "8 days"]);
    rests("Shed boxes");
    expect(away("Shed boxes")).toEqual(["Shed boxes"]);
    choose(["Attic boxes", "9 days"]);
    expect(away("Shed boxes", "Attic boxes")).toEqual([]);
  });

  it.each(["the list lost its end", "Auto Notes went off and the list could not be saved"])("counts no choice as resting while all load: %s", (how) => {
    choose(["House style", `${PLAIN}a lamp`], ["Lamp one", "blue"]);
    rests("Lamp one");
    expect(sleep.latest(bot)).toMatchObject({ resting: [{ text: "Lamp one: blue" }], rest: { kept: 1 } });
    if (how.startsWith("Auto")) {
      sleep.dispose();
      sleep = start({ enabled: () => false });
    } else writeFileSync(memory(RESTING_FILE), text(memory(RESTING_FILE)).replace("\n(end of list)\n", ""));
    expect(sleep.latest(bot)).toMatchObject({ resting: [], rest: { kept: 2 } });
  });

  it("counts what the prompt leaves out on a PC that runs no nights", () => {
    choose(["House style", `${PLAIN}a lamp`], ["Lamp one", "blue"]);
    rests("Lamp one");
    sleep.dispose();
    sleep = start({ enabled: () => false, notesOn: () => true });
    expect(away("Lamp one")).toEqual(["Lamp one"]);
    expect(sleep.latest(bot)).toMatchObject({ resting: [{ text: "Lamp one: blue" }], rest: { kept: 1 } });
  });

  it("keeps out no more than a fifth of the choices after they got shorter", () => {
    const lamps = ["Lamp one", "Lamp two", "Lamp three", "Lamp four", "Lamp five"];
    choose(["House style", `${PLAIN}a lamp`], ...lamps.map((key): [string, string] => [key, "blue"]));
    rests(...lamps);
    expect(away(...lamps)).toEqual(lamps);
    choose(["House style", "Always a plain lamp"]);
    expect(away(...lamps).length).toBeLessThanOrEqual(1);
  });

  const LONG = "- Nell sorts blue cards in tray 7 (like yesterday).";
  const TRAY = "- Nell sorts blue cards in tray 7.";
  const RULE = "- Never share a draft before Nia signs it and the editor confirms.";

  it("keeps a rule at the edge of what loads where it was", () => {
    const full = `${rows(90, 200)}${RULE}\n${rows(2, 200, 95)}${row(99, 101)}${rows(28, 200, 101)}${row(152, 301 - Buffer.byteLength(`${LONG}\n`))}${LONG}\n`;
    put(full);
    night(LONG);
    expect(views(raw()).map((view) => view.includes(RULE))).toEqual([true, true]);
    expect(raw()).toContain(LONG);
  });

  it("keeps the line a person wrote again under a new heading when a night is undone", () => {
    put(`# Notes\n${TRAY}\n${rows(97, 200)}`);
    night(TRAY);
    returns(TRAY);
    put(`${raw().replace("tray 7", "tray 9")}## Weekend\n${TRAY}\n`);
    undo();
    expect(raw()).toContain(`## Weekend\n${TRAY}\n`);
    expect(raw()).toContain("tray 9");
  });

  it("does not bring an old value back at a start after it was corrected", () => {
    put(`# Notes\n${TRAY}\n${rows(97, 200)}`);
    night(TRAY);
    returns(TRAY);
    stopHalfway(raw().replace("tray 7", "tray 9"));
    expect(raw()).toContain("tray 9");
    expect(raw()).not.toContain("tray 7");
  });
});
