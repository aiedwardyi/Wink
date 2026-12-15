import { describe, expect, it } from "vitest";
import { rankBetween, rankSchema, seedRank } from "../../shared/sidebar-rank";
import { dropRanks, sidebarOrderFor, sidebarOrderedItems, sidebarSeed } from "./sidebar-order";
import { loadSidebarOrder, saveSidebarOrder } from "./sidebar-preferences";

describe("sidebar ranks", () => {
  it("sorts regular rows within their sections, with the same tiers and unranked fallback", () => {
    const bots = [
      { id: "1", rank: "a0V" }, { id: "2", rank: "a0" }, { id: "3", rank: "z", pinned: true },
      { id: "4", section: "Work" }, { id: "5", rank: "Z", section: "Work" },
    ];
    const groups = [{ id: "6", rank: "a0A" }];
    const saved = { sectionOrder: ["unassigned"], itemOrder: { unassigned: ["bot:1"] } };
    const order = sidebarOrderFor({ bots, groups, sectionRanks: { unassigned: "b", "section:Work": "a" } }, saved);
    expect(sidebarOrderedItems(bots, groups, order).map((item) => item.id)).toEqual(["3", "5", "4", "2", "6", "1"]);
    expect(sidebarOrderFor({ bots, groups }, saved)).toBe(saved);
  });

  it("breaks equal ranks by shared bot id across different local orders", () => {
    const order = (ids: string[]) => {
      const bots = ids.map((rankId, i) => ({ id: String(i), rankId, rank: "M" }));
      const rows = { bots, groups: [], sectionRanks: {} };
      const ranked = sidebarOrderFor(rows, { sectionOrder: [], itemOrder: {} });
      return sidebarOrderedItems(bots, [], ranked).map(({ id }) => bots[Number(id)]!.rankId);
    };
    expect(order(["b", "a"])).toEqual(["a", "b"]);
    expect(order(["a", "b"])).toEqual(["a", "b"]);
  });

  it("fits a local-only row into a gap already ranked on a peer", () => {
    const rows = { bots: [{ id: "a", rank: "a" }, { id: "b", rank: "b" }], groups: [] };
    const seed = sidebarSeed(rows, { sectionOrder: [], itemOrder: { unassigned: ["bot:a", "group:joined:local", "bot:b"] } });
    const gap = seed["group:joined:local"]!;
    expect("a" < gap && gap < "b").toBe(true);
    expect(seed["bot:a"]).toBeUndefined();
  });

  it("keeps the last two of 102 rows through cache, migration and a drop", () => {
    const bots = Array.from({ length: 102 }, (_, n) => ({ id: String(n) }));
    const keys = bots.map(({ id }) => "bot:" + id).reverse();
    const storage = new Map<string, string>();
    saveSidebarOrder({ sectionOrder: [], itemOrder: { unassigned: keys } }, { setItem: (k, v) => storage.set(k, v) });
    const seed = sidebarSeed({ bots, groups: [] }, loadSidebarOrder({ getItem: (k) => storage.get(k) ?? null }));
    expect(seed["bot:0"]).toBe(seedRank(101));
    const edits = dropRanks([...keys.slice(0, 100), "bot:0", "bot:1"], "bot:0", seed);
    expect(Object.keys(edits)).toEqual(["bot:0"]);
    expect(edits["bot:0"]! < seed["bot:1"]!).toBe(true);
  });

  it("uses absolute keys for dependent moves and restores a coalesced reversal", () => {
    const ranks = { a: seedRank(0), b: seedRank(1), c: seedRank(2) };
    const move = (keys: string, id: string) => Object.assign(ranks, dropRanks([...keys], id, ranks));
    move("bac", "b");
    expect(dropRanks([..."abc"], "b", ranks, seedRank(1))).toEqual({ b: seedRank(1) });
    move("bca", "c");
    move("cba", "b");
    expect(ranks.c < ranks.b && ranks.b < ranks.a).toBe(true);
    expect(dropRanks([..."cba"], "b", ranks)).toEqual({});
  });

  it("rebalances within the destination bucket at collisions and the length limit", () => {
    let right: string | undefined = "a";
    for (let i = 0; i < 1000; i++) {
      const rank = rankBetween("", right);
      if (!rank) break;
      expect(rankSchema.safeParse(rank).success).toBe(true);
      expect(rank < right!).toBe(true);
      right = rank;
    }
    for (const [a, c] of [["a", "a"], ["0", "0".repeat(32)]]) {
      const result = dropRanks(["a", "b", "c"], "b", { a: a!, c: c!, other: "z" });
      expect(result.a! < result.b! && result.b! < result.c!).toBe(true);
      expect(result.other).toBeUndefined();
    }
  });
});
