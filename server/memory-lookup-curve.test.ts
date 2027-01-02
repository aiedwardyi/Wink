import { describe, expect, it } from "vitest";

import { buildRecallIndex, RECALL_HEADER } from "./memory-lookup.ts";
import { toldMark } from "./note-rest.ts";
import { applyPicks, currentPicks, PICKS_FILE, shownChoice } from "./picks.ts";

type Card = { key?: string; picked: string; change?: string; topic?: string; phrase?: string; shown?: boolean };

async function recall(query: string, cards: Card[], sharedCount?: number) {
  const text = applyPicks("", cards.flatMap((card, n) => {
    const { key = `Panel ${n}`, picked, change } = card;
    const pick = { kind: "pick" as const, key, picked, said: "", at: Date.UTC(2026, 10, 2, 0, n) };
    return change ? [pick, { kind: "tweak" as const, key, said: change, at: Date.UTC(2026, 10, 3, 0, n) }] : [pick];
  }))!.text;
  const marks = new Set<string>();
  const shared = sharedCount === undefined ? undefined : new Set<string>();
  const hints = new Map<string, { topic: string; keys: string[] }>();
  for (const [n, entry] of currentPicks(text).entries()) {
    const { topic, phrase, shown } = cards[n]!;
    if (shown) marks.add(toldMark(entry));
    if (n < (sharedCount ?? 0)) shared!.add(shownChoice(entry, Date.UTC(2026, 11, 2)));
    hints.set(entry.id, { topic: topic ?? `display ${n}`, keys: phrase ? [phrase] : [] });
  }
  expect(hints.size).toBe(cards.length);
  const index = await buildRecallIndex([{ source: `memory/${PICKS_FILE}`, tier: 0, text, mtime: 0 }], new Set(), new Set(), hints);
  try {
    return index.choices!(query, { shared }, "", marks, new Set()).map(({ source, date, text }) => `- ${source}, ${date}: ${text}`);
  } finally {
    index.close();
  }
}

