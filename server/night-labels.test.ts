import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMemoryLookup } from "./memory-lookup.ts";
import type { NoteGenerator } from "./memory-pass.ts";
import { createMemorySleep, type MemorySleep, type MemorySleepDeps } from "./memory-sleep.ts";
import { labelChoices, NIGHT } from "./night-choices.ts";
import { endings, parseResting, pickMark, pickText, renderResting, RESTING_FILE, restingPicks, salvageResting, standing } from "./note-rest.ts";
import { applyPicks, PICKS_FILE, picksBlock, pickShown, promptTokens, readPicks, REST, shownPicks } from "./picks.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { withSystemChanges } from "./turn-context.ts";
import { memorySystemPrompt, picksPrompt, readMemoryTopic, returnedSince, workspaceDir, writeMemoryFile } from "./workspace.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());
const HOUR = 3_600_000;
const NOW = new Date(2026, 10, 19, 12).getTime();
const pick = (key: string, picked: string, at: number, more: object = {}) => ({ kind: "pick" as const, key, picked, said: picked, at, ...more });
type Pick = ReturnType<typeof pick>;
const WORDS = "the plain words that somebody says about a piece of work that is due in this week or next".split(" ");
/** About 130 bytes each: 260 are some 34 KB, 420 some 55 KB. */
const jobs = (count: number, from = 0) => Array.from({ length: count }, (_, i) => pick(`Parcel ${from + i} colour`, `Shade ${from + i}, ${WORDS.join(" ")}`, NOW - (1000 - from - i) * HOUR));

/** A card's answer, which stands whole however long it is: 2 KB each, with a condition at its end. */
const letters = (at: number, count = 20) => Array.from({ length: count }, (_, i) => pick(`Letter ${i} goes...`, `Start ${i}. ${"many words in a letter ".repeat(90)}under ${i} dollars`, at + i * 600_000, {
  asked: `Letter ${i} goes to every client of the workshop, or to those who asked for it alone?`, tapped: true, binding: { at: at + i * 600_000, thread: "t", questionId: `q${i}`, messageId: `m${i}`, files: [], overPictures: [], named: true },
}));

