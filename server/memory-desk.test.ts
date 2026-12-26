import { describe, expect, it } from "vitest";

import { type BudgetWindow, datesIn, deskNotes, deskOf, notedRows, RECENT_MAX_BYTES, windowOf } from "./memory-desk.ts";
import { loadedMemory, MEMORY_LOAD_BYTES, MEMORY_LOAD_LINES, MEMORY_MAX_BYTES, MEMORY_MAX_LINES, ownerMemory } from "./workspace.ts";

const NOW = new Date(2026, 9, 15, 12).getTime();
const old = (count: number, from = 0) => Array.from({ length: count }, (_, i) => `- Visit ${from + i} (noted 2026-05-01)`);
const desk = (lines: string[], maxLines = MEMORY_MAX_LINES, maxBytes = MEMORY_MAX_BYTES) => deskOf(lines.join("\n"), maxLines, maxBytes, NOW);

describe("which notes load past the budget", () => {
  it("loads the top and the last lines as ever, and the notes of the last 30 days between them on top", () => {
    const lines = [...old(180), "- Uses pnpm (noted 2026-10-14)", ...old(100, 180), "- Likes tea (noted 2026-09-20)"];
    const { text, hidden } = desk(lines);
    expect(text.split("\n")).toEqual([...lines.slice(0, 150), "- Uses pnpm (noted 2026-10-14)", ...lines.slice(232)]);
    expect(hidden).toBe(81);
  });

  it("takes no line but the oldest of the last ones for a new note", () => {
    const lines = [...old(240), "- Likes tea (noted 2026-10-10)"];
    const before = desk(lines).text.split("\n");
    const after = desk([...lines, "- Uses pnpm (noted 2026-10-15)"]).text.split("\n");
    expect(after).toEqual([...before.slice(0, 150), ...before.slice(151), "- Uses pnpm (noted 2026-10-15)"]);
    expect(before[150]).toBe("- Visit 191 (noted 2026-05-01)");
  });

  it("gives the newest notes 12,000 bytes of their own, the newest days first, and takes nothing from the rest", () => {
    const fresh = Array.from({ length: 300 }, (_, i) => `- Call ${i} ${"about the gallery ".repeat(5)}(noted 2026-10-${String(1 + (i % 15)).padStart(2, "0")})`);
    const lines = [...old(150), ...fresh];
    const plain = deskOf(lines.join("\n"), MEMORY_MAX_LINES, MEMORY_MAX_BYTES, NOW, "", 0).at;
    const { at } = desk(lines);
    const added = [...at].filter((line) => !plain.has(line));
    expect([...plain].filter((line) => !at.has(line))).toEqual([]);
    const bytes = added.reduce((sum, line) => sum + Buffer.byteLength(lines[line]!) + 1, 0);
    expect(bytes).toBeLessThanOrEqual(RECENT_MAX_BYTES);
    expect(bytes).toBeGreaterThan(RECENT_MAX_BYTES - 200);
    const day = (line: number) => /noted (\S+)\)/.exec(lines[line]!)![1]!;
    const oldestAdded = added.map(day).sort()[0]!;
    expect(lines.flatMap((_, line) => (line >= 150 && !at.has(line) && day(line) > oldestAdded ? [line] : []))).toEqual([]);
  });

  it("loads the only new notes of a file full of rules, next to the rules at its top", () => {
    const rules = Array.from({ length: 230 }, (_, i) => `- Always ask before step ${i}`);
    const lines = ["## Rules", ...rules, "## Log", "- Entrance closed (noted 2026-10-14)", "- Visit postponed (noted 2026-10-15)"];
    expect(desk(lines).text.split("\n")).toEqual([...lines.slice(0, 150), ...lines.slice(184)]);
  });

  it("takes a note without a date for a new one only at the end of the file", () => {
    const plain = Array.from({ length: 250 }, (_, i) => `- Note ${i}`);
    expect(desk(plain).text.split("\n")).toEqual([...plain.slice(0, 150), ...plain.slice(200)]);
    const dated = [...old(150), ...plain.slice(0, 60), ...old(100, 150), "- Likes tea (noted 2026-10-10)"];
    expect(desk(dated).text.split("\n")).toEqual([...dated.slice(0, 150), ...dated.slice(261)]);
  });

  it("goes by the day a note was noted, not by a day it names, one still to come or one that does not exist", () => {
    const lines = [
      ...old(100),
      "- Trip on 2026-10-14 (noted 2026-01-02)", "- Passport runs out 2031-02-01",
      "- 10-12: likes tea", "- Printer fixed (noted 2028-12-22)", "- Lamp fixed (noted 2026-13-02)", "- Door fixed (noted 2026-02-30)",
      "- Moved in (noted 2026-10-12)",
      ...old(180, 100),
    ];
    const { at } = desk(lines, 40);
    expect([100, 101, 102, 103, 104, 105, 106].filter((line) => at.has(line))).toEqual([106]);
    expect(datesIn("12-30, 10-15 and 2026-03-01", "2026-10-15")).toEqual(["2025-12-30", "2026-10-15", "2026-03-01"]);
  });

  it.each([["within", 150], ["past", 260]])("loads the newest rows beside a MEMORY.md %s the budget without taking a line of it", (_kind, count) => {
    const own = [...old(count), "", "## In memory/auto-notes-overflow.md"];
    const rows = Array.from({ length: 90 }, (_, i) => `- Uses tool ${i} (noted 2026-10-14)`);
    const { at } = deskOf(old(count).join("\n"), MEMORY_MAX_LINES, MEMORY_MAX_BYTES, NOW, [own.at(-1), ...rows, "- Uses a loom (noted 2026-05-01)"].join("\n"));
    const alone = deskOf(old(count).join("\n"), MEMORY_MAX_LINES, MEMORY_MAX_BYTES, NOW, "", 0).at;
    expect([...alone].filter((line) => !at.has(line))).toEqual([]);
    expect(rows.filter((_, row) => at.has(own.length + row))).toHaveLength(90);
    expect(at.has(own.length + rows.length)).toBe(false);
  });

  it("loads the start of a lone line over the budget and says it is cut", () => {
    expect(deskOf("x".repeat(30_000), MEMORY_MAX_LINES, MEMORY_MAX_BYTES, NOW)).toMatchObject({ text: "x".repeat(MEMORY_MAX_BYTES), cut: true });
  });

  it("answers for two megabytes of spaces", () => {
    expect(deskOf(`- Likes tea\n${" ".repeat(2_000_000)}\n${old(300).join("\n")}`, MEMORY_MAX_LINES, MEMORY_MAX_BYTES, NOW).at.has(0)).toBe(true);
  });
});

