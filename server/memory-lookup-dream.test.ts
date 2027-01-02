import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi, onTestFinished } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createMemoryLookup, recallTurn, RECALL_HEADER } from "./memory-lookup.ts";
import { cardMark, pickMark, renderResting, RESTING_FILE, toldMark } from "./note-rest.ts";
import { applyPicks, currentPicks, mergeTimelines, picksBlock, PICKS_FILE, REST } from "./picks.ts";
import { canRecallChoice } from "./recall-row.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { ensureWorkspace, restingNow, workspaceDir } from "./workspace.ts";

const banner = { key: "Exhibit lettering", picked: "Use ivory vinyl", topic: "entrance sign", keys: ["foyer glare", "현관 반사"] };
const tickets = { key: "Weekend admission", picked: "Print lilac stubs", topic: "ticket colour", keys: ["queue wristbands"] };

async function fixture(cards: (typeof banner & { change?: string; earlier?: string })[], notes: string[] = []) {
  const botId = randomUUID();
  ensureWorkspace(botId);
  const save = (name: string, text: string) => writeFileSync(join(workspaceDir(botId), "memory", name), text);
  const text = applyPicks("", cards.flatMap(({ key, picked, earlier, change }, n) => {
    const at = new Date(2026, 10, 2 + n, 12).getTime();
    const tweaks = [earlier, change].flatMap((said, i) => said ? [{ kind: "tweak" as const, key, said, at: at + (i + 1) * 60_000 }] : []);
    return [{ kind: "pick" as const, key, picked, said: "", at }, ...tweaks];
  }))!.text;
  const entries = currentPicks(text);
  expect(entries).toHaveLength(cards.length);
  const lines = entries.map((entry) => {
    const { topic, keys } = cards.find((card) => card.key === entry.key)!;
    return { kind: "pick" as const, id: entry.id, text: `${entry.key}: ${entry.picked}`, why: "small-unused" as const, back: false, mark: pickMark(entry), about: topic, keys };
  });
  save(PICKS_FILE, text);
  save(RESTING_FILE, renderResting([{ runId: "night-1-choices", at: Date.now(), lines }]));
  const path = join(DATA_DIR, `${botId}.md`);
  writeFileSync(path, [...notes, ...Array.from({ length: 120 }, (_, n) => `- Filler kettle${n} harbor${n} lantern${n} note`)].join("\n"));
  const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => path, clock: () => 0 });
  await lookup.refresh(botId);
  const ask = (query: string, context?: { recent?: readonly string[]; file?: string }, told = "", marks: string[] = []) =>
    lookup.take(botId, "t", "c", query, told, marks, context).join("\n");
  return { ask, botId, lookup, accepted: () => lookup.accepted(botId, "t"), front: picksBlock(text), marks: entries.map(toldMark) };
}