describe("the room for rested choices", () => {
  it("fits ten short answers with their dates and no eleventh", async () => {
    const cards = Array.from({ length: 24 }, (_, n) => ({ picked: `Material ${n} selected`, phrase: "foyer glare" }));
    const rows = await recall("foyer glare", cards);
    expect(new Set(rows).size).toBe(10);
    expect(rows).toHaveLength(10);
    expect(rows.every((row) => row.includes("2026-11-02"))).toBe(true);
    expect(Buffer.byteLength([RECALL_HEADER, ...rows].join("\n"))).toBeLessThanOrEqual(4096);
  });

  it("stops at 4 KB before ten long answers and leaves each one whole", async () => {
    const cards = Array.from({ length: 24 }, (_, n) => ({ picked: `Material ${n} ${"가나다 ".repeat(41)}끝`, phrase: "foyer glare" }));
    const rows = await recall("foyer glare", cards);
    expect(rows.length).toBeGreaterThan(6);
    expect(rows.length).toBeLessThan(10);
    for (const row of rows) expect(cards.some(({ picked }) => row.includes(picked))).toBe(true);
    expect(Buffer.byteLength([RECALL_HEADER, ...rows].join("\n"))).toBeLessThanOrEqual(4096);
  });

  it("uses short subjects before dropping answers to make room for long questions", async () => {
    const cards = Array.from({ length: 10 }, (_, n) => ({
      key: `제${n}전시실에서 관람객의 눈부심을 줄이려면 이번에 새로 제작하는 입구 안내판에 어떤 마감재를 쓰기로 했나요?`,
      topic: `전시실 ${n} 마감재`, picked: `재질 ${n} 확정. ${"가나다 ".repeat(19)}무광 코팅으로 빛 반사를 줄이기로 함`, phrase: "조명 반사",
    }));
    const rows = await recall("조명 반사", cards);
    expect(rows).toHaveLength(10);
    expect(Buffer.byteLength([RECALL_HEADER, ...rows].join("\n"))).toBeLessThanOrEqual(4096);
    for (const card of cards) {
      const row = rows.find((line) => line.includes(card.picked));
      expect(row).toContain("2026-11-02");
      expect(row?.includes(card.topic) || row?.includes(card.key)).toBe(true);
    }
  });

  it("shortens repeated file paths before dropping dated answers", async () => {
    const cards = Array.from({ length: 10 }, (_, n) => ({
      key: `Foyer glare ${n}`, topic: `Foyer glare ${n}`, picked: `Material ${n} ${"가나다 ".repeat(34)}끝`,
    }));
    const bytes = (source: string) => Buffer.byteLength([RECALL_HEADER, ...cards.map(({ topic, picked }) =>
      `- ${source}, 2026-11-02: ${topic}: ${picked}`)].join("\n"));
    expect(bytes(`memory/${PICKS_FILE}`)).toBeGreaterThan(4096);
    expect(bytes("choice")).toBeLessThanOrEqual(4096);
    const rows = await recall("foyer glare", cards);
    expect(rows).toHaveLength(10);
    expect(Buffer.byteLength([RECALL_HEADER, ...rows].join("\n"))).toBeLessThanOrEqual(4096);
    for (const { topic, picked } of cards) {
      expect(rows.some((row) => row.includes("2026-11-02") && row.includes(topic) && row.includes(picked))).toBe(true);
    }
  });

  it("keeps the latest change and its date when both question and source need shortening", async () => {
    const cards = Array.from({ length: 10 }, (_, n) => ({
      key: `제${n}전시실에서 관람객의 눈부심을 줄이려면 이번에 새로 제작하는 입구 안내판에 어떤 마감재를 쓰기로 했나요?`,
      topic: `전시실 ${n} 마감재`, picked: `${"가나다 ".repeat(30)}끝`, change: `재질 ${n} 무광으로 변경`, phrase: "조명 반사",
    }));
    const rows = await recall("조명 반사", cards);
    expect(rows).toHaveLength(10);
    expect(Buffer.byteLength([RECALL_HEADER, ...rows].join("\n"))).toBeLessThanOrEqual(4096);
    for (const { topic, change, picked } of cards) {
      expect(rows.some((row) => row.includes(`2026-11-03: ${topic}: latest change: ${change} | ${picked}`))).toBe(true);
    }
  });

  it("never uses a private subject to squeeze more answers into a group", async () => {
    const cards = Array.from({ length: 10 }, (_, n) => ({
      key: `Which finish blocks foyer glare on the display in room ${n}?`,
      topic: `private exhibit ${n}`, picked: `Material ${n} ${"가나다 ".repeat(32)}끝`,
    }));
    const rows = await recall("foyer glare", cards, cards.length);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(cards.length);
    expect(Buffer.byteLength([RECALL_HEADER, ...rows].join("\n"))).toBeLessThanOrEqual(4096);
    for (const row of rows) expect(cards.some(({ key, picked }) => row.endsWith(`${key}: ${picked}`))).toBe(true);
    expect(await recall("foyer glare", cards, 0)).toEqual([]);
  });

  it("gives every place to an unseen choice when the first ten were shown", async () => {
    const cards = Array.from({ length: 20 }, (_, n) => ({ picked: `Material ${n} selected`, phrase: "foyer glare", shown: n < 10 }));
    const rows = await recall("foyer glare", cards);
    expect(rows).toHaveLength(10);
    for (const card of cards) expect(rows.some((line) => line.includes(card.picked))).toBe(!card.shown);
  });

  it("keeps an exact phrase after twenty incidental mentions", async () => {
    const other = Array.from({ length: 20 }, (_, n) => ({ picked: `Survey foyer glare from seat ${n}` }));
    const rows = await recall("foyer glare", [...other, { picked: "Matte linen", phrase: "foyer glare" }]);
    expect(rows[0]).toContain("Matte linen");
    expect(rows).toHaveLength(10);
  });

  it("accepts one word just above the original rarity threshold and drops it just below", async () => {
    const cards = (count: number) => Array.from({ length: 58 }, (_, n) => ({
      picked: `Material ${n} selected`, phrase: n < count ? "bronze trim" : "lilac paint",
    }));
    const query = "Can we order bronze samples?";
    expect(await recall(query, cards(4))).toEqual([]);
    expect(await recall(query, cards(3))).toHaveLength(3);
  });

  it.each(["topic", "phrase"] as const)("ranks a match in the %s above an incidental mention in an answer", async (field) => {
    const rows = await recall("foyer glare", [
      { picked: "Ask about foyer glare before installation" },
      { picked: "Matte linen", [field]: "foyer glare" },
    ]);
    expect(rows[0]).toContain("Matte linen");
  });
});
