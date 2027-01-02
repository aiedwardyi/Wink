import * as fs from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptFacts, appendNotes, parseFacts } from "./memory-pass.ts";
import { date, pathOf, rig, topic } from "./testing/memory-long-file.ts";
import { REPLACED_FILE } from "./workspace.ts";

const SEOUL = "- Lives in Seoul (noted 2026-10-01)";
const BUSAN = "- Lives in Busan (noted 2026-12-22)";
const MOVED = "- Lives in Seoul (noted 2026-10-01, replaced 2026-12-22 by: Lives in Busan)";
const TEA = "- Drinks green tea every morning (noted 2026-10-01)";
const read = (path: string) => (fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "");
const count = (text: string, part: string) => text.split(part).length - 1;

describe("a note leaves for the words that outdate it", () => {
  let runs = 0;
  let pc: ReturnType<typeof rig>;
  let id: string;
  const open = (...rows: string[]) => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    id = `outdated-${runs++}`;
    pc = rig(id);
    fs.writeFileSync(pathOf(id), ["# Memory", ...rows, ""].join("\n"));
  };
  const memory = () => read(pathOf(id));
  const beside = () => read(topic(id));
  const history = () => read(topic(id, REPLACED_FILE));
  const facts = (...list: Array<[said: string, fact: string, replaces?: string]>) => {
    for (const [said] of list) pc.add(said);
    pc.responder(async () => JSON.stringify(list.map(([quote, fact, replaces]) => ({ quote, fact, replaces }))));
    return pc.flush();
  };
  afterEach(() => {
    pc?.end();
    vi.restoreAllMocks();
  });

  it.each([
    ["both can be true", () => "yes"],
    ["the answer is no clear no", () => "maybe"],
    ["the second look fails", () => { throw new Error("offline"); }],
  ])("keeps both when %s", async (_case, verdict) => {
    open(TEA);
    pc.judge(verdict);
    await facts(["I take my green tea with oat milk now", "Takes green tea with oat milk", TEA]);
    expect(memory()).toContain(TEA);
    expect(memory()).toContain("- Takes green tea with oat milk (noted 2026-12-22)");
    expect(history()).toBe("");
  });

  it("asks once for all corrections of a save, and not at all without one", async () => {
    open(SEOUL, TEA);
    const pairs: string[] = [];
    pc.judge((pair) => { pairs.push(pair); return pair.includes("Seoul") ? "no" : "yes"; });
    await facts(["I have a dog", "Has a dog"]);
    expect(pairs).toEqual([]);
    await facts(["I moved to Busan", "Lives in Busan", SEOUL], ["green tea with oat milk is great", "Likes oat milk in green tea", TEA]);
    expect(pairs).toHaveLength(2);
    expect(memory()).not.toContain("Seoul");
    expect(memory()).toContain(TEA);
  });

  it("leaves every named line in place without a second look", () => {
    const notes = `# Memory\n${SEOUL}\n${TEA}\n`;
    for (const replaces of [SEOUL, TEA]) {
      const kept = acceptFacts([{ fact: "Has a flat in Busan", quote: "I have a flat in Busan", replaces }], "I have a flat in Busan", notes);
      expect(appendNotes(notes, kept, date)).toContain(replaces);
    }
  });

  it("writes no history for a line edited by hand in between", async () => {
    open(SEOUL);
    await pc.say("I moved to Busan", SEOUL, () => fs.writeFileSync(pathOf(id), "# Memory\n- Lives in Seoul, by the river\n"));
    expect(history()).toBe("");
  });

  it("writes no history for a save held back and then switched off", async () => {
    open(SEOUL);
    await pc.say("I moved to Busan", SEOUL, () => fs.appendFileSync(pathOf(id), "- Has a cat\n"));
    expect(memory()).toContain(SEOUL);
    pc.switchTo(false);
    expect(history()).toBe("");
    pc.switchTo(true);
    await pc.flush();
    expect(history()).toBe("");
  });

  it.each([false, true])("keeps the old words when it stops between the save and its history (restart %s)", async (restart) => {
    open(SEOUL);
    fs.mkdirSync(topic(id, REPLACED_FILE), { recursive: true });
    await facts(["I moved to Busan", "Lives in Busan", SEOUL]);
    fs.rmdirSync(topic(id, REPLACED_FILE));
    if (restart) pc.restart();
    await pc.flush();
    await pc.flush();
    expect(memory()).toBe(`# Memory\n${BUSAN}\n`);
    expect(count(history(), MOVED)).toBe(1);
  });

  it("tells one change once in files with Windows line ends", async () => {
    open();
    fs.writeFileSync(pathOf(id), `# Memory\r\n${SEOUL}\r\n- Has a cat\r\n`);
    fs.mkdirSync(join(topic(id), ".."), { recursive: true });
    fs.writeFileSync(topic(id), `${SEOUL}\r\n`);
    await facts(["I moved to Busan", "Lives in Busan", SEOUL]);
    expect(memory()).toBe(`# Memory\r\n${BUSAN}\r\n- Has a cat\r\n`);
    expect(count(history(), "Lives in Seoul")).toBe(1);
  });

  it("tells a change made again the same day again", async () => {
    open(SEOUL);
    await facts(["I moved to Busan", "Lives in Busan", SEOUL]);
    await facts(["I moved back to Seoul", "Lives in Seoul", BUSAN]);
    await facts(["I moved to Busan after all", "Lives in Busan", "- Lives in Seoul (noted 2026-12-22)"]);
    await facts(["I moved back to Seoul again", "Lives in Seoul", BUSAN]);
    expect(count(history(), "- Lives in Busan (noted 2026-12-22, replaced 2026-12-22 by: Lives in Seoul)")).toBe(2);
  });

  it("takes an unheaded copy of another day in the overflow file along", async () => {
    open("", "## Personal", SEOUL);
    fs.mkdirSync(join(topic(id), ".."), { recursive: true });
    fs.writeFileSync(topic(id), "- Has a cat (noted 2026-09-01)\n- Lives in Seoul (noted 2026-09-01)\n");
    await facts(["I moved to Busan", "Lives in Busan", SEOUL]);
    expect(memory() + beside()).not.toContain("Seoul");
    expect(beside()).toContain("Has a cat");
    expect(count(history(), "Lives in Seoul")).toBe(2);
  });

  it("leaves a copy in the overflow file under another heading when its own heading is missing there", async () => {
    const userRow = "- Allergic to peanuts (noted 2026-10-01)";
    const partnerRow = "- Allergic to peanuts (noted 2026-11-01)";
    open("", "## User", userRow);
    fs.mkdirSync(join(topic(id), ".."), { recursive: true });
    fs.writeFileSync(topic(id), `## Partner\n${partnerRow}\n`);
    await facts(["I outgrew my peanut allergy", "Outgrew peanut allergy", userRow]);
    expect(memory()).not.toContain(userRow);
    expect(beside()).toContain(partnerRow);
    expect(count(history(), "Allergic to peanuts")).toBe(1);
  });

  it("leaves an overflow note that differs only by signs like C++ vs C#", async () => {
    const cpp = "- Uses C++ (noted 2026-10-01)";
    const csharp = "- Uses C# (noted 2026-10-05)";
    const oldCpp = "- Uses C++ (noted 2026-09-01)";
    open(cpp);
    fs.mkdirSync(join(topic(id), ".."), { recursive: true });
    fs.writeFileSync(topic(id), `${csharp}\n${oldCpp}\n`);
    await facts(["I switched to Rust from C++", "Uses Rust", cpp]);
    expect(memory()).not.toContain(cpp);
    expect(beside()).toContain(csharp);
    expect(beside()).not.toContain(oldCpp);
  });

  it.each([
    ["Prefers dark mode", "이제 라이트 모드로 바꿨어", "라이트 모드 사용"],
    ["Prefers light theme", "Dark mode is much easier on my eyes now", "Finds dark mode easier on the eyes"],
    ["Hates dark mode", "요즘은 다크 모드만 써", "다크 모드 사용"],
  ])("lets a taste go for its opposite: %s", async (taste, said, fact) => {
    const row = `- ${taste} (noted 2026-10-01)`;
    open(row);
    await facts([said, fact, row]);
    expect(memory()).toBe(`# Memory\n- ${fact} (noted 2026-12-22)\n`);
  });

  it("keeps a rule another subject was said to outdate", async () => {
    const rule = "- Never send emails before 9 (noted 2026-10-01)";
    open(rule);
    await facts(["Dark mode is much easier on my eyes now", "Finds dark mode easier on the eyes", rule]);
    expect(memory()).toContain(rule);
  });

  it.each([
    ["the same old line", SEOUL],
    ["the words before it", "- Lives in Busan (noted 2026-12-22)"],
  ])("keeps only the last of two changes in one save, the second naming %s", async (_case, second) => {
    open(SEOUL);
    await facts(["I moved to Busan", "Lives in Busan", SEOUL], ["no, we took the flat in Jeju", "Lives in Jeju", second]);
    expect(memory()).toBe("# Memory\n- Lives in Jeju (noted 2026-12-22)\n");
    expect(history()).toContain("- Lives in Seoul (noted 2026-10-01, replaced 2026-12-22 by: Lives in Jeju)");
    expect(count(history(), "Lives in Seoul")).toBe(1);
  });

  it("keeps two new notes of one save that are both true", async () => {
    open(SEOUL);
    pc.judge((pair) => (pair.includes("Seoul") ? "no" : "yes"));
    await facts(["I moved to Busan", "Lives in Busan", SEOUL], ["I work in Ulsan", "Works in Ulsan", SEOUL]);
    expect(memory()).toBe(`# Memory\n${BUSAN}\n- Works in Ulsan (noted 2026-12-22)\n`);
  });

  it.each([
    ["the retracted note", "Lives in Tokyo"],
    ["the old note", SEOUL],
  ])("keeps the old note when a change is retracted in the same batch, naming %s", async (_case, second) => {
    open(SEOUL);
    pc.judge((pair) => (pair.includes("Seoul") && pair.includes("Visits Tokyo") ? "yes" : "no"));
    await facts(
      ["I moved to Tokyo", "Lives in Tokyo", SEOUL],
      ["Wait, I only visit Tokyo every month for work", "Visits Tokyo every month for work", second],
    );
    expect(memory()).toContain(SEOUL);
    expect(memory()).toContain("- Visits Tokyo every month for work (noted 2026-12-22)");
    expect(memory()).not.toContain("Lives in Tokyo");
    expect(history()).toBe("");
  });

  it.each([
    ["in MEMORY.md", ["- Lives in Busan (noted 2026-05-01)", SEOUL], ""],
    ["in the overflow file", [SEOUL], "- Lives in Busan (noted 2026-05-01)\n"],
    ["beside the old words in the overflow file", ["- Has a cat"], `- Lives in Busan (noted 2026-05-01)\n${SEOUL}\n`],
    ["in MEMORY.md, the old words in the overflow file", ["- Lives in Busan (noted 2026-05-01)"], `${SEOUL}\n`],
  ])("says new words once that stood there already, %s", async (_case, rows, side) => {
    open(...rows);
    fs.mkdirSync(join(topic(id), ".."), { recursive: true });
    if (side) fs.writeFileSync(topic(id), side);
    await facts(["I moved back to Busan", "Lives in Busan", SEOUL]);
    expect(memory() + beside()).not.toContain("Seoul");
    expect(count(memory() + beside(), "Lives in Busan")).toBe(1);
  });

  it.each([
    [
      "cross-language rule",
      "- Always reply in English (noted 2026-08-30)",
      "앞으로는 영어 말고 한국어로 답해줘.",
      { kind: "tweak", key: "reply language", fact: "Reply in Korean from now on, not English" },
      "Reply in Korean from now on, not English",
    ],
    [
      "habit",
      "- Husband Marcus walks the beagle in the mornings (noted 2026-08-01)",
      "Marcus's shift changed, so I'm the one walking the beagle every morning now.",
      { kind: "tweak", key: "Beagle walks", fact: "I walk the beagle every morning now" },
      "I walk the beagle every morning now",
    ],
    [
      "summary rule",
      "- Always write summaries in numbered lists (noted 2026-08-29)",
      "Forget the numbered lists for summaries-give me short plain paragraphs from now on.",
      { kind: "tweak", key: "summaries", fact: "Use short plain paragraphs instead of numbered lists" },
      "short plain paragraphs",
    ],
  ])("saves a tweak that replaces a plain note (%s) and retires the old line", async (_case, oldRow, userLine, entry, saved) => {
    open(oldRow);
    pc.add(userLine);
    pc.responder(async () => JSON.stringify([{ ...entry, quote: userLine, replaces: oldRow }]));
    await pc.flush();
    expect(memory()).not.toContain(oldRow);
    expect(memory()).toContain(saved);
    expect(history()).toContain(oldRow.slice(0, -1));
  });

  it("keeps the old note when a tweak targeting it gets yes on the second look, and still drops a stray tweak", async () => {
    const oldRow = "- Always write summaries in numbered lists (noted 2026-08-29)";
    open(oldRow);
    pc.judge(() => "yes");
    const line1 = "Keep executive summaries under three bullets.";
    const line2 = "Make the header smaller.";
    pc.add(line1);
    pc.add(line2);
    pc.responder(async () => JSON.stringify([
      { kind: "tweak", key: "summaries", fact: "Executive summaries under three bullets", quote: line1, replaces: oldRow },
      { kind: "tweak", key: "header", fact: "Make the header smaller", quote: line2 },
    ]));
    await pc.flush();
    expect(memory()).toContain(oldRow);
    expect(memory()).toContain("Executive summaries under three bullets");
    expect(memory()).not.toContain("Make the header smaller");
    expect(history()).toBe("");
  });

  it.each([
    [
      "tool switch",
      "- 원고 정리에 노션을 사용함 (noted 2026-08-22)",
      "노션 다 접고 이제 옵시디언으로만 원고 정리해.",
      { kind: "decision", key: "원고 정리", fact: "옵시디언으로만", over: "노션" },
    ],
    [
      "rule flip",
      "- 보고서에 표를 쓰지 말라고 함 (noted 2026-09-01)",
      "이제 보고서에 표 넣어도 괜찮아, 오히려 표가 보기 편하더라.",
      { kind: "decision", key: "보고서 표", fact: "표 넣어도 괜찮아, 오히려 표가 보기 편하더라" },
    ],
    [
      "schedule move",
      "- 매주 화요일 저녁에 필라테스를 함 (noted 2026-07-12)",
      "필라테스 수업을 매주 화요일에서 목요일 저녁으로 아예 옮겼어.",
      { kind: "decision", key: "필라테스 수업 일정", fact: "목요일 저녁" },
    ],
  ])("retires a plain note when a decision outdates it (%s)", async (_case, oldRow, userLine, entry) => {
    open(oldRow);
    const msg = pc.add(userLine);
    pc.responder(async () => JSON.stringify([{ ...entry, quote: userLine, message_id: msg.id, replaces: oldRow }]));
    await pc.flush();
    expect(memory()).not.toContain(oldRow);
    expect(read(topic(id, "decisions.md"))).toContain(entry.fact);
  });

  it("keeps a plain note when a decision naming it gets yes on the second look", async () => {
    const oldRow = "- 원고 정리에 노션을 사용함 (noted 2026-08-22)";
    const userLine = "단편 원고 정리만 옵시디언으로 해볼게.";
    open(oldRow);
    pc.judge(() => "yes");
    const msg = pc.add(userLine);
    pc.responder(async () => JSON.stringify([{ kind: "decision", key: "원고 정리", fact: "단편 원고는 옵시디언", quote: userLine, message_id: msg.id, replaces: oldRow }]));
    await pc.flush();
    expect(memory()).toContain(oldRow);
  });

  it("keeps the key on a fact so a bare value reads on its own", async () => {
    const parsed = parseFacts(JSON.stringify([
      { kind: "fact", key: "Rent", fact: "$2,600", quote: "my rent is $2,600 now" },
      { kind: "fact", key: "Grocery list app", fact: "AnyList", quote: "switched grocery list to AnyList" },
      { kind: "fact", key: "월 원두 발주 예산", fact: "180만원", quote: "월 원두 발주 예산을 180만원으로 올렸어" },
      { kind: "fact", key: "Lives", fact: "Lives in Denver", quote: "I live in Denver now" },
    ]));
    expect(parsed?.map(({ fact }) => fact)).toEqual([
      "Rent: $2,600",
      "Grocery list app: AnyList",
      "월 원두 발주 예산: 180만원",
      "Lives in Denver",
    ]);
    const oldRow = "- Monthly flower wholesale budget is $1,800 (noted 2026-08-10)";
    const userLine = "Our shop grew, so my monthly flower wholesale budget is $2,600 now.";
    open(oldRow);
    pc.add(userLine);
    pc.responder(async () => JSON.stringify([{ kind: "fact", key: "Monthly flower wholesale budget", fact: "$2,600", quote: userLine, replaces: oldRow }]));
    await pc.flush();
    expect(memory()).toContain("- Monthly flower wholesale budget: $2,600 (noted 2026-12-22)");
    expect(memory()).not.toContain(oldRow);
  });

  it("keeps only the last of three chained changes in one save", async () => {
    const tea = "- Morning drink is tea (noted 2026-10-01)";
    open(tea);
    await facts(
      ["I switched to coffee in the morning", "Morning drink is coffee", tea],
      ["Then I switched to matcha in the morning", "Morning drink is matcha", "Morning drink is coffee"],
      ["Finally I switched to cocoa in the morning", "Morning drink is cocoa", "Morning drink is matcha"],
    );
    expect(memory()).toBe("# Memory\n- Morning drink is cocoa (noted 2026-12-22)\n");
    expect(history()).toContain("- Morning drink is tea (noted 2026-10-01, replaced 2026-12-22 by: Morning drink is cocoa)");
    expect(count(history(), "Morning drink is tea")).toBe(1);
  });

  it("replaces 25 notes in one save on a 200 KB MEMORY.md and logs every old row once", async () => {
    const rows = Array.from({ length: 3850 }, (_, i) => `- Item ${String(i).padStart(4, "0")} oldval${i} preference (noted 2026-08-01)`);
    open(...rows);
    const targets = rows.filter((_, i) => i % 150 === 10).slice(0, 25);
    const list: Array<[string, string, string]> = targets.map((oldRow, i) => [
      `Item ${String(10 + i * 150).padStart(4, "0")} is newval${i}`,
      `Item ${String(10 + i * 150).padStart(4, "0")} newval${i} preference`,
      oldRow,
    ]);
    await facts(...list);
    for (const [, next, oldRow] of list) {
      expect(memory()).not.toContain(oldRow);
      expect(beside()).toContain(next);
      expect(count(history(), oldRow.slice(0, -1))).toBe(1);
    }
  });

  it("keeps every step in history when its file is held read-only across two turns", async () => {
    const tea = "- Drinks tea (noted 2026-08-01)";
    open(tea);
    const histPath = topic(id, REPLACED_FILE);
    fs.mkdirSync(join(histPath, ".."), { recursive: true });
    fs.writeFileSync(histPath, "# Replaced notes\n\n");
    fs.chmodSync(histPath, 0o444);
    try {
      await facts(["I drink coffee now", "Drinks coffee", tea]);
      await facts(["Actually I drink matcha now", "Drinks matcha", "- Drinks coffee (noted 2026-12-22)"]);
      expect(memory()).toContain("Drinks matcha");
      fs.chmodSync(histPath, 0o600);
      pc.restart();
      await pc.flush();
      expect(history()).toContain("- Drinks tea (noted 2026-08-01, replaced 2026-12-22 by: Drinks coffee)");
      expect(history()).toContain("- Drinks coffee (noted 2026-12-22, replaced 2026-12-22 by: Drinks matcha)");
    } finally {
      try { fs.chmodSync(histPath, 0o600); } catch {}
    }
  });

  it("writes no bogus history when a failed replacement shares a prefix with another line", async () => {
    const rust = "- Uses Rust (noted 2026-08-08)";
    const other = "- Uses Go for small CLI helpers (noted 2026-08-08)";
    open(rust, other);
    await pc.say("Uses Go", rust, () => fs.appendFileSync(pathOf(id), "- Extra line (noted 2026-12-01)\n"));
    expect(memory()).toContain(rust);
    expect(history()).toBe("");
    fs.writeFileSync(pathOf(id), `# Memory\n${other}\n- Extra line (noted 2026-12-01)\n`);
    pc.restart();
    pc.responder(async () => "[]");
    await pc.flush();
    expect(history()).toBe("");
  });
});