describe("what one note is", () => {
  const block = (lines: string[]) => deskNotes(lines).map(({ at, end }) => lines.slice(at, end));

  it.each([
    ["a fence set two spaces in", ["  ~~~~md", "- Inside the example", "- Second line", "  ~~~~"]],
    ["a line that runs on without an indent", ["- The garden opens in May", "unless the paths are wet."]],
    ["lines under a bullet, a blank line between", ["- Opening hours", "  - Monday 9 to 5", "", "  - Sunday closed"]],
    ["the steps of a numbered list", ["1. Ask first", "2. Then delete", "3. Never the other way round"]],
    ["a label with its value on the next line", ["Guest network:", "north-wing-2"]],
    ["a comment", ["<!-- only for", "- the front desk", "-->"]],
    ["a Windows file's bullet", ["- The garden opens in May\r", "  unless the paths are wet.\r"]],
  ])("loads all of a new %s or none of it", (_kind, plain) => {
    const lines = plain.map((line, i) => (i === 1 ? line.replace(/\r?$/, (end) => ` (noted 2026-10-14)${end}`) : line));
    const file = [...old(20), "## Examples", ...lines, "", ...old(20, 20)];
    const seen = new Set<number>();
    // a note longer than the whole room is the one that goes line by line
    for (const room of [0, ...Array.from({ length: 200 }, (_, more) => Buffer.byteLength(lines.join("\n")) + 1 + more)]) {
      const { at } = deskOf(file.join("\n"), 16, MEMORY_MAX_BYTES, NOW, "", room);
      seen.add(lines.filter((_, i) => at.has(21 + i)).length);
    }
    expect([...seen]).toEqual([0, lines.length]);
    expect(block(file)).toContainEqual(lines);
  });

  it.each(["## Kitchen", "## 주방", "   ## Kitchen"])("loads a note with the heading %s and the line it is read under", (heading) => {
    const lines = ["# Notebook", ...old(20), "## Garden", ...old(20, 20), heading, "Rules for guests:", "- Kettle is loud (noted 2026-05-02)", "- Oven runs hot (noted 2026-10-15)", ...old(20, 40)];
    expect(desk(lines, 12).text.split("\n")).toEqual(["# Notebook", ...old(8), heading, "Rules for guests:", "- Oven runs hot (noted 2026-10-15)", ...old(3, 57)]);
  });

  it("loads a table row with the table's header", () => {
    const lines = [...old(40), "", "| Room | Key |", "| --- | --- |", "| North | brass (noted 2026-05-02) |", "| South | steel (noted 2026-10-15) |", "", ...old(20, 40)];
    expect(desk(lines, 12).text.split("\n").filter(Boolean)).toEqual([...old(9), "| Room | Key |", "| --- | --- |", "| South | steel (noted 2026-10-15) |", ...old(3, 57)]);
  });

  it("keeps the prohibition above a list when the last lines start inside it", () => {
    const lead = "Never do these things:";
    const lines = [...old(30), lead, ...old(8, 30)];
    const shown = deskOf(lines.join("\n"), 12, MEMORY_MAX_BYTES, NOW, "", Buffer.byteLength(lead) + 1).text;
    expect(shown).toContain(lines.at(-1));
    expect(shown).toContain(lead);
  });

  it("keeps the prohibition with the last steps of a numbered list or leaves them out", () => {
    const lead = "Never do these things:";
    const steps = Array.from({ length: 8 }, (_, i) => `${i + 1}. Publish invoice ${i}`);
    const text = [...old(30), lead, ...steps].join("\n");
    expect(deskOf(text, 12, MEMORY_MAX_BYTES, NOW).text).toContain([lead, ...steps].join("\n"));
    expect(deskOf(text, 12, MEMORY_MAX_BYTES, NOW, "", 1).text).not.toContain("Publish invoice");
  });

  it("loads the whole of a new note the last lines start inside of", () => {
    const long = ["- Opening hours (noted 2026-10-15)", ...Array.from({ length: 80 }, (_, i) => `  - Week ${i}`)];
    const { text } = desk([...old(190), ...long]);
    expect(text.split("\n")).toEqual([...old(150), ...long]);
  });

  it("is a row another file already says only in the same words, whenever it was noted", () => {
    const raw = "- Uses pnpm (noted 2026-10-01)\n- Likes Tea.\n";
    const text = "# Auto notes\n\nSaved here.\n\n- uses pnpm (noted 2026-10-14)\n- Likes tea (noted 2026-10-14)\n- Uses pnpm for work (noted 2026-10-14)\n  - and at home\n- A hand-written line\n";
    expect(notedRows(text, raw)).toEqual(["# Auto notes", "Saved here.", "- Uses pnpm for work (noted 2026-10-14)\n  - and at home"]);
  });
});

