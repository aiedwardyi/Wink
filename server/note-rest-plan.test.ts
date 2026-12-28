import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { nightTokens, recordLabel, restPlan, restWhy, waitStarts, type RestDeps, type RestItem, type UseMemory } from "./note-rest-plan.ts";
import { backNow, mergeResting, pickMark, renderResting, restingItems, type RestNight } from "./note-rest.ts";
import { chatRows, dayOf, type ChatRow } from "./note-use.ts";
import { applyPicks, currentPicks } from "./picks.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const DAY = 86_400_000;
const at = (date: string, hour = 4) => new Date(`${date}T${String(hour).padStart(2, "0")}:00`).getTime();
// as many lines as a day needs to count as a full one
const fullDay = (from: number): ChatRow[] => Array.from({ length: 20 }, (_, i) => ({ at: from + 9 * 3_600_000 + i, who: "user", text: "hello" }));
const PICKS = [
  ["2026-10-20 09:00", "Reports", "Send as PDF"], ["2026-10-20 09:01", "Sister", "Mina"], ["2026-10-20 09:02", "Posts", "Never on a Sunday"], ["2026-10-20 09:03", "Garden", "Read memory/garden.md"], ["2026-10-20 09:04", "Archive drive", "Keep it as it is"],
  ["2026-10-21 09:00", "Page colour", "Green"], ["2026-10-21 10:00", "Badge", "Leave it out"], ["2026-11-18 09:00", "Print it tonight?", "Yes, print it"],
] as const;
const REPORTS = "Reports: Send as PDF";
const REPORTS_ID = "2026-10-20 09:00";
// says what the small choices name and is long enough for them to be a fifth
const HOUSE = ["2026-10-01 09:00", "House", `Never a page of PDF, 8 or Harbor to print or send, to go or ring, yes, green stickers and reports. ${"plain words ".repeat(60)}`] as const;
// how the stand-in labels a line: harm, then o for a one-off and k for keep
const LABELS: Record<string, string> = { "Never a page": "3", PDF: "1", Mina: "3k", Sunday: "1", "garden.md": "1", Archive: "3", Green: "0", "print it": "1o", "Leave it out": "0" };