describe("choices found through their night phrases", () => {
  const sample = currentPicks(applyPicks("", [{ kind: "pick", key: banner.key, picked: banner.picked, said: "", at: Date.now() }])!.text)[0]!;

  it("counts the header, day and field labels when deciding if a choice can leave the front", () => {
    const picked = `${"ivory ".repeat(66)}edge`;
    const tweaks = ["금박", "은박", "동박"].map((word, n) => ({ at: `2026-12-1${n} 12:00`, said: word.repeat(199) }));
    const body = `${sample.key}: latest change: ${tweaks[2]!.said} | ${picked} | ${tweaks[0]!.said} | ${tweaks[1]!.said}`;
    expect(Buffer.byteLength(body)).toBeLessThan(4096);
    expect(Buffer.byteLength(`${RECALL_HEADER}\n- memory/${PICKS_FILE}, 2026-12-12: ${body}`)).toBeGreaterThan(4096);
    expect(canRecallChoice({ ...sample, picked, tweaks })).toBe(false);
    expect(canRecallChoice({ ...sample, picked, tweaks: tweaks.slice(1) })).toBe(true);
  });

  it("keeps an answer whose title leaves no search terms", () => {
    expect.soft(canRecallChoice({ ...sample, key: "What should we do?" })).toBe(false);
    expect.soft(canRecallChoice({ ...sample, key: "a".repeat(40) })).toBe(false);
  });

  it("keeps an answer when cleaning it hides the chosen value", () => {
    expect(canRecallChoice({ ...sample, picked: "Use <ivory>" })).toBe(false);
  });

  it("rejects an entry that the timeline excludes from search", () => {
    expect(canRecallChoice({ ...sample, replacedBy: "2026-12-12 12:00" })).toBe(false);
  });

  it.each(["lettering", "방명록"])("finds an exact subject or phrase in a single choice: %s", async (query) => {
    const { ask } = await fixture([{ ...banner, key: "Display material", topic: "lettering", keys: ["방명록"] }]);
    expect(ask(query)).toContain(banner.picked);
  });

  it("keeps a choice in front if recall would withhold its name, answer or a change", () => {
    const entry = sample;
    const later = { at: "2026-12-12 12:00", said: "Switch to matte linen" };
    expect(canRecallChoice({ ...entry, tweaks: [later] })).toBe(true);
    expect(canRecallChoice({ ...entry, key: "Locker password" })).toBe(false);
    expect(canRecallChoice({ ...entry, picked: "인증 코드", tweaks: [later] })).toBe(false);
    expect(canRecallChoice({ ...entry, picked: "<panel>" })).toBe(false);
    expect(canRecallChoice({ ...entry, tweaks: [{ ...later, said: "Private key" }, later] })).toBe(false);
    expect(canRecallChoice({ ...entry, tweaks: [{ ...later, said: "Pin number" }] })).toBe(false);
  });

  it.each(["balcony 7", "balcony 42", "balcony 381"])("counts the number in %s as the second word", async (query) => {
    const cards = [7, 42, 381].map((n) => ({ ...banner, key: `Panel ${n}`, picked: `Material ${n}`, topic: `balcony ${n} supplier` }));
    const { ask } = await fixture(cards);
    expect(ask(query).split("\n")[1]).toContain(`Material ${query.split(" ")[1]}`);
    expect(ask("balcony 99")).toBe("");
  });

  it("finds a numbered title from a night without subjects or phrases", async () => {
    const { ask } = await fixture([7, 42].map((n) => ({ key: `Balcony ${n} supplier`, picked: `Workshop ${n}`, topic: "", keys: [] })));
    const answer = ask("balcony 7");
    expect(answer).toContain("Workshop 7");
    expect(answer).not.toContain("Workshop 42");
    expect(ask("balcony 99")).toBe("");
  });

  it("finds a phrase after the action and the noun change form", async () => {
    const { ask } = await fixture([{ ...tickets, keys: ["print wristbands"] }, banner]);
    expect(ask("I printed a wristband")).toContain(tickets.picked);
  });

  it("skips a single word shared by many unrelated choices", async () => {
    const cards = Array.from({ length: 40 }, (_, n) => ({ key: `Panel ${n}`, picked: `Material ${n}`, topic: `display ${n}`, keys: [`update section ${n}`] }));
    const { ask } = await fixture(cards);
    expect(ask("update")).toBe("");
  });

  it("finds a subject from two words in a longer request", async () => {
    const { ask } = await fixture([{ ...banner, topic: "south entrance sign materials" }, tickets]);
    expect(ask("Can you brief the supplier about our entrance sign before installation?")).toContain(banner.picked);
  });

  it("still repairs a typo after the choice leaves the front", async () => {
    const { ask } = await fixture([banner, tickets]);
    expect(ask("exhibit letering")).toContain(banner.picked);
  });

  it("still distinguishes which question a one-word subject answers", async () => {
    const { ask } = await fixture([
      { key: "where is the afterparty", picked: "lake park", topic: "reception location", keys: ["evening venue"] },
      { key: "when is the afterparty", picked: "next Saturday", topic: "reception date", keys: ["evening schedule"] },
      ...Array.from({ length: 40 }, (_, n) => ({ ...banner, key: `Panel ${n}`, topic: `display ${n}` })),
    ]);
    expect(ask("afterparty, where?")).toContain("lake park");
    expect(ask("afterparty, when?")).toContain("next Saturday");
    expect(ask("afterparty, where?")).not.toContain("next Saturday");
    expect(ask("afterparty, when?")).not.toContain("lake park");
  });

  it("does not recall a previous subject on a thank you or an unrelated question", async () => {
    const { ask } = await fixture([banner]);
    const context = { recent: ["foyer glare"] };
    expect.soft(ask("thanks", context)).toBe("");
    expect.soft(ask("What did we decide about parking?", context)).toBe("");
  });

  it("uses the room number in the message over the previous one", async () => {
    const cards = [7, 42].map((n) => ({ ...banner, key: `Panel ${n}`, picked: `Material ${n}`, topic: `balcony ${n} supplier` }));
    const { ask } = await fixture(cards);
    const answer = ask("balcony 7", { recent: ["balcony 42"] });
    expect(answer).toContain("Material 7");
    expect(answer).not.toContain("Material 42");
  });

  it.each(["foyer glare", "현관에서 반사가", "entrance sign"])("finds the whole dated answer through %s", async (query) => {
    const { ask } = await fixture([{ ...banner, change: "Switch to matte linen" }, tickets]);
    const answer = ask(query);
    expect(answer).toContain("2026-11-02");
    expect(answer).toContain(banner.key);
    expect(answer).toContain(banner.picked);
    expect(answer).toContain("Switch to matte linen");
    expect(answer).not.toContain(query);
    expect(answer).not.toContain(tickets.picked);
  });

  it("puts the later answer ahead of the one whose phrase matched", async () => {
    const later = { key: "Welcome panel", picked: "Cut bronze letters", topic: banner.topic, keys: ["lobby display"] };
    const { ask } = await fixture([banner, later]);
    const answer = ask("foyer glare");
    expect(answer).toContain(later.picked);
    expect(answer.indexOf(banner.picked)).toBeGreaterThan(answer.indexOf(later.picked));
  });

  it("keeps newer changes ahead of an exact older match on a crowded subject", async () => {
    const later = Array.from({ length: 21 }, (_, n) => ({ key: `Panel ${n}`, picked: `Material ${n}`, topic: banner.topic, keys: [`lobby version ${n}`] }));
    const { ask } = await fixture([banner, ...later]);
    const rows = ask("foyer glare").split("\n").slice(1);
    expect(rows[0]).toContain("Material 20");
    expect(rows[1]).toContain("Material 19");
    expect(rows.join("\n")).not.toContain(banner.picked);
    expect(rows).toHaveLength(10);
  });

  it("ranks a long answer by an earlier change and includes its current wording", async () => {
    const picked = `Ivory ${"글자 간격 ".repeat(60)}끝`;
    const earlier = `Copper foil edging ${"금박 ".repeat(115)}끝`;
    const change = `Matte linen ${"은박 ".repeat(115)}끝`;
    const { ask } = await fixture([{ ...tickets, keys: ["copper foil"] }, { ...banner, picked, earlier, change }]);
    const first = ask("copper foil edging").split("\n")[1];
    expect(first).toContain(picked);
    expect(first).toContain(earlier);
    expect(first).toContain(`latest change: ${change}`);
  });

  it("uses the last two messages and open file more weakly than this turn", async () => {
    const { ask } = await fixture([banner, tickets]);
    for (const context of [{ recent: ["foyer glare", "what then"] }, { recent: ["what then", "foyer glare"] }, { file: "foyer-glare.md" }]) {
      expect(ask("what did we decide?", context)).toContain(banner.picked);
      expect(ask("queue wristbands", context).split("\n")[1]).toContain(tickets.picked);
    }
  });

  it("skips an unrelated message, a front answer and any accepted wording of it", async () => {
    const { ask, front, marks, accepted } = await fixture([banner]);
    expect(ask("sort the receipts")).toBe("");
    expect(ask("foyer glare", undefined, front)).toBe("");
    expect(ask("foyer glare", undefined, "", marks)).toBe("");
    expect(ask("foyer glare")).toContain(banner.picked);
    expect(accepted()).toEqual(marks);
    expect(ask("entrance sign")).toBe("");
    expect(ask(banner.key)).toBe("");
  });

  it.each(["restart", "shortening", "shortening on the first turn"])("shows a rested choice once in the chat and again after %s", async (reset) => {
    const was = { ...REST };
    REST.bytes = 0;
    onTestFinished(() => void Object.assign(REST, was));
    const recent = Array.from({ length: REST.newest }, (_, n) => ({ key: `Panel ${n}`, picked: `Material ${n}`, topic: `display ${n}`, keys: [] }));
    const { botId, lookup } = await fixture([{ ...banner, picked: `${banner.picked}${" with a wide border".repeat(20)}` }, tickets, ...recent]);
    expect(restingNow(botId)).toHaveLength(2);
    const ask = (query: string, cursor?: string) => lookup.take(botId, "t", cursor, query).join("\n");
    let running = recallTurn(lookup, "all", botId, "t", undefined, "foyer glare");
    expect(running.notes.join("\n")).toContain(banner.picked);
    const told = lookup.accepted(botId, "t");
    expect(told).toHaveLength(1);
    if (reset !== "shortening on the first turn") {
      await lookup.settled(botId, "t", "s1");
      lookup.shortened(botId, "t", "other");
      expect(ask("현관 반사", "s1")).toBe("");
      running = recallTurn(lookup, "all", botId, "t", "s1", "hello", undefined, told);
    }
    if (reset !== "restart") {
      const busy = running.steer("queue wristbands");
      expect(busy.notes.join("\n")).toContain(tickets.picked);
      busy.accepted();
      expect(running.steer("queue wristbands").notes).toEqual([]);
      expect(running.steer("현관 반사").notes).toEqual([]);
      const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replaceAll("\r\n", "\n");
      const code = ts.transpile(sliceBetween(source, "function oweChat(", "\n}\n", "index.ts") + "\n}", { target: ts.ScriptTarget.ESNext });
      const store = {
        botByThread: () => ({ id: botId }), taskByThread: () => ({ resumeCursors: { claude: "s1" } }), groupByThread: () => undefined,
        recordSessionSystem: vi.fn(), clearTold: vi.fn(), clearShortened: vi.fn(),
      };
      const active = { instanceId: "claude", cursor: "s1", turnId: "turn" };
      const seed = { ...active, told: running.delivered, shortened: running.shortened };
      expect(seed.told).toHaveLength(1);
      evalSlice({
        store, memoryLookup: lookup, joinedRoomThreads: new Set(), providerEvents: { origin: new Map() },
        turnSeeds: new Map([["t", seed]]), systemSeeds: { get: () => active, release: vi.fn() }, restBack: { settled: vi.fn() },
        registry: { get: () => ({ adapter: { sessionSystem: () => "original" } }) },
        event: { type: "session.compacted", threadId: "t", turnId: "turn", providerInstanceId: "claude", sessionId: "s1", chatBack: true },
      }, `${code}\noweChat(event);`, "chat shortening");
      expect(store.clearTold).toHaveBeenCalledWith(botId, "t", "claude", "s1");
      expect.soft(seed.told ?? []).toEqual([]);
      expect.soft(running.steer("queue wristbands").notes.join("\n")).toContain(tickets.picked);
      expect.soft(running.steer("현관 반사").notes.join("\n")).toContain(banner.picked);
      await lookup.settled(botId, "t", "s1");
    }
    expect(ask("foyer glare", reset === "restart" ? undefined : "s1")).toContain(banner.picked);
  });

  it("keeps ten choices alongside two ordinary rows", async () => {
    const cards = Array.from({ length: 21 }, (_, n) => ({ ...banner, key: `Panel ${n}`, picked: `Material ${n}`, topic: `sign ${n}` }));
    const { ask } = await fixture(cards, ["- foyer glare north", "- foyer glare south", "- foyer glare east"]);
    const answer = ask("foyer glare");
    expect(answer.match(/Material \d/g)).toHaveLength(10);
    expect(answer.match(/foyer glare (north|south|east)/g)).toHaveLength(2);
  });

  it("shares the 4 KB across nights with and without phrases", async () => {
    const cards = Array.from({ length: 6 }, (_, n) => ({ ...banner, key: `Panel ${n}`, picked: `Material ${n} ${"가나다 ".repeat(58)}끝`, topic: `sign ${n}` }));
    const older = { key: "Foyer glare", picked: `Foyer glare ${"수정 ".repeat(90)}끝`, topic: "", keys: [] };
    const { ask } = await fixture([older, ...cards], ["- foyer glare north entrance survey", "- foyer glare south entrance survey"]);
    const rows = ask("foyer glare").split("\n").slice(1);
    const choices = rows.filter((row) => row.startsWith(`- memory/${PICKS_FILE},`));
    expect.soft(choices.length).toBeLessThanOrEqual(6);
    expect.soft(Buffer.byteLength([RECALL_HEADER, ...choices].join("\n"))).toBeLessThanOrEqual(4096);
    expect.soft(choices.some((row) => row.includes(older.picked))).toBe(true);
    expect.soft(rows.filter((row) => row.includes("entrance survey"))).toHaveLength(2);
  });

  it("counts bytes and sends only complete answers", async () => {
    const cards = Array.from({ length: 6 }, (_, n) => ({ ...banner, key: `Panel ${n}`, picked: `Material ${n} ${"가나다 ".repeat(90)}끝`, topic: `sign ${n}` }));
    const { ask } = await fixture(cards);
    const answer = ask("foyer glare");
    expect(answer).toContain("Material");
    expect(Buffer.byteLength(answer)).toBeLessThanOrEqual(4096);
    for (const card of cards) if (answer.includes(card.key)) expect(answer).toContain(card.picked);
  });

  it("checks each held choice at most once when several match the same subject", async () => {
    const cards = Array.from({ length: 32 }, (_, n) => ({ ...banner, key: `Panel ${n}`, picked: `Material ${n}`, topic: `sign ${n % 4}` }));
    const { ask, marks } = await fixture(cards);
    const held = vi.spyOn(await import("./note-rest.ts"), "heldParts");
    try {
      expect(ask("foyer glare", undefined, "", marks)).toBe("");
      expect(held.mock.calls.length).toBeLessThanOrEqual(cards.length);
    } finally {
      held.mockRestore();
    }
  });

  it("finds an answer however much the other files hold", async () => {
    const { ask, botId, lookup } = await fixture([banner]);
    writeFileSync(join(workspaceDir(botId), "memory", "a-long.md"), "- Plain kettle harbor line\n".repeat(80_000).slice(0, 2 * 1024 * 1024));
    await lookup.refresh(botId);
    expect(ask("foyer glare")).toContain(banner.picked);
  });

  const AT = new Date(2026, 10, 2, 12).getTime();
  const card = (key: string, picked: string, day: number, second = 0) => ({ kind: "pick" as const, key, picked, said: "", at: AT + day * 86_400_000 + second * 1_000 });
  const van = card("Van for the fair", "Rent the white van", 0);
  const train = card("Fair transport", "Regional train", 1);
  const nightOf = (text: string, ends: [string, string][]) => {
    const all = currentPicks(text);
    const of = (key: string) => all.find((entry) => entry.key === key)!;
    return renderResting([{ runId: "n-choices", at: AT + 20 * 86_400_000, lines: all.map((entry) => {
      const olds = ends.filter(([, later]) => later === entry.key).map(([old]) => `${of(old).id} #${cardMark(of(old))}`);
      return { kind: "pick", id: entry.id, text: `${entry.key}: ${entry.picked}`, why: "go-ahead", back: false, mark: pickMark(entry), about: `${entry.key} topic`, keys: [`${entry.picked.split(" ").at(-1)} harness`], ...(olds.length ? { ends: olds } : {}) };
    }) }]);
  };
  const searches = async (text: string, list: string) => {
    const { ask, botId, lookup } = await fixture([banner]);
    writeFileSync(join(workspaceDir(botId), "memory", PICKS_FILE), text);
    writeFileSync(join(workspaceDir(botId), "memory", RESTING_FILE), list);
    await lookup.refresh(botId);
    return ask;
  };

  it.each(["what about the van for the fair?", "van harness", "fair transport topic", "is the regional train booked?", "train harness", "how do we use the cargo bike?"])("brings the newest of three answers when the middle one was answered anew: %s", async (query) => {
    const before = applyPicks("", [van, train])!.text;
    const text = applyPicks(before, [card("Fair transport", "Cargo bike", 9)])!.text;
    const rows = (await searches(text, nightOf(before, [[van.key, train.key]])))(query).split("\n");
    expect(rows[1]).toContain("Cargo bike");
    expect(rows.join()).not.toContain("Regional train");
  });

  it.each([0, 1])("hides only what is older than an answer held back (%i)", async (last) => {
    const secret = card("Transport plan", "Use the <blue> van", last ? 9 : -9);
    const text = applyPicks("", [van, train, secret])!.text;
    const list = nightOf(text, [[van.key, train.key], last ? [train.key, secret.key] : [secret.key, van.key]]);
    const answer = (await searches(text, list))("van harness");
    if (last) expect(answer).toBe("");
    else expect(answer.split("\n")[1]).toContain("Regional train");
  });

  it("finds the answer that ended one after two PCs answered in the same minute", async () => {
    const mine = applyPicks("", [van, { ...train, at: train.at + 5_000 }])!.text;
    const text = mergeTimelines(mine, applyPicks("", [van, card("Cat food", "Salmon pate", 1, 1)])!.text)!;
    expect(currentPicks(text).find(({ key }) => key === train.key)!.id).toMatch(/\(2\)$/);
    const changed = applyPicks(text, [{ kind: "tweak", key: train.key, said: "The early one", at: AT + 9 * 86_400_000 }])!.text;
    for (const now of [text, changed]) {
      const answer = (await searches(now, nightOf(mine, [[van.key, train.key]])))("van harness");
      expect(answer.split("\n")[1]).toContain("Regional train");
      expect(answer).not.toContain("Salmon");
    }
  });

  it("answers from the index before while a night's new one is made, also on a new day", async () => {
    let now = AT + 21 * 86_400_000;
    const { botId } = await fixture([banner, tickets]);
    const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined, clock: () => 0, now: () => now });
    await lookup.refresh(botId);
    now += 86_400_000;
    writeFileSync(join(workspaceDir(botId), "memory", RESTING_FILE), renderResting([]));
    const made = lookup.refresh(botId);
    expect(lookup.ready(botId)).toBeUndefined();
    expect(lookup.take(botId, "t", "c", "foyer glare", "").join()).toContain(banner.picked);
    await made;
    void lookup.refresh(botId, true);
    let night = false;
    const after = lookup.refresh(botId).then(() => { night = true; });
    await lookup.ready(botId);
    expect(night).toBe(false);
    await after;
    expect(readFileSync(new URL("./index.ts", import.meta.url), "utf8")).toMatch(/changed: \(botId, night = false\) => \{\s*broadcast\(\{ kind: "memory\.changed", botId \}\);\s*void memoryLookup\.refresh\(botId, !night\);/);
  });
});