it("keeps every loaded line as the file has it, in its order, within the budget and the new notes' room, and counts the rest", () => {
  let seed = 11;
  const roll = (n: number) => (seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) % n;
  const kinds = [
    () => [`- Visit ${roll(999)} (noted 2026-${String(1 + roll(10)).padStart(2, "0")}-1${roll(6)})`],
    () => [`## Room ${roll(99)}`],
    () => ["", `A line on its own ${"x".repeat(roll(400))}`],
    () => ["1. Ask first", "2. Then delete"],
    () => ["", "| Room | Key |", "| --- | --- |", `| ${roll(99)} | brass |`, ""],
    () => ["```", "- not a note", "```"],
    () => [`- 메모 ${roll(99)}\r`, "\t그 아래 줄\r"],
    () => ["~~~", "never closed"],
  ];
  for (let run = 0; run < 60; run++) {
    const lines = Array.from({ length: 80 + roll(200) }, () => kinds[roll(kinds.length)]!()).flat();
    const [maxLines, maxBytes] = [20 + roll(200), 800 + roll(23_000)];
    const window = deskOf(lines.join("\n"), maxLines, maxBytes, NOW, "", 0);
    expect(window.at.size).toBeLessThanOrEqual(maxLines);
    expect(Buffer.byteLength(window.text)).toBeLessThanOrEqual(maxBytes);
    const picked = deskOf(lines.join("\n"), maxLines, maxBytes, NOW);
    if (picked.cut) continue;
    expect([...window.at].filter((line) => !picked.at.has(line))).toEqual([]);
    expect(Buffer.byteLength(picked.text) - Buffer.byteLength(window.text)).toBeLessThanOrEqual(RECENT_MAX_BYTES);
    expect(picked.text).toBe(lines.filter((_, line) => picked.at.has(line)).join("\n").trim());
    // every line with words in it belongs to a note or is what notes are read under
    const notes = deskNotes(lines);
    const held = new Set(notes.flatMap(({ at, end, needs }) => [...needs, ...lines.slice(at, end).map((_, i) => at + i)]));
    expect(lines.flatMap((line, at) => (line.trim() && !held.has(at) ? [line] : []))).toEqual([]);
    expect(picked.hidden > 0).toBe(notes.some(({ at }) => !picked.at.has(at)));
  }
});

