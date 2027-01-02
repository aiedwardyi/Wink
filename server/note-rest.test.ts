import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { buildBrief } from "./live-call.ts";
import { sha8 } from "./memory-clean.ts";
import { backNow, mayRest, mergeResting, parseResting, pickMark, renderResting, restingItems, restingPicks, restLost, salvageResting, standing, staysAwake, type RestLine, type RestNight } from "./note-rest.ts";
import { applyPicks, currentPicks, picksBlock, PICKS_PROMPT_TOKENS, REST } from "./picks.ts";
import type { BotRecord } from "./store.ts";
import { withSystemChanges } from "./turn-context.ts";
import { memoryHealth, memoryShare, memorySystemPrompt, memoryWords, picksPrompt, restingNow, returnedSince, workspaceDir, writeMemoryFile } from "./workspace.ts";

const NOW = Date.UTC(2026, 11, 20, 3, 12, 45);
const DAY = 24 * 60 * 60_000;
const NIGHT = NOW + DAY;

const pick = (key: string, picked: string, at: number) => ({ kind: "pick" as const, key, picked, said: picked, at });
// says every number and word the small choices need, and is long enough for them to be a fifth
const HOUSE = pick("House style", `Always a sidebar of 240 px or 280 px, a card that is round and soft, a merge with a yes. ${"plain words ".repeat(60)}`, NOW - 70 * DAY);
const timeline = applyPicks("", [
  HOUSE,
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
    expect(full).toMatch(/Card corners .*\n- House style .*\n\[2 older choices rest in memory\/decisions\.md\. Search there before you say something was never decided\.\]$/);
    const call = picksBlock(timeline, PICKS_PROMPT_TOKENS, NOW, some);
    expect(call).not.toMatch(/Sidebar width|login fix/);
    expect(call).toContain("[2 older choices rest in memory/decisions.md.");
    const one = picksBlock(timeline, Infinity, NOW, restingPicks(timeline, [night("a1b2c3d4", [rests("Sidebar width")])]));
    expect(one).toContain("[1 older choice rests in memory/decisions.md.");
  });
});

