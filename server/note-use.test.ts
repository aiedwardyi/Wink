import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import { chatRows, dayText, loadedItems, parseUse, usePrompt, type ChatRow } from "./note-use.ts";

const TODAY = "2026-11-26";
const pick = (at: string, key: string, picked: string, more = "") => `## ${at} | ${key} | current\n- Picked: ${picked}\n${more}`;
const DECISIONS = [
  "# Decision timeline\n",
  "## 2026-11-02 09:00 | Page colour | replaced by 2026-11-05 09:00\n- Picked: ~~Red~~\n",
  pick("2026-11-05 09:00", "Page colour", "Green", '- Tweak 2026-11-09 10:00: "a bit darker"\n'),
  pick("2026-11-06 09:00", "Garden page", "Finish the garden page", "- Kind: goal\n"),
  pick("2026-11-07 09:00", "Badge", "Leave it out"),
  pick("2026-11-08 09:00", "Reports", "Go out as PDF"),
  pick("2026-11-09 09:00", "Blue folder", "Sorted on 11-12"),
].join("\n");
const items = loadedItems(DECISIONS);
const find = (word: string) => items.find(({ text }) => text.includes(word))!;

describe("what loads", () => {
  it("lists the current choices with the day they were last written, goals and replaced choices left out", () => {
    expect(items.map(({ text, day, stays }) => [text, day, stays])).toEqual([
      ["Blue folder: Sorted on 11-12", "2026-11-09", false],
      ["Reports: Go out as PDF", "2026-11-08", false],
      ["Badge: Leave it out", "2026-11-07", true],
      ["Page colour: Green", "2026-11-09", false],
    ]);
  });
});

describe("the day's text", () => {
  const table = () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE messages (thread_id TEXT, id TEXT, at INTEGER, role TEXT, kind TEXT, text TEXT, json TEXT)");
    const add = (at: number, role: string, kind: string, text: string | null, more: object = {}, thread = "one") =>
      db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(thread, String(at), at, role, kind, text, JSON.stringify(more));
    return { db, add };
  };

  it("takes the typed words, the cards and each turn's last reply, from the asked chats and times only", () => {
    const { db, add } = table();
    add(1, "user", "text", "too early");
    add(10, "user", "text", "which colour?\n```\npasted code\n```");
    add(11, "bot", "activity", "Read");
    add(12, "bot", "text", "Looking.", { replyTurnId: "a" });
    add(13, "bot", "text", "Green.", { replyTurnId: "a" });
    add(14, "bot", "options", null, { card: { title: "Which one?", options: [{ label: "Red" }, "Green"] } });
    add(15, "user", "text", "ping", { from: { name: "Helper" } });
    add(16, "user", "text", "elsewhere", {}, "two");
    expect(chatRows(db, ["one"], 10, 20)).toEqual([
      { at: 10, who: "user", text: expect.stringMatching(/^which colour\?\s*$/) },
      { at: 13, who: "bot", text: "Green." },
      { at: 14, who: "bot", text: "asks: Which one? [Red | Green]" },
      { at: 15, who: "other", text: "ping" },
    ]);
  });

  it.each([
    ["a bot's question", { title: "Your bot has a question", subtitle: "Which ink for the card?", options: ["Red", "Green"], askUser: true, staysOpen: true }, "asks: Which ink for the card? [Red | Green]"],
    ["an engine's question", { title: "Question", subtitle: "Which paper?", options: ["Cream"], requestId: "r1" }, "asks: Which paper? [Cream]"],
    ["a question without words of its own", { title: "Your bot has a question", subtitle: " ", options: ["Yes"], askUser: true }, "asks: Your bot has a question [Yes]"],
  ])("reads what %s asked, not its heading", (_, card, text) => {
    const { db, add } = table();
    add(10, "bot", "options", null, { card });
    expect(chatRows(db, ["one"], 10, 20)).toEqual([{ at: 10, who: "bot", text }]);
  });

  it("keeps both ends of a long typed request within the same budget", async () => {
    const text = await dayText([{ at: 0, who: "user", text: `Review the card. ${"sample ".repeat(300)}Use Orchid ink` }]);
    expect(text).toContain("Review the card.");
    expect(text).toMatch(/Use Orchid ink$/);
    expect(text.split("U: ")[1]!.length).toBeLessThanOrEqual(1_501);
  });

  it.each([["user", 1_500], ["bot", 700]] as const)("keeps both ends of a %s row without exposing a secret at either cut", async (who, max) => {
    const start = "Start ".padEnd(2 * max - 7) + "sk-edgevalue1234567890";
    const end = "sk-987654321suffix".padEnd(2 * max + 6) + " End";
    const text = await dayText([{ at: 0, who, text: start + " middle ".repeat(max) + end }]);
    expect(text).toContain("Start");
    expect(text).toContain("End");
    expect(text).not.toMatch(/sk-edge|suffix/);
  });

  it("keeps unspaced words and masks a value whose label fell in the middle", async () => {
    const text = await dayText([
      { at: 0, who: "bot", text: "시작" + "가".repeat(4_000) + "끝" },
      { at: 1, who: "bot", text: "intro ".repeat(600) + "password:" + " Blue4Tide".padEnd(1_396) + " End" },
    ]);
    expect(text).toContain("시작");
    expect(text).toContain("끝");
    expect(text).not.toContain("Blue4Tide");
    expect(text).toContain("End");
  });

  it("lets other work run before a heavy day finishes", async () => {
    const rows = Array.from({ length: 800 }, (_, at): ChatRow => ({ at, who: "bot", text: "Harbor map legend. ".repeat(640) + "Keep the pier" }));
    let yielded = false;
    const turn = setImmediate().then(() => { yielded = true; });
    const text = await dayText(rows);
    expect(yielded).toBe(true);
    expect(text).toContain("Keep the pier");
    await turn;
  });

  it("masks a key and shortens the replies of a very long day before the typed words", async () => {
    const key = ["sk", "a1".repeat(12)].join("-");
    const rows: ChatRow[] = [{ at: 0, who: "user", text: `use ${key} ${"typed ".repeat(100)}` }, ...Array.from({ length: 900 }, (_, at): ChatRow => ({ at, who: "bot", text: "reply ".repeat(200) }))];
    const text = await dayText(rows);
    expect(text).not.toContain(key);
    expect(text).toContain("typed ".repeat(99));
    expect(text.length).toBeLessThanOrEqual(240_000);
    expect(text.split("\n")).toHaveLength(901);
  });
});