describe("the room past the budget", () => {
  const rows = (count: number, bytes: number, from = 0) => Array.from({ length: count }, (_, i) => `- Shelf ${from + i} `.padEnd(bytes, "x"));
  const station = "- Send parcels to the side door";
  const stair = [...rows(164, 78), "## Station", station, "## Boxes", ...rows(29, 12, 200), ...rows(25, 239, 300)];
  const tea = `- Likes tea ${"in the gallery ".repeat(4)}(noted 2026-10-10)`;
  const long = `- Tour ${"x".repeat(11_900)} (noted 2026-10-12)`;
  const dated = [...old(170), tea, long, ...old(40, 170), `- Call ${"about the gallery ".repeat(5)}(noted 2026-10-14)`, ...old(50, 210)];
  const group = ({ text, newest = "" }: BudgetWindow) => `${text}\n${newest}`.split("\n");
  const shapes: [string, string[]][] = [
    ["short lines before long ones", stair], ["a long note between two dated ones", dated], ["many lines", rows(300, 60)], ["long lines", rows(210, 140)],
    ["a huge last line", [...rows(205, 100), "y".repeat(6_200)]], ["a huge first line", ["y".repeat(6_200), ...rows(205, 100)]],
  ];

  it.each(shapes)("only ever adds to what the budget alone shows: %s", (_, lines) => {
    const raw = lines.join("\n");
    const loaded = loadedMemory(raw);
    const shown = group(loaded);
    expect(shown).toEqual(expect.arrayContaining(group(windowOf(raw, MEMORY_MAX_LINES, MEMORY_MAX_BYTES))));
    expect(ownerMemory(raw, undefined, NOW).text.split("\n")).toEqual(expect.arrayContaining(desk(lines).text.split("\n")));
    expect(shown.length).toBeLessThanOrEqual(MEMORY_LOAD_LINES);
    expect(Buffer.byteLength(shown.join("\n"))).toBeLessThanOrEqual(MEMORY_LOAD_BYTES);
  });

  it("shows a note under its heading that short lines before long ones left out", () => {
    for (const shown of [group(loadedMemory(stair.join("\n"))), ownerMemory(stair.join("\n"), undefined, NOW).text.split("\n")]) expect(shown).toContain(station);
  });

  it.each([3_072, 16_304])("is not there for an engine with a share of %i bytes", (bytes) => {
    for (const lines of [[...rows(131, 124), ...rows(60, 10, 200)], ...shapes.map(([, lines]) => lines)]) {
      const raw = lines.join("\n");
      expect(loadedMemory(raw, bytes)).toMatchObject(windowOf(raw, MEMORY_MAX_LINES, bytes));
      expect(ownerMemory(raw, bytes, NOW).text).toBe(desk(lines, undefined, bytes).text);
    }
  });

  it("leaves nothing out of a file whose last line ends in a break", () => {
    const raw = `${rows(MEMORY_LOAD_LINES, 60).join("\n")}\n`;
    expect(loadedMemory(raw)).toMatchObject({ text: raw, truncated: false });
    expect(ownerMemory(raw, undefined, NOW)).toMatchObject({ text: raw, truncated: false });
    expect(loadedMemory(`${raw}- One more\n`).truncated).toBe(true);
  });
});