describe("the plan", () => {
  let home: string;
  let folder: string;
  let resting: RestItem[];
  /** the words of the lines each day used */
  let uses: Record<string, string[]>;
  let asked: string[];
  let deps: RestDeps;

  const answer = (prompt: string) => {
    const date = /The chat of (\S+)\./.exec(prompt)![1]!;
    asked.push(date);
    const lines = [...prompt.matchAll(/^(\d+)(\*?) C (.*)$/gm)].map(([, n, star, text]) => ({ n: Number(n), star, text: text! }));
    const label = (text: string) => Object.entries(LABELS).find(([word]) => text.includes(word))?.[1] ?? "3";
    const fresh = lines.filter(({ star }) => star);
    return JSON.stringify({
      used: lines.filter(({ text }) => uses[date]?.some((word) => text.includes(word))).map(({ n }) => n), broken: [], replaced: [],
      harm: Object.fromEntries(fresh.map(({ n, text }) => [n, Number(label(text)[0])])),
      once: fresh.filter(({ text }) => label(text).includes("o")).map(({ n }) => n),
      keep: fresh.filter(({ text }) => label(text).includes("k")).map(({ n }) => n),
    });
  };
  // every line is a small one no day used
  const small = async (prompt: string) => JSON.stringify({ used: [], broken: [], replaced: [], once: [], keep: [], harm: Object.fromEntries([...prompt.matchAll(/^(\d+)\* C /gm)].map(([, n]) => [n, 1])) });
  // A picture makes even a single choice longer than the rest notice in the day-count tests.
  const picture = "- Picture: mockups/studio/print/production/samples/letterpress/colour-swatches/approved/green.png\n";
  const write = (picks: readonly (readonly [string, string, string])[], extra = picture) =>
    writeFileSync(join(folder, "memory", "decisions.md"), [HOUSE, ...picks].map(([id, key, picked]) => `## ${id} | ${key} | current\n- Picked: ${picked}\n${extra}`).join("\n"));
  const night = (date: string, more: Partial<RestDeps> = {}) => restPlan("bot-a", { ...deps, now: () => at(date), ...more });
  const texts = (items: readonly RestItem[] | undefined) => items?.map(({ text }) => text).sort();
  const file = () => join(home, "note-use", "bot-a.json");
  const learned = (): UseMemory => JSON.parse(readFileSync(file(), "utf8"));

  beforeEach(() => {
    home = createFixtureHome("note-rest-plan-");
    folder = join(home, "folder");
    mkdirSync(join(folder, "memory"), { recursive: true });
    resting = [];
    uses = {};
    asked = [];
    deps = {
      folder: () => folder, dataDir: home, resting: () => resting, since: () => at("2026-10-01"), routines: () => [],
      rows: (_bot, from) => fullDay(from),
      generate: async (prompt) => answer(prompt),
    };
    write(PICKS);
  });
  afterEach(() => removeTestData(home));

  it("asks about a Forum use only inside an existing look and leaves the note answer alone", async () => {
    const replies: string[] = [];
    const prompts: string[] = [];
    const date = "2026-11-25";
    const plan = await night("2026-11-26", {
      since: () => at(date),
      forum: (day) => day === date ? { prompt: "Check the Forum use.", read: (output) => { replies.push(output); } } : undefined,
      generate: async (prompt) => {
        prompts.push(prompt);
        return JSON.stringify({ ...JSON.parse(answer(prompt)), votes: [[1, 1, 1, 2]] });
      },
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Check the Forum use.");
    expect(replies).toHaveLength(1);
    expect(plan).toEqual({ rest: [], back: [] });
    expect(readFileSync(file(), "utf8")).not.toContain("votes");
  });

  it("retires yesterday's unused Forum cases when only the note prompt fits", async () => {
    const reviewed: string[] = [];
    const prompts: string[] = [];
    await night("2026-11-26", {
      since: () => at("2026-11-25"),
      fits: (n) => n < 100_000,
      forum: () => ({ prompt: "extra".repeat(100_000), read: () => { throw new Error("no room"); } }),
      forumReviewed: (date) => { reviewed.push(date); },
      generate: async (prompt) => {
        prompts.push(prompt);
        return answer(prompt);
      },
    });
    expect(prompts).toHaveLength(1);
    expect(reviewed).toEqual(["2026-11-25"]);
  });

  it("rests only small things no day used, and never a personal, heavy, never or read-this line", async () => {
    uses = { "2026-11-17": ["PDF"] };
    const plan = await night("2026-11-26");
    expect(plan).toEqual({
      rest: [
        { kind: "pick", id: "2026-11-18 09:00", text: "Print it tonight?: Yes, print it", why: "go-ahead" },
        { kind: "pick", id: "2026-10-21 09:00", text: "Page colour: Green", why: "small-unused" },
      ],
      back: [],
      stands: expect.any(Function),
    });
    expect(texts((await night("2026-11-27"))!.rest)).not.toContain(REPORTS);
    expect(texts((await night("2026-11-28"))!.rest)).toContain(REPORTS);
  });

  it("keeps a choice whose name or number no other awake choice says", async () => {
    const boxes = ["2026-10-20 10:00", "Page boxes", "Go to Pinehill"] as const;
    write([boxes]);
    expect((await night("2026-11-26", { generate: small }))!.rest).toEqual([]);
    write([["2026-10-20 10:01", "Page lamps", "Never outside Pinehill"], boxes]);
    expect(texts((await night("2026-11-27", { generate: small }))!.rest)).toEqual(["Page boxes: Go to Pinehill"]);
  });

  it("keeps a choice whose title names what a routine does", async () => {
    expect(texts((await night("2026-11-26", { routines: () => ["Check the page colours at 8"] }))!.rest)).toEqual(["Print it tonight?: Yes, print it", REPORTS]);
  });

  it("counts the first notice against the group left after today's uses", async () => {
    const picks = ["pear", "apple", "peach", "plum", "berry"].map((key, n) => [`2026-10-10 09:0${n}`, key, "Green"] as const);
    write(picks, "");
    uses = { "2026-11-26": ["apple", "peach", "plum", "berry"] };
    expect((await night("2026-11-26"))!.rest).toEqual([]);
    uses = {};
    const all = (await night("2026-11-26", { generate: small }))!.rest;
    expect(all).toHaveLength(5);
    resting = all.slice(1);
    expect((await night("2026-11-26", { generate: small }))!.rest).toEqual(all.slice(0, 1));
  });

  it("rests no more than a fifth of the choices at once, the longest unused first", async () => {
    const picks = Array.from({ length: 40 }, (_, i) => [`2026-10-${10 + (i % 20)} 09:${10 + i}`, `choice ${"abcdefghij"[i % 10]}${"abcd"[Math.floor(i / 10)]}`, "green"] as const);
    writeFileSync(join(folder, "memory", "decisions.md"), picks.map(([id, key, picked]) => `## ${id} | ${key} | current\n- Picked: ${picked}\n`).join("\n"));
    const { rest } = (await night("2026-11-26", { generate: small }))!;
    expect(rest).toHaveLength(8);
    expect(rest.map(({ id }) => id.slice(0, 10)).sort().at(-1)).toBe("2026-10-13");
    resting = rest;
    expect((await night("2026-11-27", { generate: small }))!.rest).toEqual([]);
  });

  it("leaves protected choices off a repeat night only while all labels are current", async () => {
    const prompts: string[] = [];
    const generate = async (prompt: string) => {
      prompts.push(prompt);
      return answer(prompt);
    };
    await night("2026-11-19", { generate });
    expect(prompts[0]).toContain("Never on a Sunday");
    prompts.length = 0;
    uses = { "2026-11-19": ["PDF"] };
    await night("2026-11-20", { generate });
    expect(prompts[0]).toContain(REPORTS);
    expect(prompts[0]).not.toContain("Never on a Sunday");
    expect(learned().items[`pick:${REPORTS_ID}`]!.used).toBe("2026-11-19");
    prompts.length = 0;
    write([...PICKS, ["2026-11-20 11:00", "Trim", "Always gold"]]);
    await night("2026-11-21", { generate });
    expect(prompts[0]).toContain("Never on a Sunday");
    expect(prompts[0]).toContain("Always gold");
  });

  it("reads each finished day once and checks only tonight's candidates against today without saving it", async () => {
    await night("2026-11-19");
    asked = [];
    uses = { "2026-11-26": ["PDF", "Green"] };
    let today = "";
    const plan = await night("2026-11-26", { generate: async (prompt) => {
      today = prompt;
      return answer(prompt);
    } });
    expect(texts(plan!.rest)).toEqual(["Print it tonight?: Yes, print it"]);
    expect(today).not.toContain("Mina");
    expect(learned().days["2026-11-26"]).toBeUndefined();
    expect(learned().items["pick:2026-10-21 09:00"]!.used).toBeUndefined();
    expect(asked).toHaveLength(8);
    expect([asked[0], asked.at(-1)]).toEqual(["2026-11-25", "2026-11-26"]);
    asked = [];
    uses = {};
    expect((await night("2026-11-26"))!.rest).toHaveLength(3);
    expect(asked).toEqual(["2026-11-26"]);
    asked = [];
    await night("2026-11-27");
    expect(asked).toEqual(["2026-11-26", "2026-11-27"]);
  });

  it("rests nothing when today's check cannot finish", async () => {
    await night("2026-11-26");
    for (const more of [{ generate: null }, { fits: () => false }, { generate: async () => '{"used": [' }]) {
      expect((await night("2026-11-26", more))!.rest).toEqual([]);
    }
  });

  it.each([["a finished day", "2026-11-25"], ["today", "2026-11-26"]])("reads %s in parts when it is too long for one look, each line whole in one of them", async (_name, date) => {
    const said = Array.from({ length: 330 }, (_, i) => `${i ? "sample" : "send the PDF"} ${i} ${"word ".repeat(290)}end ${i}.`);
    const seen: string[] = [];
    await night("2026-11-19");
    const plan = await night("2026-11-26", {
      rows: (_bot, from) => dayOf(from) === date ? said.map((text, i) => ({ at: from + i, who: "user", text })) : fullDay(from),
      generate: async (prompt) => {
        const text = prompt.split("<day>")[1]!;
        if (prompt.includes(`The chat of ${date}.`)) seen.push(text);
        uses = { [date]: text.includes("send the PDF") ? ["PDF"] : [] };
        return answer(prompt);
      },
    });
    expect(said.filter((line) => !seen.some((text) => text.includes(line)))).toEqual([]);
    expect(texts(plan!.rest)).not.toContain(REPORTS);
  });

  it("keeps the last use, and the days before a quiet time until 10 full ones came after them", async () => {
    uses = { "2026-11-25": ["PDF"] };
    await night("2026-11-26");
    const start = at("2026-11-26");
    const rows: RestDeps["rows"] = (bot, from, to) => from < at("2026-11-26", 0) || from >= at("2027-01-25", 0) ? deps.rows(bot, from, to) : [];
    for (let i = 1; i <= 60; i++) {
      await night("2026-11-26", { now: () => start + i * DAY, rows });
    }
    const { days, items } = learned();
    expect(items[`pick:${REPORTS_ID}`]?.used).toBe("2026-11-25");
    expect(Object.keys(days)).toHaveLength(74);
    for (let i = 61; i <= 81; i++) await night("2026-11-26", { now: () => start + i * DAY, rows });
    const kept = Object.keys(learned().days).sort();
    expect([kept.length, kept[0], kept.at(-1)]).toEqual([21, "2027-01-25", "2027-02-14"]);
  });

  it("checks only days that gained a row or changed words, including the third week", async () => {
    const today = at("2026-12-03", 0);
    const chats = new Map<number, string[]>();
    const rows: RestDeps["rows"] = (_bot, from) => (from >= today ? [] : [...fullDay(from), ...(chats.get(from) ?? []).map((text): ChatRow => ({ at: from, who: "user", text }))]);
    await night("2026-11-26", { rows });
    await night("2026-12-03", { rows });
    asked = [];
    chats.set(at("2026-12-01", 0), ["Green"]);
    chats.set(at("2026-11-18", 0), ["PDF"]);
    uses = { "2026-12-01": ["Green"], "2026-11-18": ["PDF"] };
    expect(texts((await night("2026-12-03", { rows }))!.rest)).toEqual(["Print it tonight?: Yes, print it", REPORTS]);
    expect(asked).toEqual(["2026-12-01", "2026-11-18"]);
    asked = [];
    await night("2026-12-03", { rows });
    expect(asked).toEqual([]);
  });

  it("keeps legacy days and never rests on a stale answer when an empty day fills in", async () => {
    const rows: RestDeps["rows"] = (_bot, from) => from >= at("2026-11-26", 0) ? [] : fullDay(from);
    await night("2026-11-26", { rows: (id, from, to) => from === at("2026-11-22", 0) ? [] : rows(id, from, to) });
    const state = learned();
    state.days["2026-11-23"] = {};
    writeFileSync(file(), JSON.stringify(state));
    asked = [];
    expect((await night("2026-11-26", { rows, generate: null }))?.rest ?? []).toEqual([]);
    await night("2026-11-26", { rows });
    expect(asked).toEqual(["2026-11-22"]);
    expect(learned().days["2026-11-23"]).toEqual({ stamp: expect.any(String), wrote: 20 });
  });

  it("asks again under new label wording even when every chat stamp matches", async () => {
    uses = { "2026-11-24": ["PDF"] };
    await night("2026-11-26");
    const state = learned();
    const key = "pick:2026-10-21 09:00";
    expect(state.items[key]!.keep).toBe(false);
    const legacy = { days: state.days, items: state.items };
    for (const item of Object.values(legacy.items)) delete item.label;
    writeFileSync(file(), JSON.stringify(legacy));
    expect(await night("2026-11-26", { generate: null })).toBeNull();
    expect(learned()).toEqual(legacy);
    const labels: string[] = [];
    const generate = async (prompt: string) => {
      const reply = JSON.parse(answer(prompt));
      const match = /^(\d+)\* C Page colour:/m.exec(prompt);
      if (match) {
        labels.push(prompt);
        reply.keep.push(Number(match[1]));
      }
      return JSON.stringify(reply);
    };
    expect(texts((await night("2026-11-26", { generate }))!.rest)).not.toContain("Page colour: Green");
    expect(learned().items[key]!.keep).toBe(true);
    expect(learned().items[`pick:${REPORTS_ID}`]!.used).toBe("2026-11-24");
    await night("2026-11-26", { generate });
    expect(labels).toHaveLength(1);
  });

  it("keeps an outdated choice loaded until a day can give it a new label", async () => {
    await night("2026-11-26");
    const state = learned();
    const key = "pick:2026-10-21 09:00";
    state.items[key]!.label = "older";
    for (const date in state.days) delete state.days[date]!.stamp;
    writeFileSync(file(), JSON.stringify(state));
    expect(texts((await night("2026-11-26"))!.rest)).not.toContain("Page colour: Green");
    expect(texts((await night("2026-11-27"))!.rest)).toContain("Page colour: Green");
    expect(learned().items[key]!.label).not.toBe("older");
  });

  it("does not reread chats from before the only outdated label was born", async () => {
    await night("2026-11-26");
    const state = learned();
    const choice = state.items["pick:2026-10-21 09:00"]!;
    choice.label = "older";
    choice.born = "2026-11-26";
    writeFileSync(file(), JSON.stringify(state));
    asked = [];
    await night("2026-11-26");
    expect(asked).toEqual(["2026-11-26"]);
  });

  it("asks nothing on a day without chat", async () => {
    await night("2026-11-26", { rows: () => [] });
    expect(asked).toEqual([]);
  });

  it("rests nothing older than the days it has seen: a new bot, or a look cut short", async () => {
    expect((await night("2026-11-26", { since: () => at("2026-11-20") }))!.rest).toEqual([]);
    expect(await night("2026-11-26", { dataDir: join(home, "never-chatted"), since: () => undefined })).toBeNull();
    let calls = 0;
    const short = { dataDir: join(home, "short"), fits: () => (calls += 1) <= 8 };
    expect((await night("2026-11-26", short))!.rest).toEqual([]);
    // the next night goes on with the days that are left
    calls = -100;
    expect((await night("2026-11-27", short))!.rest).toHaveLength(3);
  });

  it.each([
    ["a torn answer", async () => '{"used": [1'],
    ["a number no line has", async () => '{"used": [99], "broken": [], "replaced": [], "harm": {"1": 0}}'],
    ["a failed call", async () => Promise.reject(new Error("out of usage"))],
  ])("changes nothing on %s", async (_, generate) => {
    await night("2026-11-26");
    const before = readFileSync(file(), "utf8");
    expect(await night("2026-11-27", { generate })).toBeNull();
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(await night("2026-11-27", { generate: null })).toBeNull();
  });

  it("brings a needed line back the next morning", async () => {
    await night("2026-11-19");
    resting = (await night("2026-11-26"))!.rest;
    expect(texts(resting)).toContain(REPORTS);
    uses = { "2026-11-26": ["PDF", "Green"] };
    const plan = await night("2026-11-27");
    expect(texts(plan!.back)).toEqual(["Page colour: Green", REPORTS]);
    expect(plan!.back[0]!.lastUsed).toBe("2026-11-26");
    expect(plan!.rest).toEqual([]);
  });

  it("waits as long as before when lines had to come back", async () => {
    resting = (await night("2026-11-26"))!.rest;
    uses = Object.fromEntries(["2026-11-26", "2026-11-28", "2026-12-01"].map((date) => [date, ["Green"]]));
    write([...PICKS, ["2026-11-27 09:00", "Ring the shop?", "Yes, print it"]]);
    for (const date of ["2026-11-27", "2026-11-29", "2026-12-02"]) expect(texts((await night(date))!.back)).toEqual(["Page colour: Green"]);
    expect((await night("2026-12-04"))!.rest.map(({ id }) => id)).not.toContain("2026-11-27 09:00");
    expect((await night("2026-12-05"))!.rest.map(({ id }) => id)).toContain("2026-11-27 09:00");
  });

  it("does not count a choice's own day as a use", async () => {
    uses = { "2026-11-18": ["print it"] };
    expect(texts((await night("2026-11-26"))!.rest)).toContain("Print it tonight?: Yes, print it");
    uses = { "2026-11-26": ["print it"] };
    expect(texts((await night("2026-11-27"))!.rest)).not.toContain("Print it tonight?: Yes, print it");
  });

  it("labels a choice by its words, not by an id another choice had before two PCs' lists were joined", async () => {
    const [print, wipe] = [["Print it tonight?", "Yes, print it"], ["Wipe the Archive?", "Yes, after the backup"]] as const;
    write([["2026-11-20 09:00", ...print]]);
    uses = { "2026-11-24": ["print it"] };
    await night("2026-11-26");
    write([["2026-11-20 09:00", ...wipe], ["2026-11-20 09:00 (2)", ...print]]);
    const plan = await night("2026-11-27");
    expect(texts(plan!.rest)).not.toContain("Wipe the Archive?: Yes, after the backup");
    expect(texts(plan!.rest)).not.toContain("Print it tonight?: Yes, print it");
    expect(learned().items["pick:2026-11-20 09:00"]).toMatchObject({ harm: 3 });
    expect(learned().items["pick:2026-11-20 09:00 (2)"]).toMatchObject({ harm: 1, used: "2026-11-24" });
  });

  it("counts a choice from the newest time the person touched it", async () => {
    const tapped = (date: string) => [["2026-10-21 09:00", "Page colour", `Green\n- At: ${at(date, 9)}`]] as const;
    write(tapped("2026-11-25"));
    expect(texts((await night("2026-11-26"))!.rest)).toEqual([]);
    const forget = async () => {
      rmSync(file());
      write(PICKS);
      expect(texts((await night("2026-11-26"))!.rest)).toContain("Page colour: Green");
    };
    await forget();
    // a tap on a day already looked at, synced in later
    write(tapped("2026-11-25"));
    expect(texts((await night("2026-11-27"))!.rest)).toEqual([]);
    await forget();
    // changed to blue and back
    write([["2026-11-26 09:00", "Page colour", "Green"]]);
    expect(texts((await night("2026-11-27"))!.rest)).toEqual([]);
    expect(texts((await night("2026-12-06"))!.rest)).toEqual([]);
    expect(texts((await night("2026-12-07"))!.rest)).toEqual(["Page colour: Green"]);
  });

  it("looks again at a day whose chat another PC synced in later", async () => {
    write([["2026-10-21 09:00", "Page colour", "Green"]]);
    uses = { "2026-11-24": ["Green"] };
    const late = (synced: boolean): Partial<RestDeps> => ({
      rows: (_bot, from) => [...fullDay(from), ...(synced && from === at("2026-11-24", 0) ? [{ at: from + 10 * 3_600_000, who: "user" as const, text: "keep it green" }] : [])],
      generate: async (prompt) => (prompt.includes("keep it green") || !prompt.includes("The chat of 2026-11-24") ? answer(prompt) : answer(prompt).replace('"used":[1]', '"used":[]')),
    });
    expect(texts((await night("2026-11-26", late(false)))!.rest)).toEqual(["Page colour: Green"]);
    asked = [];
    expect(texts((await night("2026-11-27", late(true)))!.rest)).toEqual([]);
    expect(asked).toEqual(["2026-11-26", "2026-11-24"]);
    asked = [];
    await night("2026-11-28", late(true));
    expect(asked).toEqual(["2026-11-27"]);
  });

  it("asks for a new label once the person adds to a choice", async () => {
    await night("2026-11-26");
    expect(learned().items["pick:2026-10-21 09:00"]).toMatchObject({ harm: 0 });
    const path = join(folder, "memory", "decisions.md");
    writeFileSync(path, applyPicks(readFileSync(path, "utf8"), [{ kind: "tweak", key: "Page colour", said: "the Archive too", at: at("2026-11-26", 15) }])!.text);
    await night("2026-11-28");
    expect(learned().items["pick:2026-10-21 09:00"]).toMatchObject({ harm: 3 });
  });

  it("counts a chat return even without the group chat on either PC", async () => {
    await night("2026-11-19");
    const lines = (await night("2026-11-26"))!.rest.map((item) => ({ ...item, mark: "00000000", back: false }));
    expect(lines).toHaveLength(3);
    const nights = [{ runId: "first", at: at("2026-11-26"), lines }];
    const returned = renderResting(backNow(nights, lines, at("2026-11-27")));
    for (const [dataDir, list] of [[home, returned], [join(home, "peer"), mergeResting(returned, renderResting(nights))]] as const) {
      writeFileSync(join(folder, "memory", "resting.md"), list);
      expect((await night("2026-11-28", { dataDir }))!.rest).toEqual([]);
      expect(texts((await night("2026-12-05", { dataDir }))!.rest)).toEqual(["Print it tonight?: Yes, print it"]);
      expect(texts((await night("2026-12-08", { dataDir }))!.rest)).toEqual(["Page colour: Green", "Print it tonight?: Yes, print it", REPORTS]);
    }
  });

  it("brings choices back after a day that used every open choice but not most of the full list", async () => {
    write(Array.from({ length: 36 }, (_, n) => [
      `2026-10-10 09:${10 + n}`, n < 24 ? `panel ${String.fromCharCode(97 + n)}` : `rule ${n}`, n < 24 ? "Green" : "Always grey",
    ] as const));
    resting = (await night("2026-11-26"))!.rest;
    expect(resting.length).toBeGreaterThan(0);
    uses = { "2026-11-26": ["panel"] };
    expect(texts((await night("2026-11-27"))?.back)).toEqual(texts(resting));
  });

  it("brings a resting choice back on a PC that never looked before", async () => {
    resting = [{ kind: "pick", id: REPORTS_ID, text: REPORTS, why: "small-unused" }];
    uses = { "2026-11-25": ["PDF"] };
    expect(texts((await night("2026-11-26"))!.back)).toEqual([REPORTS]);
  });

  // a flight or a quiet tidy moves the day a return and its use are filed under, so only the time tells which came first
  it.each([
    ["nothing", [], [], 0],
    ["chat that does not need it", ["hello"], [], 1],
    ["a new use", ["send the PDF"], [REPORTS], 1],
  ])("brings choices back after an undone return the same day only for a later use, in one look: %s", async (_, later, back, looks) => {
    resting = [PICKS[0], PICKS[3]].map(([id, key, picked]) => ({ kind: "pick", id, text: `${key}: ${picked}`, why: "small-unused", lastUsed: "2026-11-10", undone: at("2026-11-25", 12) }));
    const said = [["send the PDF, then water the garden", 10] as const, ...later.map((text) => [text, 15] as const)].map(([text, hour]): ChatRow => ({ at: at("2026-11-25", hour), who: "user", text }));
    const more: Partial<RestDeps> = {
      rows: (_bot, from, to) => [...fullDay(from), ...said.filter((row) => row.at >= from && row.at < to)],
      generate: async (prompt) => {
        uses = { "2026-11-25": [...(prompt.includes("send the PDF") ? ["PDF"] : []), ...(prompt.includes("water the garden") ? ["garden.md"] : [])] };
        return answer(prompt);
      },
    };
    expect(texts((await night("2026-11-26", more))!.back)).toEqual(back);
    expect(asked.filter((date) => date === "2026-11-25")).toHaveLength(1 + looks);
    if (back.length) return;
    asked = [];
    expect((await night("2026-11-27", more))!.back).toEqual([]);
    expect(asked).not.toContain("2026-11-25");
  });

  it.each(["Asia/Seoul", "America/Los_Angeles"])("leaves a choice at rest when its return is undone after another tidy, the next nights in %s", async (away) => {
    const zone = process.env.TZ;
    process.env.TZ = "Asia/Seoul";
    try {
      const timeline = readFileSync(join(folder, "memory", "decisions.md"), "utf8");
      const line = { kind: "pick" as const, id: REPORTS_ID, text: REPORTS, why: "small-unused" as const, mark: pickMark(currentPicks(timeline).find(({ id }) => id === REPORTS_ID)!), back: false };
      const nights: RestNight[] = [{ runId: "first", at: at("2026-11-20"), lines: [line] }, { runId: "second", at: at("2026-11-24"), lines: [{ ...line, lastUsed: "2026-11-23", back: true }] }];
      writeFileSync(join(folder, "memory", "resting.md"), renderResting(nights));
      uses = { "2026-11-23": ["PDF"] };
      expect(texts((await night("2026-11-25"))!.rest)).not.toContain(REPORTS);
      nights[1]!.undoneAt = at("2026-11-25", 9);
      writeFileSync(join(folder, "memory", "resting.md"), renderResting(nights));
      resting = restingItems(timeline, "", nights);
      expect(texts(resting)).toEqual([REPORTS]);
      process.env.TZ = away;
      uses = {};
      for (const date of ["2026-11-26", "2026-11-27"]) expect((await night(date))!.back).toEqual([]);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it.each([
    ["a day it counted", at("2026-11-18", 22)], ["today", at("2026-11-26", 22)], ["the first minutes after midnight", at("2026-11-27", 0)],
  ])("stands only until a sync brings chat into %s", async (_, time) => {
    const late: ChatRow[] = [];
    const rows: RestDeps["rows"] = (_bot, from, to) => [...fullDay(from), ...late.filter((row) => row.at >= from && row.at < to)];
    const plan = await night("2026-11-26", { rows });
    expect(plan!.rest).toHaveLength(3);
    expect(plan!.stands!()).toBe(true);
    late.push({ at: time, who: "user", text: "send the PDF" });
    expect(plan!.stands!()).toBe(false);
  });

  it("keeps a line for a use another PC's faster clock wrote", async () => {
    const early: ChatRow = { at: at("2026-11-26", 4) + 12_000, who: "user", text: "send the PDF" };
    const plan = await night("2026-11-26", {
      rows: (_bot, from, to) => [...fullDay(from), early].filter((row) => row.at >= from && row.at < to),
      generate: async (prompt) => {
        uses = prompt.includes("send the PDF") ? { "2026-11-26": ["PDF"] } : {};
        return answer(prompt);
      },
    });
    expect(texts(plan!.rest)).toEqual(["Page colour: Green", "Print it tonight?: Yes, print it"]);
  });

  it("brings a line back for a real use when its rest names one from a clock that ran ahead", async () => {
    resting = [
      { kind: "pick", id: "2026-10-21 09:00", text: "Page colour: Green", why: "small-unused", lastUsed: "2026-12-10" },
      { kind: "pick", id: REPORTS_ID, text: REPORTS, why: "small-unused", lastUsed: "2026-12-10" },
    ];
    uses = { "2026-11-25": ["Green"] };
    expect(texts((await night("2026-11-26"))!.back)).toEqual(["Page colour: Green"]);
  });

  it.each(["2026-12-02", "2026-12-20"])("neither rests by a clock ahead at %s nor skips real days after it is set right", async (ahead) => {
    uses = { "2026-11-25": ["PDF", "Green"], "2026-11-26": ["Green"] };
    const chat = (_bot: string, from: number) => (from <= at("2026-11-27", 0) ? fullDay(from) : []);
    const before = await night("2026-11-26", { rows: chat });
    expect(texts(before!.rest)).toEqual(["Print it tonight?: Yes, print it"]);
    const jumped = await night(ahead, { rows: (bot, from) => from < at("2026-11-26", 0) ? chat(bot, from) : [] });
    expect(jumped!.rest).toEqual(ahead === "2026-12-02" ? before!.rest : []);
    asked = [];
    await night("2026-11-28", { rows: chat });
    expect(asked).toEqual(["2026-11-27", "2026-11-26"]);
    expect(learned().items["pick:2026-10-21 09:00"]).toMatchObject({ used: "2026-11-26" });
    expect(Object.keys(learned().days).filter((date) => date >= "2026-11-28")).toEqual([]);
  });

  it("gives a new choice its full days when the clock was set back for a night", async () => {
    const fresh = "Stickers: Green";
    await night("2026-11-25");
    write([["2026-11-26 09:00", "Stickers", "Green"], ...PICKS]);
    for (const date of ["2026-11-26", "2026-11-21", "2026-11-23", "2026-12-05"]) await night(date);
    expect(texts((await night("2026-12-06"))!.rest)).not.toContain(fresh);
    expect(texts((await night("2026-12-07"))!.rest)).toContain(fresh);
  });

  it("counts every bot's looks against one night, also after a restart, and gives a long day no clock", async () => {
    const now = () => at("2026-11-26");
    const clocks: Array<number | undefined> = [];
    const generate: RestDeps["generate"] = async (prompt, _signal, onUsage, timeoutMs) => {
      clocks.push(timeoutMs);
      onUsage?.({ input: 100_000, output: 10_000 });
      return answer(prompt);
    };
    await night("2026-11-26", { generate, ...nightTokens(home, now) });
    expect(asked).toHaveLength(4);
    expect(Math.min(...clocks.map(Number))).toBeGreaterThan(DAY);
    expect(await night("2026-11-26", { generate, dataDir: join(home, "other"), ...nightTokens(home, now) })).toBeNull();
    expect(nightTokens(home, () => at("2026-11-27")).fits(30_000)).toBe(true);
  });

  it("learns again from the chats when its own file is missing or broken", async () => {
    const plan = await night("2026-11-26");
    writeFileSync(file(), "{ torn");
    expect((await night("2026-11-26"))!.rest).toEqual(plan!.rest);
    expect(asked).toHaveLength(30);
  });

  it("writes nothing but its own file", async () => {
    const path = join(folder, "memory", "decisions.md");
    const before = readFileSync(path, "utf8");
    await night("2026-11-26");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(existsSync(join(folder, "MEMORY.md"))).toBe(false);
    expect(existsSync(file())).toBe(true);
  });

  describe("days of real use", () => {
    const YES = "Print it tonight?: Yes, print it";
    const CHOICE = "Page colour: Green";
    const next = (date: string, days = 1) => dayOf(at(date, 12) + days * DAY);
    const lines = (count: (date: string) => number) => {
      deps.rows = (_bot, from) => Array.from({ length: count(dayOf(from)) }, (_, i): ChatRow => ({ at: from + i * 1_000, who: "user", text: "hello" }));
    };
    /** the morning each line went to rest, night by night */
    const nights = async (from: string, to: string) => {
      const mornings: Record<string, string> = {};
      for (let date = from; date <= to; date = next(date)) {
        const plan = await night(date);
        expect(plan?.back).toEqual([]);
        for (const item of plan!.rest) mornings[item.text] = date;
        resting = [...resting, ...plan!.rest];
      }
      return mornings;
    };

    beforeEach(() => {
      write([["2026-11-01 09:00", "Page colour", "Green"], ["2026-11-01 10:00", "Print it tonight?", "Yes, print it"]]);
      deps.since = () => at("2026-11-01");
    });

    it("rests a yes after 7 full days, and a choice after 10, also for a new bot", async () => {
      lines(() => 20);
      expect(await nights("2026-11-02", "2026-11-20")).toEqual({ [YES]: "2026-11-09", [CHOICE]: "2026-11-12" });
    });

    it("stands still while the person is away and goes on where it stopped", async () => {
      lines((date) => (date <= "2026-11-07" || date >= "2026-11-29" ? 20 : 0));
      expect(await nights("2026-11-02", "2026-11-29")).toEqual({});
      expect(await nights("2026-11-30", "2026-12-08")).toEqual({ [YES]: "2026-11-30", [CHOICE]: "2026-12-03" });
    });

    it("leaves a resting line where it is while the person is away", async () => {
      lines((date) => (date <= "2026-11-07" ? 20 : 0));
      uses = { "2026-11-05": ["Green"] };
      resting = [{ kind: "pick", id: "2026-11-01 09:00", text: CHOICE, why: "small-unused", lastUsed: "2026-11-05" }];
      expect(await nights("2026-11-08", "2026-11-29")).toEqual({});
    });

    it("counts a day with 300 lines as one day", async () => {
      lines((date) => (date === "2026-11-02" ? 300 : date >= "2026-11-12" ? 20 : 0));
      expect(await nights("2026-11-03", "2026-11-18")).toEqual({ [YES]: "2026-11-18" });
    });

    it("counts 5 lines as a quarter of a day, however long that takes", async () => {
      lines(() => 5);
      expect(await nights("2026-11-02", "2027-01-01")).toEqual({ [YES]: "2026-11-30", [CHOICE]: "2026-12-12" });
    });

    it("counts only the days after one nobody looked at", async () => {
      lines((date) => (date > "2026-11-12" ? 5 : 20));
      await night("2026-11-13");
      for (let date = "2026-11-14"; date <= "2026-11-27"; date = next(date)) await night(date);
      const state = learned();
      delete state.days["2026-11-12"];
      writeFileSync(file(), JSON.stringify(state));
      expect(await nights("2026-11-27", "2026-12-11")).toEqual({ [YES]: "2026-12-11" });
    });

    it.each([["without a count", ["wrote"]], ["without a stamp", ["wrote", "stamp"]]] as const)("reads a 1.0.354 file %s as its own, with no more calls", async (_, gone) => {
      lines(() => 5);
      expect(await nights("2026-11-02", "2026-11-29")).toEqual({});
      const state = learned();
      for (const each of Object.values(state.days)) for (const key of gone) delete each[key];
      writeFileSync(file(), JSON.stringify(state));
      asked = [];
      expect(texts((await night("2026-11-29"))!.rest)).toEqual([]);
      expect(asked).toEqual([]);
      expect(texts((await night("2026-11-30"))!.rest)).toEqual([YES]);
      expect(asked).toEqual(["2026-11-29", "2026-11-30"]);
    });

    it.each([["a use that came late", 6], ["a line taken out", 4]])("ends the count at a day over 21 days ago that %s changed, with no more calls", async (_, wrote) => {
      lines(() => 5);
      expect(await nights("2026-11-02", "2026-12-01")).toEqual({ [YES]: "2026-11-30" });
      lines((date) => (date === "2026-11-05" ? wrote : 5));
      asked = [];
      await nights("2026-12-02", "2026-12-02");
      expect(asked).toEqual(["2026-12-01"]);
      expect(await nights("2026-12-03", "2026-12-16")).toEqual({ [CHOICE]: "2026-12-16" });
    });

    it("looks again at a day from before stamps once its chat changes", async () => {
      lines(() => 5);
      await nights("2026-11-02", "2026-11-12");
      const state = learned();
      for (const each of Object.values(state.days)) delete each.stamp;
      writeFileSync(file(), JSON.stringify(state));
      await night("2026-11-13");
      lines((date) => (date === "2026-11-05" ? 6 : 5));
      asked = [];
      await night("2026-11-14");
      expect(asked).toEqual(["2026-11-13", "2026-11-05"]);
    });

      it("moves nothing back and forth between two PCs when one never has yesterday's chat yet", async () => {
      lines(() => 20);
      uses = { "2026-11-05": ["Green", "PDF", "print it"] };
      const late = { dataDir: join(home, "peer"), rows: (bot: string, from: number, to: number) => (from >= at(yesterday, 0) ? [] : deps.rows(bot, from, to)) };
      let yesterday = "";
      const moves: string[] = [];
      for (let date = "2026-11-02"; date <= "2026-12-10"; date = next(date)) {
        yesterday = next(date, -1);
        for (const more of [{}, late, {}]) {
          const plan = await night(date, more);
          moves.push(...plan!.rest.map(({ text }) => `${date} rests ${text}`), ...plan!.back.map(({ text }) => `${date} back ${text}`));
          resting = [...resting, ...plan!.rest].filter((item) => !plan!.back.some(({ id }) => id === item.id));
        }
      }
      expect(moves).toEqual([`2026-11-13 rests ${YES}`, `2026-11-16 rests ${CHOICE}`]);
    });

    it("counts the lines the person wrote on any device and their taps, and nothing else in the chat", async () => {
      const db = new DatabaseSync(":memory:");
      db.exec("CREATE TABLE messages (thread_id TEXT, id TEXT, at INTEGER, role TEXT, kind TEXT, text TEXT, json TEXT)");
      const add = (date: string, role: string, kind: string, more: object = {}) => {
        for (let i = 0; i < 20; i++) db.prepare("INSERT INTO messages VALUES ('one', ?, ?, ?, ?, 'hello', ?)").run(`${date} ${kind} ${i}`, at(date) + i * 1_000, role, kind, JSON.stringify(more));
      };
      for (let date = "2026-11-02"; date <= "2026-11-11"; date = next(date)) {
        add(date, "user", "text", { from: { botId: "bot-b", name: "Helper" }, comm: { groupId: "g" } });
        add(date, "bot", "note", { noteType: "team-report" });
        add(date, "bot", "routine.run", { routineRun: { runId: "r", wake: true } });
        add(date, "bot", "routine.run", { routineRun: { runId: "s" } });
        add(date, "bot", "text");
      }
      deps.rows = (_bot, from, to) => chatRows(db, ["one"], from, to);
      expect(await nights("2026-11-02", "2026-11-12")).toEqual({});
      for (let i = 12; i <= 14; i++) add(`2026-11-${i}`, "user", "text", { sendId: "phone", origin: "phone" });
      for (let i = 15; i <= 18; i++) add(`2026-11-${i}`, "user", "text", { answersCard: "card" });
      expect(await nights("2026-11-13", "2026-11-19")).toEqual({ [YES]: "2026-11-19" });
      db.close();
    });
  });
});

describe("the rule", () => {
  it("adds a lasting wish without changing an existing rating, wait or last use", () => {
    const prior = { born: "2026-11-01", used: "2026-11-03", harm: 1, once: true, keep: false };
    const item = { ...prior };
    recordLabel(item, { harm: 2, once: false, keep: true });
    recordLabel(item, { harm: 0, once: false, keep: false });
    expect(item).toEqual({ ...prior, keep: true, label: expect.any(String) });
    const fresh = { born: prior.born };
    recordLabel(fresh, { harm: 3, once: false, keep: false });
    expect(fresh).toMatchObject({ harm: 3, once: false, keep: false, label: expect.any(String) });
  });

  const today = "2026-11-26";
  const why = (known: Partial<Parameters<typeof restWhy>[1]>, more: { stays?: boolean; seen?: string } = {}) =>
    restWhy({ stays: more.stays ?? false }, { born: "2026-10-01", harm: 1, ...known }, waitStarts(Object.fromEntries(Array.from({ length: 40 }, (_, i) => ago(i + 1)).filter((date) => date >= (more.seen ?? "2026-11-01")).map((date) => [date, { wrote: 20 }])), today));
  const ago = (days: number) => new Date(at(today, 12) - days * DAY).toLocaleDateString("sv-SE");

  it.each([
    ["a go-ahead was quiet for over 7 days", why({ once: true, born: ago(8) }), "go-ahead"],
    ["a go-ahead is 7 days old", why({ once: true, born: ago(7) }), null],
    ["a go-ahead was used 7 days ago", why({ once: true, used: ago(7) }), null],
    ["a go-ahead was used 8 days ago", why({ once: true, used: ago(8) }), "go-ahead"],
    ["a small choice is over 10 days old", why({ born: ago(11) }), "small-unused"],
    ["a small choice is 10 days old", why({ born: ago(10) }), null],
    ["a small choice was used 10 days ago", why({ used: ago(10) }), null],
    ["a small choice was used 11 days ago", why({ used: ago(11) }), "small-unused"],
    ["it was written before the days looked at", why({}, { seen: ago(9) }), null],
    ["forgetting it would hurt", why({ harm: 2, once: true }), null],
    ["it has no label", why({ harm: undefined, once: true }), null],
    ["it is personal or still open", why({ keep: true }), null],
    ["it is a rule that stays", why({}, { stays: true }), null],
  ])("when %s", (_, got, want) => {
    expect(got).toBe(want);
  });
});
