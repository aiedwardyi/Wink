import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import { chatRows, dayText, loadedItems, parseUse, usePrompt, type ChatRow } from "./note-use.ts";

const TODAY = "2026-11-26";
const MEMORY = [
  "# Memory",
  "",
  "- Reports go out as PDF (noted 2026-11-10)",
  "- Never post on a Sunday",
  "- Read memory/garden.md before garden work",
  "- Before a new order, grep orders-*.progress.md",
  "- The blue folder was sorted on 11-12",
  "- Trip list:",
  "  - tent and lamp",
  "",
].join("\n");
const DECISIONS = [
  "# Decision timeline", "",
  "## 2026-11-02 09:00 | Page colour | replaced by 2026-11-05 09:00", "- Picked: ~~Red~~", "",
  "## 2026-11-05 09:00 | Page colour | current", "- Picked: Green", '- Tweak 2026-11-09 10:00: "a bit darker"', "",
  "## 2026-11-06 09:00 | Garden page | current", "- Picked: Finish the garden page", "- Kind: goal", "",
  "## 2026-11-07 09:00 | Badge | current", "- Picked: Leave it out", "",
  "## 2026-11-08 09:00 | Add a lamp icon? | current", "- Picked: No, not needed", "",
].join("\n");
const items = loadedItems(MEMORY, DECISIONS, TODAY);
const find = (word: string) => items.find(({ text }) => text.includes(word))!;

describe("what loads", () => {
  it("lists note lines and current choices with the day they were written, goals and replaced choices left out", () => {
    expect(items.map(({ text, day }) => [text, day])).toEqual([
      ["- Reports go out as PDF (noted 2026-11-10)", "2026-11-10"],
      ["- Never post on a Sunday", undefined],
      ["- Read memory/garden.md before garden work", undefined],
      ["- Before a new order, grep orders-*.progress.md", undefined],
      ["- The blue folder was sorted on 11-12", "2026-11-12"],
      ["- Trip list:", undefined],
      ["Add a lamp icon?: No, not needed", "2026-11-08"],
      ["Badge: Leave it out", "2026-11-07"],
      ["Page colour: Green", "2026-11-09"],
    ]);
  });

  it("marks what always stays: a never or leave-it-out rule, an answer that says no, a line that names a file to read, a line with more under it", () => {
    expect(items.filter(({ stays }) => stays).map(({ text }) => text)).toEqual([
      "- Never post on a Sunday", "- Read memory/garden.md before garden work", "- Before a new order, grep orders-*.progress.md", "- Trip list:", "Add a lamp icon?: No, not needed", "Badge: Leave it out",
    ]);
  });

  it("keeps permissions and limits on future work even on a small label", () => {
    const rules = ["Permission to edit", "No paid plans", "Exclude the shed", "Stop sending reminders", "Not only the owner", "Shouldn't use foil", "Should not call"];
    const picks = rules.map((rule, i) => `## 2026-11-01 09:0${i} | Plan | current\n- Picked: ${rule}\n`).join("\n");
    expect(loadedItems("", picks, TODAY).filter(({ stays }) => stays)).toHaveLength(rules.length);
    expect(loadedItems("- Stop here\n- A paid plan\n- Send once", "", TODAY).some(({ stays }) => stays)).toBe(false);
  });

  it("keeps wording choices and conditions on an answer without pinning a one-time edit", () => {
    const picks = [
      ["Invitation wording", "Use plain language"],
      ["Desk lamp", "Keep it dim while the baby sleeps"],
      ["Permission for the edit?", "Fix this wording once"],
    ].map(([key, value], i) => `## 2026-11-01 09:0${i} | ${key} | current\n- Picked: ${value}\n`).join("\n");
    expect(loadedItems("", picks, TODAY).map(({ stays }) => stays)).toEqual([false, true, true]);
  });

  it("puts a day with no year in the year it last came round", () => {
    expect(loadedItems("- Moved the desk on 12-20\n", "", "2027-01-05")[0]!.day).toBe("2026-12-20");
    expect(loadedItems("- Moved the desk on 01-04\n", "", "2027-01-05")[0]!.day).toBe("2027-01-04");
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
  const good = { used: [at("PDF")], broken: [at("Sunday"), at("PDF")], replaced: [at("folder")], harm: { [at("PDF")]: 1, [at("Green")]: 2 }, once: [at("Green")], keep: [] };

  it("marks only the lines that need a label", () => {
    const prompt = usePrompt(items, fresh, TODAY, "09:00 U: hello");
    expect(prompt).toContain(`${at("PDF")}* N - Reports go out as PDF`);
    expect(prompt).toContain(`${at("Sunday")} N - Never post`);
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
    const use = read(`Here it is: ${JSON.stringify({ ...good, harm: { ...good.harm, [at("Sunday")]: 0 } })}`)!;
    expect(use.needed).toEqual([find("PDF"), find("Sunday")]);
    expect(use.replaced).toEqual([find("folder")]);
    expect([...use.labels]).toEqual([[find("PDF"), { harm: 1, once: false, keep: false }], [find("Green"), { harm: 2, once: true, keep: false }]]);
  });

  it("leaves a line without a label when the answer skipped it", () => {
    expect(read({ ...good, harm: { [at("PDF")]: 1 } })!.labels.has(find("Green"))).toBe(false);
  });

  it("is refused when it calls most of a long list needed, yet a short list may all be", () => {
    const lines = (count: number) => loadedItems(Array.from({ length: count }, (_, at) => `- Plant ${at} likes shade`).join("\n"), "", TODAY);
    const all = (list: typeof items) => JSON.stringify({ used: list.map((_, at) => at + 1), broken: [], replaced: [] });
    expect(parseUse(all(lines(40)), lines(40), new Set())).toBeNull();
    expect(parseUse(all(lines(5)), lines(5), new Set())!.needed).toHaveLength(5);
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