describe("what may rest", () => {
  const filler = "plain words ".repeat(60);
  const of = (...choices: Array<[key: string, picked: string]>) => currentPicks(applyPicks("", choices.map(([key, picked], n) => pick(key, picked, NOW - (90 - n) * DAY)))!.text);
  const fits = (current: ReturnType<typeof of>, ...keys: string[]) => {
    const wanted = keys.map((key) => current.find((each) => each.key === key)!.id);
    const away = mayRest(current, wanted);
    return keys.map((_, n) => away.has(wanted[n]!));
  };

  it("treats standing and one-time choices alike in both languages", () => {
    const rests = (key: string, picked: string) => fits(of([key, picked], ["house style", `Always plain. ${filler}`]), key)[0];
    const pairs = [
      ["leaflet", "전단"], ["ticket", "승차권"], ["invite", "초대장"], ["poster", "포스터"], ["label", "라벨"],
    ].flatMap(([en, ko]) => [
      [`every ${en}`, "blue", `모든 ${ko}`, "파랑", false],
      [`all ${en}s`, "always green", `${ko}`, "언제나 초록", false],
      [`each ${en}`, "yellow", `${ko}마다`, "노랑", false],
      [`${en} from now on`, "white", `앞으로 ${ko}`, "흰색", false],
      [`${en} by default`, "matte", `${ko}`, "기본으로 무광", false],
      [en, "always orange", ko, "늘 주황색", false],
      [`today's ${en}`, "red", `오늘 ${ko}`, "빨강", true],
      [`${en} sample`, "indigo", `${ko} 견본`, "남색", true],
      [`${en} proof`, "thin paper", `${ko} 교정본`, "얇은 종이", true],
      [`${en} mockup`, "rounded corners", `${ko} 시안`, "둥근 모서리", true],
      [`${en} for the fair`, "horizontal", `행사용 ${ko}`, "가로", true],
      [`${en} contact`, "Miri", `${ko} 담당자`, "미리", false],
    ] as const);
    const results = pairs.map(([en, a, ko, b]) => [rests(en!, a), rests(ko!, b)]);
    expect(results.filter(([en, ko]) => en === ko)).toHaveLength(60);
    expect(results).toEqual(pairs.map(([, , , , rest]) => [rest, rest]));
  });

  it.each([
    ["tabs", "close all 3 tabs", "Always open 3 panes", true],
    ["tabs", "always close all 3 tabs", "Always open 3 panes", false],
    ["인쇄 담당자", "새봄", "Always plain", false],
    ["인쇄 담당자", "새봄", "Always ask 새봄", true],
    ["배지", "이름은 새봄", "Always plain", false],
    ["배지", "이름은 짙은 남색으로 적자.", "Always plain", true],
    ["인쇄 일정", "다온 님에게 전달", "Always plain", false],
    ["인쇄 일정", "다온님에게 전달", "Always plain", false],
    ["초대장 문구", "최선아님", "Always plain", false],
    ["인쇄 일정", "다온씨와 확인", "Always plain", false],
    ["운행 일정", "기사님께 명단을 전달", "Always plain", false],
    ["인쇄 일정", "사장님에게 전달", "Always plain", false],
    ["목재", "목수 아저씨가 골라 둔 참나무", "Always plain", true],
    ["인쇄 일정", "매번 확인", "Always plain", false],
    ["shed boxes", "8 days", "Always 8 days", true],
    ["shed boxes", "8 days", "Always 18 days, 1.8 or 08:30", false],
    ["shed boxes", "-8", "Always 8", false],
    ["shed boxes", "8 px", "Always 8 mm", false],
    ["shed boxes", "8 px", "Always 8px", true],
    ["shed boxes", "€40", "Always 40", false],
    ["shed boxes", "go to Harbor", "Always near harbor", true],
    ["shed boxes", "go to Harbor", "Always near the shed", false],
    ["shed boxes", "in shed/left", "Always shed/right", false],
    ["shed boxes", "start with `pack up`", "Always pack", false],
    ["Miso", "the cat", "Always feed it", false],
  ])("rests %s: %s beside %s: %s", (key, picked, rule, rests) => {
    expect(fits(of([key, picked], ["house style", `${rule}. ${filler}`]), key)).toEqual([rests]);
  });

  it.each([
    ["past what a tweak shows", [`${"plain words ".repeat(10)}8 days`], false],
    ["in a tweak older than the ones shown", ["8 days", "no", "never", "plain"], false],
    ["in a tweak that shows", ["8 days"], true],
  ])("leans only on words the prompt shows: %s", (_, tweaks, rests) => {
    const timeline = applyPicks("", [
      pick("shed boxes", "8 days", NOW - 90 * DAY), pick("house style", `Always plain. ${filler}`, NOW - 80 * DAY),
      ...tweaks.map((said, n) => ({ kind: "tweak" as const, key: "house style", said, at: NOW - (70 - n) * DAY })),
    ])!.text;
    expect(fits(currentPicks(timeline), "shed boxes")).toEqual([rests]);
  });

  it("keeps the last of two choices that say the same fact", () => {
    const current = of(["shed boxes", "8 days"], ["attic boxes", "8 days"], ["house style", `Always plain. ${filler}`]);
    expect(fits(current, "shed boxes", "attic boxes")).toEqual([true, false]);
    expect(fits(current, "attic boxes", "shed boxes")).toEqual([true, false]);
  });

  it("stops at a fifth, the first to rest first", () => {
    const current = of(...["one", "two", "three", "four", "five", "six"].map((n): [string, string] => [`lamp ${n}`, "blue"]));
    expect(fits(current, "lamp two", "lamp one")).toEqual([true, false]);
  });

  it.each([
    ["Plan", "Permission to edit"], ["Plan", "No paid plans"], ["Plan", "Exclude the shed"], ["Plan", "Stop sending reminders"], ["Plan", "Not only the owner"], ["Plan", "Shouldn't use foil"],
    ["Digest", "every morning at 08:30"], ["Digest", "월요일마다 정리"], ["Drafts", "saved by default"], ["Reply style", "Friendly"], ["Lamp", "Off unless it rains"], ["Window", "비가 오면 닫기"],
    ["Invitation wording", "Plain"], ["Desk lamp", "Dim while the baby sleeps"], ["Icon", "Leave it out"], ["Icon?", "No, not needed"], ["Notes", "see garden.md"],
  ])("never rests %s: %s", (key, picked) => {
    expect(staysAwake(of([key, picked])[0]!)).toBe(true);
  });

  it("never rests a choice whose newest words recall withholds, so it can always be found", () => {
    const changed = (...said: string[]) => currentPicks(applyPicks("", [pick("Dessert", "citrus ice", NOW - 90 * DAY), ...said.map((each, n) => ({ kind: "tweak" as const, key: "Dessert", said: each, at: NOW - (80 - n) * DAY }))])!.text)[0]!;
    expect(staysAwake(changed("move the secret menu to lemon tarts"))).toBe(true);
    expect(staysAwake(changed("move the secret menu to lemon tarts", "serve lychee tea"))).toBe(false);
  });

  it.each([["Plan", "Send once"], ["When to paint?", "Tomorrow"], ["화면 색", "초록"], ["Page colour", "Green"]])("may rest %s: %s", (key, picked) => {
    expect(staysAwake(of([key, picked])[0]!)).toBe(false);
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
    expect(prompt()).not.toContain("Sidebar width");
    setMode();
    expect(prompt()).not.toContain("Sidebar width");
    setMode("dry");
    expect(prompt()).toContain("Sidebar width");
    writeFileSync(join(DATA_DIR, "dream-live.json"), "{ bots: ");
    expect(prompt()).toContain("Sidebar width");
  });

  it("keeps resting choices in briefs with no lookup", async () => {
    list(night("a1b2c3d4", [rests("Sidebar width")]));
    // SAFETY: buildBrief reads only these fields
    const record = { id: bot, name: "Ava", modelSelection: { instanceId: "claude", model: "haiku" } } as unknown as BotRecord;
    const brief = await buildBrief(record, [], "Sam", NOW);
    for (const text of [memoryWords(bot, { owner: true, notesEnabled: true }), brief]) expect(text).toContain("Sidebar width");
    for (const text of [prompt(), memorySystemPrompt(bot, true), memorySystemPrompt(bot, false, true, false), picksPrompt(bot)]) {
      expect(text).not.toContain("Sidebar width");
      expect(text).toContain("[1 older choice rests in memory/decisions.md.");
      expect(text).toContain("Card corners");
    }
  });

  it("has no other place that puts notes or choices in a prompt", () => {
    const files = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !/\.test\.ts$|^testing[\\/]/.test(file));
    const using = (pattern: RegExp) => files.filter((file) => pattern.test(readFileSync(join(import.meta.dirname, file), "utf8"))).sort();
    const why = "a prompt takes its choices from picksPrompt and its notes from loadMemory";
    // memory-sleep.ts and night-choices.ts count bytes, lesson-notes.ts looks whether a lesson fits
    expect(using(/\bpicksBlock\(/), why).toEqual(["memory-sleep.ts", "night-choices.ts", "picks.ts", "workspace.ts"]);
    expect(using(/\b(?:loadedMemory|ownerMemory)\(/), why).toEqual(["lesson-notes.ts", "memory-sleep.ts", "workspace.ts"]);
    // picks.ts to rest-back.ts work on the choices and memory-pass.ts lists them all for the note-taker
    expect(using(/\b(?:currentPicks|readPicks|pickKeysList|pickText)\(/), why).toEqual(["memory-pass.ts", "memory-sleep.ts", "night-choices.ts", "note-rest-plan.ts", "note-rest.ts", "note-use.ts", "picks.ts", "rest-back.ts"]);
  });

  it("reuses a read without sharing changes between timelines, goals or editable copies", ({ onTestFinished }) => {
    const was = { ...REST };
    Object.assign(REST, { bytes: 0, newest: 1 });
    onTestFinished(() => void Object.assign(REST, was));
    const nights = [night("abc-choices", ["House style", "Card corners"].map((key) => ({ ...rests(key), about: "layout", keys: ["the look"] })))];
    const show = (text: string) => picksBlock(text, Infinity, NOW, restingPicks(text, nights));
    const before = show(timeline);
    const other = timeline.replace("Round | soft", "Square").replace("in January", "in March");
    expect(show(other)).toContain("Square");
    expect(show(other)).toContain("in March");
    expect(show(timeline)).toBe(before);
    const editable = currentPicks(timeline);
    editable[0]!.picked = "wrong";
    expect(show(timeline)).toBe(before);
    expect(before).not.toMatch(/^- House style \(/m);
    expect(before).toContain("in January");
  });

  it("works out 250 choices with 1,000 rows on the list in under 5 ms", () => {
    const name = (n: number) => String.fromCharCode(97 + (n % 26), 97 + Math.floor(n / 26));
    const text = `${timeline}${Array.from({ length: 250 }, (_, n) => `\n## 2026-11-${10 + Math.floor(n / 60)} 09:${String(n % 60).padStart(2, "0")} | lamp ${name(n)} | current\n- Picked: ${n % 2 ? 240 : n} px\n`).join("")}`;
    const rows = currentPicks(text).filter(({ key }) => key.startsWith("lamp")).map((each): RestLine => ({ back: false, kind: "pick", id: each.id, mark: pickMark(each), text: `${each.key}: ${each.picked}`, why: "small-unused" }));
    expect(rows).toHaveLength(250);
    const took = Array.from({ length: 9 }, () => {
      const nights = Array.from({ length: 4 }, (_, n) => night(`a1b2c3d4e5f6a7b${n}`, rows, NIGHT + n));
      const from = performance.now();
      expect(restingPicks(text, nights).size).toBeGreaterThan(30);
      return performance.now() - from;
    }).sort((a, b) => a - b);
    expect(took[4]).toBeLessThan(5);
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
    const night1 = () => night("a1b2c3d4", [rests("Sidebar width"), rests("Merge the login fix")]);

    it("keeps the text the chat started with when a night rests choices, brings some back or is undone", () => {
      const started = prompt();
      list(night1());
      expect(prompt(started)).toBe(started);
      expect(withSystemChanges("hi", started, prompt(started))).toBe("hi");
      const resting = prompt();
      expect(resting).not.toContain("Sidebar width");
      for (const nights of [[night1(), night("b2c3d4e5", [{ ...rests("Sidebar width"), back: true }], NIGHT + DAY)], [{ ...night1(), undoneAt: NIGHT + DAY }]]) {
        list(...nights);
        expect(prompt(resting)).toBe(resting);
        expect(prompt()).toContain("Sidebar width");
        expect(returnedSince(bot, resting).map(({ text }) => text)).toContain("Sidebar width: 240 px");
        expect(returnedSince(bot, started)).toEqual([]);
      }
    });

    it("shows the newest words of a choice also where its line is short", () => {
      const text = applyPicks(timeline, [{ kind: "tweak", key: "Sidebar width", said: "280 px on a wide screen", at: NOW - 35 * DAY }])!.text;
      memoryFile("decisions.md", text);
      const started = (picks: number, delivered?: string) => memorySystemPrompt(bot, false, true, true, delivered, { ...memoryShare(4_096), picks });
      const room = Array.from({ length: 400 }, (_, picks) => picks).find((picks) => started(picks).includes('Sidebar width (10-21): 240 px + now: "280 px on a wide screen"'))!;
      const [short, full] = [started(room), started(10_000)];
      list({ ...night("a1b2c3d4", [rests("Sidebar width", text), rests("Merge the login fix", text)]), undoneAt: NIGHT + DAY });
      expect(returnedSince(bot, short)).toEqual([]);
      expect(started(room, short)).toBe(short);
      expect(returnedSince(bot, full)).toEqual([]);
    });

    it("still tells the chat what the person changed", () => {
      list(night1());
      const started = prompt();
      memoryFile("decisions.md", applyPicks(timeline, [pick("Sidebar width", "280 px", NOW)])!.text);
      writeMemoryFile(bot, "# Memory\n\n- Works in Porto\n- Uses pnpm\n");
      const told = withSystemChanges("hi", started, prompt(started))!;
      expect(told).toContain("280 px");
      expect(told).toContain("- Works in Porto");
      expect(told).not.toContain("login fix");
    });
  });
});