describe("the answer", () => {
  const fresh = new Set([find("PDF"), find("Green")]);
  const at = (word: string) => items.indexOf(find(word)) + 1;
  const read = (answer: unknown) => parseUse(typeof answer === "string" ? answer : JSON.stringify(answer), items, fresh);
  const good = { used: [at("PDF")], broken: [at("Badge"), at("PDF")], replaced: [at("folder")], harm: { [at("PDF")]: 1, [at("Green")]: 2 }, once: [at("Green")], keep: [] };

  it("marks only the lines that need a label", () => {
    const prompt = usePrompt(items, fresh, TODAY, "09:00 U: hello");
    expect(prompt).toContain(`${at("PDF")}* C Reports: Go out as PDF`);
    expect(prompt).toContain(`${at("Badge")} C Badge: Leave it out`);
    expect(prompt).toContain(`${at("Green")}* C Page colour: Green + a bit darker`);
    expect(usePrompt(items, new Set(), TODAY, "")).not.toContain('"harm"');
  });

  it("distinguishes lasting wishes from finished choices when asking for labels", () => {
    const prompt = usePrompt(items, fresh, TODAY, "");
    expect(prompt).toContain("a lasting rule, permission, ban, who does what, a spending rule, a product default");
    expect(prompt).toContain("look, read or behave");
    expect(prompt).toContain("A finished go-ahead, a one-time question or a single look already picked and built");
    expect(prompt).toContain("rate only the harm of forgetting it later");
    expect(prompt).toContain("give a finished choice harm 0 or 1 and no keep");
    expect(usePrompt(items, new Set(), TODAY, "")).not.toContain("a lasting rule");
  });

  it("counts used and broken once each as needed, and labels only what was asked", () => {
    const use = read(`Here it is: ${JSON.stringify({ ...good, harm: { ...good.harm, [at("Badge")]: 0 } })}`)!;
    expect(use.needed).toEqual([find("PDF"), find("Badge")]);
    expect(use.replaced).toEqual([find("folder")]);
    expect([...use.labels]).toEqual([[find("PDF"), { harm: 1, once: false, keep: false }], [find("Green"), { harm: 2, once: true, keep: false }]]);
  });

  it("leaves a line without a label when the answer skipped it", () => {
    expect(read({ ...good, harm: { [at("PDF")]: 1 } })!.labels.has(find("Green"))).toBe(false);
  });

  it("is refused when it calls most of a long list needed, yet a short list may all be", () => {
    const lines = (count: number) => loadedItems(Array.from({ length: count }, (_, at) => pick(`2026-11-01 09:${10 + at}`, `Plant ${at}`, "Shade")).join("\n"));
    const all = (list: typeof items) => JSON.stringify({ used: list.map((_, at) => at + 1), broken: [], replaced: [] });
    expect(parseUse(all(lines(40)), lines(40), new Set())).toBeNull();
    expect(parseUse(all(lines(5)), lines(5), new Set())!.needed).toHaveLength(5);
    expect(parseUse(all(lines(24)), lines(24), new Set(), 32)!.needed).toHaveLength(24);
    expect(parseUse(all(lines(24)), lines(24), new Set(), 31)).toBeNull();
    expect(parseUse(all(lines(25)), lines(24), new Set(), 32)).toBeNull();
  });

  it.each([
    ["cut off", JSON.stringify(good).slice(0, -8)],
    ["no JSON", "I could not find any."],
    ["a number no line has", { ...good, used: [items.length + 1] }],
    ["a harm over 3", { ...good, harm: { [at("PDF")]: 4 } }],
    ["words for numbers", { ...good, used: ["PDF"] }],
    ["a missing list", { ...good, broken: undefined }],
    ["no labels at all", { ...good, harm: {} }],
  ])("is refused whole when it is torn or odd: %s", (_, answer) => {
    expect(read(answer)).toBeNull();
  });
});