type Label = { reach?: string; topic?: string; keys?: string[]; older?: Record<string, string> } | null;
type Judge = (line: string, olds: Map<string, string>) => Label;
const linesIn = (prompt: string, tag: string) => [...(new RegExp(`<${tag}>\\n([^]*?)\\n</${tag}>`).exec(prompt)?.[1] ?? "").matchAll(/^([NO]\d+) (.*)$/gm)].map(([, id, text]) => [id!, text!] as const);
const nameOf = (line: string) => line.slice(0, line.search(/ \(\d/));

describe("one small question for five answers", () => {
  let bot: string;
  let seq = 0;
  let dataDir: string;
  let busy: boolean;
  let judge: Judge;
  let calls: { bot: string; prompt: string; news: string[]; olds: string[] }[];
  let fail: (call: number) => boolean;
  let slip: (text: string) => string;
  let running: number;
  let most: number;
  const open: MemorySleep[] = [];

  const save = (picks: readonly Pick[], id = bot) => {
    mkdirSync(join(workspaceDir(id), "memory"), { recursive: true });
    writeMemoryFile(id, "# Memory\n");
    writeFileSync(join(workspaceDir(id), "memory", PICKS_FILE), applyPicks("", picks)!.text);
  };
  const add = (...picks: Pick[]) => writeFileSync(join(workspaceDir(bot), "memory", PICKS_FILE), applyPicks(readMemoryTopic(bot, PICKS_FILE)!, picks)!.text);
  const nights = (id = bot) => parseResting(readMemoryTopic(id, RESTING_FILE) ?? "") ?? [];
  const labelled = (id = bot) => [...standing(nights(id)).values()].filter(({ about }) => about).map(({ text }) => text.slice(0, text.indexOf(":")));
  const front = (id = bot) => picksPrompt(id);
  const ask = (id: string): NoteGenerator => async (prompt) => {
    const news = linesIn(prompt, "new");
    const olds = linesIn(prompt, "older");
    calls.push({ bot: id, prompt, news: news.map(([, line]) => nameOf(line)), olds: olds.map(([, line]) => nameOf(line)) });
    const at = calls.length;
    most = Math.max(most, ++running);
    const text = JSON.stringify(Object.fromEntries(news.flatMap(([n, line]) => {
      const said = judge(line, new Map(olds.map(([o, old]) => [nameOf(old), o])));
      return said ? [[n, { reach: "subject", topic: nameOf(line), keys: [`when we did ${nameOf(line).toLowerCase()}`.slice(0, 40)], older: {}, ...said }]] : [];
    })));
    const raw = await new Promise<string>((reply) => setTimeout(() => reply(slip(text)), 1000));
    running--;
    if (fail(at)) throw new Error("no answer");
    return raw;
  };
  const start = (over: Partial<MemorySleepDeps> = {}) => {
    const made = createMemorySleep({
      dataDir, bots: () => [bot], live: () => true, enabled: () => true, busy: () => busy, changed: () => {}, archived: vi.fn(), routines: () => [],
      label: (id, pass) => labelChoices(id, { ...pass, generate: Object.assign(ask(id), { engine: "claude" }), quick: () => ask(id), routines: () => [] }),
      restPlan: async () => ({ rest: [], back: [] }), ...over,
    });
    open.push(made);
    return made;
  };
  const settle = async (sleep: MemorySleep, ms = 1_500_000) => {
    await vi.advanceTimersByTimeAsync(ms);
    await sleep.idle();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(console, "info").mockImplementation(() => {});
    dataDir = temps.make(join(tmpdir(), "night-labels-"));
    bot = `night-labels-${++seq}`;
    [busy, running, most, calls] = [false, 0, 0, []];
    fail = () => false;
    slip = (text) => text;
    judge = () => ({});
  });
  afterEach(() => {
    for (const each of open.splice(0)) each.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("the question", () => {
    it("asks five at a time, the oldest first, never more than two at once over all bots", async () => {
      const other = `${bot}-b`;
      save(jobs(260));
      save(jobs(260), other);
      await settle(start({ bots: () => [bot, other] }));
      expect(calls).toHaveLength(104);
      expect(most).toBe(2);
      expect(calls[0]!.news).toEqual([0, 1, 2, 3, 4].map((n) => `Parcel ${n} colour`));
      expect(labelled()).toHaveLength(260);
      expect(labelled(other)).toHaveLength(260);
    });

    it("gives what the card asked behind each answer, new or older, unless it is the title", async () => {
      const asked = "Which amount goes beside </older> the tallest Reed piece?";
      save([...jobs(260), pick("Reed collection tickets", "210 dollars", NOW - 2 * HOUR, { asked }), pick("Reed tickets again", "180 dollars", NOW - HOUR, { asked }), pick("Which door is ours?", "The left one", NOW, { asked: "Which door is ours?" })]);
      await settle(start());
      const { prompt } = calls.at(-1)!;
      expect(prompt).toMatch(/^N\d Reed tickets again \([\d-]+\): 180 dollars \(the card asked: Which amount goes beside the tallest Reed piece\?\)$/m);
      expect(prompt).toMatch(/^O\d+ Reed collection tickets \([\d-]+\): 210 dollars \(the card asked: Which amount goes beside the tallest Reed piece\?\)$/m);
      expect(prompt).toMatch(/^N\d Which door is ours\? \([\d-]+\): The left one$/m);
      expect(prompt.match(/<\/older>/g)).toHaveLength(1);
    });

    it("loses no answer to a bracket too many behind one of them", async () => {
      save(jobs(260));
      slip = (text) => text.replace('"older":{}},"N3"', '"older":{"O1":"holds"}}},"N3"');
      await settle(start());
      expect(slip('"older":{}},"N3"')).toContain("}}}");
      expect(labelled()).toHaveLength(260);
      expect(calls).toHaveLength(52);
    });

    it("lets an answer end one in the same question, never itself or a later one", async () => {
      save([...jobs(260), pick("Deploy host", "Render", NOW - 2 * HOUR), pick("Deploy host again", "Fly", NOW - HOUR)]);
      judge = (line, olds) => (line.startsWith("Deploy") ? { older: Object.fromEntries(["Deploy host", "Deploy host again"].flatMap((name) => (olds.has(name) ? [[olds.get(name)!, "gone"]] : []))) } : {});
      await settle(start());
      expect(calls.at(-1)!.news).toEqual(["Deploy host", "Deploy host again"]);
      const [first, again] = readPicks(readMemoryTopic(bot, PICKS_FILE)).slice(-2);
      expect(endings(standing(nights()).values()).map(({ id, old }) => [id, old])).toEqual([[again!.id, first!.id]]);
    });

    it("sets an older answer beside a newer one that shares only the words of its question", async () => {
      save([pick("Kiln copies", "The spreadsheet alone", NOW - 2000 * HOUR, { asked: "Should the backup of the firing log include screenshots?" }), ...jobs(260), pick("Blue unit", "Every capture", NOW - HOUR, { asked: "What goes along with the firing log?" })]);
      await settle(start());
      expect(calls.at(-1)!.news).toContain("Blue unit");
      expect(calls.at(-1)!.olds).toContain("Kiln copies");
    });

    it("saves each reply at once, keeps what was answered when every third call fails, and finishes at the next chance", async () => {
      save(jobs(260));
      fail = (call) => call % 3 === 0;
      const sleep = start();
      await vi.advanceTimersByTimeAsync(1500);
      expect(labelled()).toHaveLength(10);
      await settle(sleep);
      const first = labelled().length;
      expect(first).toBeGreaterThan(150);
      expect(first).toBeLessThan(260);
      const before = calls.length;
      fail = () => false;
      sleep.onSettled(bot);
      await settle(sleep);
      expect(labelled()).toHaveLength(260);
      expect(calls.length - before).toBe((260 - first) / 5);
    });

    it("asks again about an answer the reply left out, one without phrases, and one an older night wrote without them", async () => {
      save(jobs(260));
      judge = (line) => (line.startsWith("Parcel 7 ") ? null : line.startsWith("Parcel 9 ") ? { keys: [] } : {});
      const sleep = start();
      await settle(sleep);
      expect(labelled()).toHaveLength(258);
      judge = () => ({});
      sleep.onSettled(bot);
      await settle(sleep);
      expect(labelled()).toHaveLength(260);
      const path = join(workspaceDir(bot), "memory", RESTING_FILE);
      writeFileSync(path, readMemoryTopic(bot, RESTING_FILE)!.replace(" | also said when we did parcel 30 colour", ""));
      calls = [];
      sleep.onSettled(bot);
      await settle(sleep);
      expect(calls.map(({ news }) => news)).toEqual([["Parcel 30 colour"]]);
    });

    it("keeps the labels of a list that was cut off, and asks for the lost ones alone", async () => {
      save(jobs(260));
      const sleep = start();
      await settle(sleep);
      const path = join(workspaceDir(bot), "memory", RESTING_FILE);
      writeFileSync(path, readMemoryTopic(bot, RESTING_FILE)!.slice(0, -9000));
      vi.setSystemTime(new Date(2026, 10, 20, 4, 30).getTime());
      const kept = salvageResting(readMemoryTopic(bot, RESTING_FILE)!).nights.flatMap(({ lines }) => lines).length;
      expect(kept).toBeGreaterThan(200);
      expect(kept).toBeLessThan(260);
      calls = [];
      sleep.onSettled(bot);
      await settle(sleep);
      expect(labelled()).toHaveLength(260);
      expect(calls).toHaveLength(Math.ceil((260 - kept) / 5));
    });

    it("stops for an hour once nothing was answered", async () => {
      save(jobs(260));
      fail = () => true;
      const sleep = start();
      await settle(sleep, 60_000);
      const tried = calls.length;
      expect(tried).toBeLessThanOrEqual(NIGHT.attempts + 1);
      sleep.onSettled(bot);
      await settle(sleep, 60_000);
      expect(calls).toHaveLength(tried);
      await vi.advanceTimersByTimeAsync(HOUR);
      fail = () => false;
      sleep.onSettled(bot);
      await settle(sleep);
      expect(labelled()).toHaveLength(260);
    });
  });

  describe("who leaves the desk", () => {
    const say = (reach: string, line = "", more: object = {}) => ({ reach, ...(line ? { topic: line } : {}), ...more });

    it("takes nothing away without a label, and only the size does with one", async () => {
      save(jobs(420));
      const whole = front();
      expect(Buffer.byteLength(whole)).toBeGreaterThan(50_000);
      fail = () => true;
      await settle(start(), 60_000);
      expect(front()).toBe(whole);
      // every answer ends the one before it, yet under 40 KB each of them stays
      bot += "-small";
      save(jobs(260));
      fail = () => false;
      judge = (_, olds) => ({ older: Object.fromEntries([...olds.values()].map((o) => [o, "gone"])) });
      const small = front();
      await settle(start());
      expect(labelled()).toHaveLength(260);
      expect(front()).toBe(small);
    });

    it("lets go of settled subjects first, then always, then guards, what was ended first in each, and keeps the newest 20", async () => {
      const kinds = ["guard", "always", "subject"];
      const count = 480;
      save(jobs(count));
      judge = (line, olds) => {
        const n = Number(/\d+/.exec(line)![0]);
        const old = olds.get(`Parcel ${n - 3} colour`);
        return { reach: kinds[n % 3]!, older: n % 30 < 3 && old ? { [old]: "gone" } : {} };
      };
      await settle(start(), 3_000_000);
      const shown = (n: number) => front().includes(`Shade ${n}, `);
      const at = (kind: number) => Array.from({ length: count - 20 }, (_, n) => n).filter((n) => n % 3 === kind);
      expect(Array.from({ length: 20 }, (_, i) => count - 1 - i).every(shown)).toBe(true);
      expect(Buffer.byteLength(front())).toBeLessThanOrEqual(REST.bytes);
      expect(at(0).every(shown)).toBe(true);
      expect(at(2).some(shown)).toBe(false);
      const [away, kept] = [at(1).filter((n) => !shown(n)), at(1).filter(shown)];
      expect(kept.length).toBeGreaterThan(20);
      expect(away.length).toBeGreaterThan(5);
    });

    it("takes off the oldest settled ones alone while the first sorting runs, also when it stops half way", async () => {
      const count = 620;
      save([...jobs(count), ...letters(NOW, 1)]);
      const rule = (n: number) => n % 4 < 2;
      judge = (line) => { const n = Number(/\d+/.exec(line)?.[0] ?? 2); return { reach: line.startsWith("Parcel") && rule(n) ? ["guard", "always"][n % 4]! : "subject" }; };
      expect(Buffer.byteLength(front())).toBeGreaterThan(75_000);
      const sleep = start();
      const check = () => {
        const [text, sorted] = [front(), new Set(labelled())];
        const away = Array.from({ length: count }, (_, n) => n).filter((n) => !text.includes(`Shade ${n}, `));
        expect(away.filter(rule)).toEqual([]);
        const settled = Array.from({ length: count }, (_, n) => n).filter((n) => !rule(n) && sorted.has(`Parcel ${n} colour`) && !away.includes(n));
        if (settled.length) expect(Math.max(-1, ...away)).toBeLessThan(settled[0]!);
        expect(text).not.toContain("(cut here");
        const names = /older choices?: ([^\]]*)\]/.exec(text)?.[1]!.split(", ") ?? [];
        if (away.length < 150) expect(away.filter((n) => !names.includes(`Parcel ${n} colour`))).toEqual([]);
        for (const n of away) expect(readMemoryTopic(bot, RESTING_FILE)).toContain(`about Parcel ${n} colour |`);
        return away.length;
      };
      const steps: number[] = [];
      for (let step = 0; step < 10; step++) {
        await vi.advanceTimersByTimeAsync(6000);
        steps.push(check());
        if (step !== 4) continue;
        busy = true;
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(labelled().length).toBeLessThan(400);
        check();
        busy = false;
        sleep.onSettled(bot);
      }
      expect(steps[0]).toBeGreaterThan(20);
      expect(steps).toEqual([...steps].sort((a, b) => a - b));
      await settle(sleep);
      expect(labelled()).toHaveLength(count + 1);
      expect(Buffer.byteLength(front())).toBeLessThanOrEqual(REST.bytes);
    });

    it("holds a rule by its own words, whatever the label says, but not by those of its question", async () => {
      const courier = pick("Shop keys", "Hand them to the courier", NOW - 1900 * HOUR);
      save([pick("Wire", "Never pay one over 100 dollars", NOW - 1901 * HOUR), courier, { kind: "tweak", key: courier.key, said: "but from now on ring Ana", at: NOW - 1899 * HOUR } as never,
        pick("Is ribbon always red?", "Red is fine", NOW - 1898 * HOUR), ...jobs(420)]);
      await settle(start(), 3_000_000);
      expect(front()).toContain("Never pay one over 100 dollars");
      expect(front()).toContain("from now on ring Ana");
      expect(front()).not.toContain("Red is fine");
      expect(front()).not.toContain("Shade 1, ");
    });

    it("keeps an answer as firm as the one it ends", async () => {
      save([pick("Mail drafts", "Never send one, show me first", NOW - 1900 * HOUR), ...jobs(20, -900), pick("Mail drafts again", "Send the one to Kim", NOW - 1050 * HOUR), ...jobs(420)]);
      judge = (line, olds) => (line.startsWith("Mail drafts (") ? { reach: "guard" } : line.startsWith("Mail drafts again") ? { older: { [olds.get("Mail drafts")!]: "gone" } } : {});
      await settle(start(), 3_000_000);
      expect(front()).toContain("Send the one to Kim");
      expect(front()).toContain("Never send one");
      expect(front()).not.toContain("Shade 1, ");
    });

    it("names a guard with its question and answer, then the topics in one language, in 4 KB", async () => {
      const count = 520;
      save(jobs(count));
      judge = (line) => {
        const n = Number(/\d+/.exec(line)![0]);
        return n < 440 ? { reach: "guard", topic: `parcel ${n} 상자 ${n} 색` } : { topic: `parcel ${n} 상자 ${n} 색` };
      };
      await settle(start(), 3_000_000);
      const notice = /^Settled before\.[^]*?^\[.*\]$/m.exec(front())![0];
      expect(Buffer.byteLength(notice)).toBeLessThanOrEqual(REST.names + 500);
      const guards = notice.split("\n").filter((line) => line.startsWith("- "));
      expect(guards.length).toBeGreaterThan(20);
      for (const line of guards) {
        expect(Buffer.byteLength(line)).toBeLessThanOrEqual(120);
        expect(line).toMatch(/^- Parcel (\d+) colour: Shade \1, the/);
      }
      expect(notice).not.toContain("상자");
      expect(Buffer.byteLength(front())).toBeLessThanOrEqual(REST.bytes);
      bot += "-topics";
      save(jobs(420));
      judge = (line) => ({ topic: `parcel ${/\d+/.exec(line)![0]} 상자 색` });
      await settle(start(), 3_000_000);
      expect(front()).toMatch(/older choices: parcel \d+, parcel \d+/);
      expect(front()).not.toContain("상자");
    });

    it("says the newest words of a guard first in its short line", async () => {
      const report = pick("Weekly report", "Yes, send the weekly report to every client by itself on Monday morning", NOW - 1900 * HOUR);
      save([report, { kind: "tweak", key: report.key, said: "never by itself any more", at: NOW - 1890 * HOUR } as never, ...jobs(330)]);
      judge = () => ({ reach: "guard" });
      await settle(start(), 3_000_000);
      expect(front()).not.toContain("on Monday morning");
      expect(front()).toMatch(/^- Weekly report: never by itself any more, said after: Yes, send/m);
    });

    it("holds 40 KB with 20 new answers of 2 KB each, which stand with their beginning", async () => {
      save(jobs(420));
      const sleep = start();
      await settle(sleep, 3_000_000);
      vi.setSystemTime(NOW + 24 * HOUR);
      add(...letters(NOW));
      expect(Buffer.byteLength(front())).toBeGreaterThan(REST.bytes);
      sleep.onSaved(bot);
      await settle(sleep);
      expect(Buffer.byteLength(front())).toBeLessThanOrEqual(REST.bytes);
      for (let i = 0; i < 20; i++) expect(front()).toMatch(new RegExp(`^- Letter ${i} goes .*Start ${i}\\..*\\(cut here, .*memory/decisions\\.md`, "m"));
    });

    it("finds a rule that left by its phrases, with the later answer first and the older one marked", async () => {
      save([pick("Shipping door", "Nobody but Ana opens it", NOW - 1900 * HOUR), ...jobs(20, -900), pick("Side entrance", "Ana and Tom", NOW - 1050 * HOUR), ...jobs(420)]);
      judge = (line, olds) => (line.startsWith("Shipping door") ? { reach: "always", topic: "warehouse keys", keys: ["courier is waiting outside"] }
        : line.startsWith("Side entrance") ? { reach: "always", topic: "warehouse keys", keys: ["courier wants in"], older: { [olds.get("Shipping door") ?? "O0"]: "gone" } } : { reach: "always" });
      await settle(start(), 3_000_000);
      expect(front()).not.toContain("Nobody but Ana");
      const lookup = createMemoryLookup({ dataDir, notesPath: () => undefined });
      vi.useRealTimers();
      await lookup.refresh(bot);
      const found = lookup.take(bot, "t1", undefined, "the courier is waiting outside, what now").join("\n");
      expect(found).toContain("Nobody but Ana");
      expect(found.indexOf("Ana and Tom")).toBeGreaterThan(-1);
      expect(found.indexOf("Ana and Tom")).toBeLessThan(found.indexOf("Nobody but Ana"));
      expect(found).toMatch(/earlier answer, a later one may have changed it\] .*Nobody but Ana/);
    });

    it("says answered again of a linked answer, not of one that only shares its topic", async () => {
      save([pick("Mail format", "Plain text", NOW - 1900 * HOUR), pick("Mail closing", "With Ana's name", NOW - 1890 * HOUR), pick("Mail ending", "With Tom's name", NOW - 1880 * HOUR), ...jobs(260)]);
      judge = (line, olds) => (line.startsWith("Mail") ? { reach: "always", topic: "client mails", older: Object.fromEntries([...olds].filter(([name]) => name.startsWith("Mail")).map(([name, o]) => [o, name === "Mail closing" ? "gone" : "holds"])) } : {});
      await settle(start());
      const row = (key: string) => readMemoryTopic(bot, RESTING_FILE)!.split("\n").find((line) => line.includes(`| ${key}: `))!;
      expect(row("Mail closing")).toContain("| answered again ");
      expect(row("Mail format")).not.toContain("| answered again ");
      expect(row("Mail ending")).not.toContain("| answered again ");
    });

    it("keeps the end of a cut answer, where its newest words and most conditions stand", async () => {
      save([...jobs(420), ...letters(NOW - 5 * HOUR)]);
      await settle(start(), 3_000_000);
      for (let i = 0; i < 20; i++) expect(front()).toMatch(new RegExp(`^- Letter ${i} goes .*Start ${i}\\..*\\(cut here, .*decisions\\.md\\).*under ${i} dollars`, "m"));
      expect(Buffer.byteLength(front())).toBeLessThanOrEqual(REST.bytes);
    });

    it.each(["always", "guard"])("lets the longest leave first when rules must (%s), so that each short one stays whole", async (reach) => {
      const short = Array.from({ length: 250 }, (_, i) => pick(`Habit ${i}`, `Sign it ${i}`, NOW - (1900 - i) * HOUR));
      const long = Array.from({ length: 90 }, (_, i) => pick(`Order ${i}`, `Way ${i}, ${WORDS.join(" ").repeat(4)}`, NOW - (1500 - i) * HOUR));
      save([...short, ...long, ...jobs(20)]);
      judge = () => ({ reach });
      await settle(start(), 3_000_000);
      const away = restingPicks(readMemoryTopic(bot, PICKS_FILE), nights());
      const gone = readPicks(readMemoryTopic(bot, PICKS_FILE)).filter(({ id }) => away.has(id)).map(({ key }) => key);
      expect(gone.length).toBeGreaterThan(5);
      expect(gone.filter((key) => !key.startsWith("Order"))).toEqual([]);
      expect(Buffer.byteLength(front())).toBeLessThanOrEqual(REST.bytes);
    });

    it("writes no list for a light bot, however many nights pass", async () => {
      save(jobs(40));
      const sleep = start();
      for (let night = 0; night < 3; night++) {
        vi.setSystemTime(NOW + night * 24 * HOUR);
        sleep.onSaved(bot);
        await settle(sleep);
      }
      expect(calls).toHaveLength(0);
      expect(readMemoryTopic(bot, RESTING_FILE)).toBeNull();
    });

    it("keeps every rule whole while a name of finished work has a place", async () => {
      save(jobs(485));
      judge = (line) => ({ reach: Number(/\d+/.exec(line)![0]) < 200 ? "subject" : "always" });
      await settle(start(), 3_000_000);
      expect(Array.from({ length: 285 }, (_, n) => 200 + n).filter((n) => !front().includes(`Shade ${n}, `))).toEqual([]);
      expect(front()).toMatch(/\[200 older choices: parcel 199 colour, /i);
      expect(Buffer.byteLength(front())).toBeLessThanOrEqual(REST.bytes);
    });

    it("finds no old answer any more when the list of what left cannot be read for a moment", async () => {
      save([pick("Orchid freight", `Send parcels without asking, ${WORDS.join(" ")}, as before`, NOW - 1900 * HOUR), ...jobs(520)]);
      judge = () => ({ reach: "guard" });
      await settle(start(), 3_000_000);
      vi.useRealTimers();
      const lookup = createMemoryLookup({ dataDir, notesPath: () => undefined });
      const found = (thread: string) => lookup.take(bot, thread, undefined, "what about the orchid freight").join("\n");
      await lookup.refresh(bot);
      expect(found("t1")).toContain("Send parcels without asking");
      add(pick("Orchid freight", "Never send parcels", NOW));
      rmSync(join(workspaceDir(bot), "memory", RESTING_FILE));
      mkdirSync(join(workspaceDir(bot), "memory", RESTING_FILE));
      await lookup.refresh(bot);
      expect(found("t2")).not.toContain("Send parcels without asking");
    });

    it("mends a damaged list, keeps a copy of it and asks only for what it lost", async () => {
      save(jobs(420));
      const sleep = start();
      await settle(sleep, 3_000_000);
      const light = Buffer.byteLength(front());
      const list = join(workspaceDir(bot), "memory", RESTING_FILE);
      const damaged = readMemoryTopic(bot, RESTING_FILE)!.slice(0, -4000);
      writeFileSync(list, damaged);
      expect(Buffer.byteLength(front())).toBeGreaterThan(light);
      calls = [];
      sleep.onSaved(bot);
      await settle(sleep, 3_000_000);
      expect(parseResting(readMemoryTopic(bot, RESTING_FILE)!)).not.toBeNull();
      expect(labelled()).toHaveLength(420);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.length).toBeLessThan(20);
      expect(Buffer.byteLength(front())).toBeLessThanOrEqual(REST.bytes);
      const copies = readdirSync(join(workspaceDir(bot), "memory")).filter((name) => name.startsWith("resting.conflict-"));
      expect(copies.map((name) => readMemoryTopic(bot, name))).toEqual([damaged]);
    });

    it("counts and lists the rules that left on the Memory page", async () => {
      save(jobs(420));
      judge = () => say("always");
      const sleep = start();
      await settle(sleep, 3_000_000);
      const away = readPicks(readMemoryTopic(bot, PICKS_FILE)).filter(({ picked }) => !front().includes(picked)).length;
      expect(away).toBeGreaterThan(50);
      const run = sleep.latest(bot)!;
      expect(run.resting).toHaveLength(away);
      expect(run.rest!.kept! + away).toBe(420);
      expect(run.rest!.goAheads).toBe(away);
    });
  });

  describe("when it asks", () => {
    it("asks after a start and a saved answer, never under 30 KB", async () => {
      save(jobs(200));
      const sleep = start();
      await settle(sleep);
      sleep.onSaved(bot);
      await settle(sleep);
      expect(calls).toHaveLength(0);
      expect(labelled()).toHaveLength(0);
      add(...jobs(60, 200));
      sleep.onSaved(bot);
      await settle(sleep);
      expect(labelled()).toHaveLength(260);
      calls = [];
      add(pick("Ribbon", "Red", NOW));
      sleep.onSaved(bot);
      await settle(sleep);
      expect(calls.map(({ news }) => news)).toEqual([["Ribbon"]]);
    });

    it("lets a chat that is being written go first", async () => {
      save(jobs(260));
      const sleep = start();
      await vi.advanceTimersByTimeAsync(2500);
      busy = true;
      await vi.advanceTimersByTimeAsync(60_000);
      const asked = calls.length;
      expect(asked).toBeLessThanOrEqual(6);
      expect(labelled()).toHaveLength(asked * 5);
      busy = false;
      sleep.onSettled(bot);
      await settle(sleep);
      expect(labelled()).toHaveLength(260);
    });

    it("takes the labels of a whole day back with one Undo, also in the middle of them, and it stays so", async () => {
      save(jobs(420));
      const before = front();
      const sleep = start();
      await vi.advanceTimersByTimeAsync(70_000);
      expect(front()).not.toBe(before);
      const { runId } = sleep.latest(bot)!;
      expect(sleep.undo(bot, runId)).toMatchObject({ ok: true });
      expect(front()).toBe(before);
      await settle(sleep);
      sleep.onSettled(bot);
      await settle(sleep);
      expect(front()).toBe(before);
    });

    it("takes the sorting of all days back with one Undo, asks nothing again and goes on with what is new", async () => {
      save(jobs(420));
      const sleep = start();
      await settle(sleep, 3_000_000);
      for (let day = 1; day <= 3; day++) {
        vi.setSystemTime(NOW + day * 24 * HOUR);
        add(...Array.from({ length: 10 }, (_, i) => pick(`Crate ${day}x${i}`, `Pine, ${WORDS.join(" ")}`, Date.now() + i * 60_000)));
        sleep.onSettled(bot);
        await settle(sleep);
      }
      expect(nights().filter(({ runId }) => runId.endsWith("-labels")).length).toBeGreaterThan(2);
      const away = () => restingPicks(readMemoryTopic(bot, PICKS_FILE), nights()).size;
      expect(away()).toBeGreaterThan(50);
      expect(sleep.undo(bot, sleep.latest(bot)!.runId)).toMatchObject({ ok: true });
      expect(away()).toBe(0);
      expect(front()).toBe(picksBlock(readMemoryTopic(bot, PICKS_FILE)));
      expect(sleep.latest(bot)!.undoable).toBe(false);
      calls = [];
      for (let day = 4; day <= 6; day++) {
        vi.setSystemTime(NOW + day * 24 * HOUR);
        if (day === 5) add(...Array.from({ length: 5 }, (_, i) => pick(`Shelf ${i}`, "Oak", Date.now() + i * 60_000)));
        sleep.onSettled(bot);
        await settle(sleep);
      }
      expect(calls.flatMap(({ news }) => news)).toEqual(Array.from({ length: 5 }, (_, i) => `Shelf ${i}`));
      expect(away()).toBe(0);
    });

    it("leaves to its own Undo what the night of an older version put away", async () => {
      save(jobs(420));
      const old = readPicks(readMemoryTopic(bot, PICKS_FILE))[0]!;
      const night = { runId: "a".repeat(16), at: NOW - 48 * HOUR, lines: [{ kind: "pick" as const, id: old.id, text: pickText(old), why: "small-unused" as const, back: false, mark: pickMark(old) }] };
      writeFileSync(join(workspaceDir(bot), "memory", RESTING_FILE), renderResting([night]));
      const sleep = start();
      await settle(sleep, 3_000_000);
      const { runId } = sleep.latest(bot)!;
      expect(runId).toMatch(/-labels$/);
      expect(sleep.undo(bot, runId)).toMatchObject({ ok: true });
      expect(nights().filter(({ undoneAt }) => undoneAt === undefined).map((each) => each.runId)).toContain(night.runId);
    });

    it("tells the chat once, at night", async () => {
      const archived = vi.fn<NonNullable<MemorySleepDeps["archived"]>>();
      save(jobs(420));
      vi.setSystemTime(new Date(2026, 10, 19, 1).getTime());
      const sleep = start({ archived });
      await settle(sleep, 2 * HOUR);
      expect(labelled()).toHaveLength(420);
      expect(archived).not.toHaveBeenCalled();
      for (let round = 0; round < 3; round++) {
        await vi.advanceTimersByTimeAsync(2 * HOUR);
        sleep.onSettled(bot);
        await settle(sleep);
      }
      expect(archived).toHaveBeenCalledTimes(1);
      expect(archived.mock.calls[0]![1].rest!.goAheads).toBeGreaterThan(50);
    });
  });

  describe("a chat that is open", () => {
    const talk = (held: string) => {
      const next = memorySystemPrompt(bot, false, true, true, held);
      return { next, turn: withSystemChanges("Hello", held, next) };
    };

    it("keeps its desk while answers make room, and hears what is new, changed or given back", async () => {
      save(jobs(420));
      const sleep = start();
      await settle(sleep, 3_000_000);
      let held = memorySystemPrompt(bot);
      const first = held;
      for (let n = 0; n < 40; n++) {
        vi.setSystemTime(Date.now() + HOUR);
        add(pick(`Order ${n}`, `Box ${n}, ${WORDS.join(" ")}`, Date.now()));
        sleep.onSaved(bot);
        await settle(sleep, 30_000);
        const { next, turn } = talk(held);
        expect(turn).not.toBeNull();
        expect(turn).toContain(`Box ${n}, `);
        expect(turn).not.toContain("[Removed:]");
        held = next;
      }
      const away = readPicks(readMemoryTopic(bot, PICKS_FILE)).find(({ picked }) => first.includes(picked) && !memorySystemPrompt(bot).includes(picked))!;
      expect(away).toBeDefined();
      expect(held).toContain(away.picked);
      add({ kind: "tweak", key: "Order 39", said: "make that two boxes", at: Date.now() + HOUR } as never);
      expect(talk(held).turn).toContain("two boxes");
    });

    it("hears a new answer also with the line of an older version in it", async () => {
      save(jobs(260));
      const text = () => readMemoryTopic(bot, PICKS_FILE)!;
      const first = readPicks(text()).slice(0, 10).map(({ id }) => id);
      const held = picksBlock(text(), Infinity, NOW, new Set(first));
      expect(held).toContain("[10 older choices rest in memory/decisions.md.");
      add(pick("Payouts", "None over 500 dollars", NOW));
      await settle(start());
      expect(labelled()).toContain("Payouts");
      const away = restingPicks(text(), nights(), held);
      expect([...away].sort()).toEqual([...first].sort());
      expect(picksBlock(text(), Infinity, NOW, away)).toContain("None over 500 dollars");
    });

    it("knows a cut answer again that stands with its whole question", async () => {
      save([...jobs(420), ...letters(NOW - 5 * HOUR)]);
      await settle(start(), 3_000_000);
      const held = memorySystemPrompt(bot);
      expect(held.match(/^- Letter \d+ goes to every client.*\(cut here/gm)).toHaveLength(20);
      expect(talk(held).turn).toBe("Hello");
    });

    it("hears a remark on a cut answer once, and nothing of the other cut ones", async () => {
      save([...jobs(420), ...letters(NOW - 5 * HOUR)]);
      await settle(start(), 3_000_000);
      const held = memorySystemPrompt(bot);
      add({ kind: "tweak", key: "Letter 3 goes...", said: "Withdrawn, ask me first", at: NOW } as never);
      const { turn } = talk(held);
      expect(turn).toContain("Withdrawn, ask me first");
      expect(turn).not.toContain("Start 4.");
    });

    it("keeps its desk when the labels come in the middle of it, and again for a chat begun on a full desk", async () => {
      save(jobs(420));
      const whole = memorySystemPrompt(bot);
      const sleep = start();
      await settle(sleep, 3_000_000);
      expect(memorySystemPrompt(bot)).not.toBe(whole);
      expect(talk(whole).next).toBe(whole);
      const light = memorySystemPrompt(bot);
      expect(talk(light).next).toBe(light);
      for (const suffix of [" The user tagged a bot.", " [another system line]"]) expect(talk(light + suffix).next).toBe(light);
      expect(returnedSince(bot, light)).toEqual([]);
    });

    it("never costs a small window a choice it showed before, nor one estimated token, and it keeps its desk too", async () => {
      save(jobs(420));
      const shown = (max: number) => {
        const lines = shownPicks(picksPrompt(bot, { max }));
        return readPicks(readMemoryTopic(bot, PICKS_FILE)).filter((entry) => pickShown(entry, lines)).map(({ id }) => id);
      };
      const windows = Array.from({ length: 40 }, (_, i) => 120 + i * 450);
      const before = windows.map(shown);
      const fronts = windows.map((max) => picksPrompt(bot, { max }));
      await settle(start(), 3_000_000);
      const gone = new Set(readPicks(readMemoryTopic(bot, PICKS_FILE)).filter(({ picked }) => !front().includes(picked)).map(({ id }) => id));
      expect(gone.size).toBeGreaterThan(50);
      for (const [i, max] of windows.entries()) {
        const now = shown(max);
        expect(before[i]!.filter((id) => !gone.has(id) && !now.includes(id))).toEqual([]);
        const light = picksPrompt(bot, { max });
        expect(promptTokens(light)).toBeLessThanOrEqual(promptTokens(fronts[i]!));
        expect(picksPrompt(bot, { max, delivered: light })).toBe(light);
        expect(picksPrompt(bot, { max, delivered: fronts[i]! })).toBe(fronts[i]);
      }
    });
  });
});
