import { describe, expect, it } from "vitest";

import {
  listedGroups,
  listedSearchHits,
  moveSidebarItem,
  moveSidebarItemWithinTier,
  normalizeSidebarOrder,
  orderedSidebarItems,
  partitionSidebarItemKeys,
  preferredStartupSelectionId,
  sectionIdFor,
  sidebarOrderedItems,
  sidebarPriorityFor,
  sidebarRowDrop,
  sameSidebarOrder,
  sidebarItemKey,
  UNASSIGNED_SECTION_ID,
} from "./sidebar-order";
import type { Message } from "@/state/store";

describe("sidebar item order", () => {
  it.each([undefined, "", "Others", " oTh ErS ", "기 타", "Unassigned", " un ASSIGNED ", "미 분 류"])("maps reserved section %s to the built-in bucket", (name) => {
    expect(sectionIdFor(name)).toBe(UNASSIGNED_SECTION_ID);
  });

  it("keeps other section names", () => {
    expect(sectionIdFor(" Work ")).toBe("section:Work");
    expect(sectionIdFor("Others work")).toBe("section:Others work");
  });

  it("partitions global priority tiers without duplicating both flags", () => {
    const partition = partitionSidebarItemKeys(
      ["section:Work", UNASSIGNED_SECTION_ID],
      {
        "section:Work": ["group:g1", "bot:chief", "bot:pinned", "bot:both"],
        [UNASSIGNED_SECTION_ID]: ["bot:regular", "bot:chief"],
      },
      {
        "bot:chief": "chief",
        "bot:pinned": "pinned",
        "bot:both": "chief",
      },
    );
    expect(partition.chief).toEqual(["bot:chief", "bot:both"]);
    expect(partition.pinned).toEqual(["bot:pinned"]);
    expect(partition.regular).toEqual({
      "section:Work": ["group:g1"],
      [UNASSIGNED_SECTION_ID]: ["bot:regular"],
    });
  });

  it("gives Chief of Staff precedence over a pin", () => {
    expect(sidebarPriorityFor({ chiefOfStaff: true, pinned: true })).toBe("chief");
    expect(sidebarPriorityFor({ pinned: true })).toBe("pinned");
    expect(sidebarPriorityFor({})).toBeNull();
  });

  it("deduplicates stale saved rows and appends new rows in source order", () => {
    expect(orderedSidebarItems(["group:g1", "bot:b1", "bot:b2"], ["bot:gone", "bot:b2", "bot:b2"])).toEqual([
      "bot:b2",
      "group:g1",
      "bot:b1",
    ]);
  });

  it("normalizes new and deleted sections without losing mixed rows", () => {
    expect(normalizeSidebarOrder(
      {
        sectionOrder: ["section:gone", UNASSIGNED_SECTION_ID, "section:Work", UNASSIGNED_SECTION_ID],
      itemOrder: {
        [UNASSIGNED_SECTION_ID]: ["bot:gone", "group:g1", "group:g1"],
          "section:Work": ["bot:b1"],
        },
      },
      [UNASSIGNED_SECTION_ID, "section:Work", "section:New"],
      {
        [UNASSIGNED_SECTION_ID]: ["bot:b1", "group:g1"],
        "section:Work": ["group:g2", "bot:b2"],
        "section:New": ["bot:b3"],
      },
    )).toEqual({
      sectionOrder: [UNASSIGNED_SECTION_ID, "section:Work", "section:New"],
      itemOrder: {
        [UNASSIGNED_SECTION_ID]: ["group:g1", "bot:b1"],
        "section:Work": ["group:g2", "bot:b2"],
        "section:New": ["bot:b3"],
      },
    });
  });

  it("moves a bot or group across sections and keeps the target row slot", () => {
    const order = {
      [UNASSIGNED_SECTION_ID]: [sidebarItemKey("group", "g1"), sidebarItemKey("bot", "b1")],
      "section:Work": [sidebarItemKey("bot", "b2"), sidebarItemKey("group", "g2")],
    };
    expect(moveSidebarItem(order, UNASSIGNED_SECTION_ID, "section:Work", "group:g1", "group:g2")).toEqual({
      [UNASSIGNED_SECTION_ID]: ["bot:b1"],
      "section:Work": ["bot:b2", "group:g1", "group:g2"],
    });
    expect(moveSidebarItem(order, "section:Work", UNASSIGNED_SECTION_ID, "bot:b2", undefined, "end")).toEqual({
      [UNASSIGNED_SECTION_ID]: ["group:g1", "bot:b1", "bot:b2"],
      "section:Work": ["group:g2"],
    });
  });

  it("reorders a priority tier while keeping regular row slots intact", () => {
    expect(moveSidebarItemWithinTier(
      { [UNASSIGNED_SECTION_ID]: ["bot:p1", "bot:regular", "bot:p2"] },
      UNASSIGNED_SECTION_ID,
      "bot:p1",
      "bot:p2",
      ["bot:p1", "bot:p2"],
      "after",
    )).toEqual({ [UNASSIGNED_SECTION_ID]: ["bot:p2", "bot:regular", "bot:p1"] });
  });

  it("moves a tier item down by one row past a target that is not last", () => {
    expect(moveSidebarItemWithinTier({ s: ["p1", "p2", "p3"] }, "s", "p1", "p2", ["p1", "p2", "p3"], "after"))
      .toEqual({ s: ["p2", "p1", "p3"] });
  });

  it("removes duplicate copies of a rapidly moved item before inserting it", () => {
    const next = moveSidebarItem(
      { [UNASSIGNED_SECTION_ID]: ["bot:b1", "bot:b1"], "section:Work": ["group:g1"] },
      UNASSIGNED_SECTION_ID,
      "section:Work",
      "bot:b1",
      "group:g1",
    );
    expect(next).toEqual({ [UNASSIGNED_SECTION_ID]: [], "section:Work": ["bot:b1", "group:g1"] });
    expect(sameSidebarOrder({ sectionOrder: [], itemOrder: next }, { sectionOrder: [], itemOrder: next })).toBe(true);
  });
});

describe("pinned order", () => {
  const sections = ["section:A", "section:B"];
  const items = { "section:A": ["group:team", "bot:regular", "bot:one"], "section:B": ["bot:two"] };
  const priorities = { "group:team": "pinned", "bot:one": "pinned", "bot:two": "pinned", "bot:regular": null } as const;
  const pinnedWith = (pinnedOrder?: string[], order: Record<string, string[]> = items) =>
    partitionSidebarItemKeys(sections, order, priorities, pinnedOrder).pinned;

  it("stays section by section until the person moves a pin", () => {
    expect(pinnedWith()).toEqual(["group:team", "bot:one", "bot:two"]);
    expect(normalizeSidebarOrder({ sectionOrder: sections, itemOrder: items }, sections, items).pinnedOrder).toBeUndefined();
  });

  it("mixes groups and bots from different sections in the saved order", () => {
    expect(pinnedWith(["bot:two", "group:team", "bot:one"])).toEqual(["bot:two", "group:team", "bot:one"]);
  });

  it("puts a new pin after the pin it follows by section", () => {
    expect(pinnedWith(["bot:two", "group:team"])).toEqual(["bot:two", "group:team", "bot:one"]);
    expect(pinnedWith(["bot:two", "bot:one"])).toEqual(["bot:two", "group:team", "bot:one"]);
  });

  it("skips a removed bot, a group the person left and a row that is no longer pinned", () => {
    const saved = ["bot:gone", "bot:two", "group:left", "bot:regular", "group:team", "bot:one"];
    expect(pinnedWith(saved)).toEqual(["bot:two", "group:team", "bot:one"]);
    expect(normalizeSidebarOrder({ sectionOrder: sections, itemOrder: items, pinnedOrder: saved }, sections, items).pinnedOrder)
      .toEqual(["bot:two", "bot:regular", "group:team", "bot:one"]);
  });

  it("drops any pin at any place, leaving the regular rows where they are", () => {
    const pins = ["group:team", "bot:one", "bot:two"];
    const sectionOf = (key: string) => key === "bot:two" ? "section:B" : "section:A";
    for (const [from, key] of pins.entries()) {
      for (const [to, over] of pins.entries()) {
        const drop = sidebarRowDrop(items, { key, sectionId: sectionOf(key) }, { key: over, sectionId: sectionOf(over) }, priorities, pins);
        if (from === to) {
          expect(drop).toBeNull();
          continue;
        }
        const expected = pins.filter((pin) => pin !== key);
        expected.splice(to, 0, key);
        expect(drop?.pinnedOrder).toEqual(expected);
        expect(drop?.edge).toBe(from < to ? "bottom" : "top");
        expect(drop?.targetSectionId).toBeUndefined();
        expect(drop?.itemOrder["section:A"]?.[1]).toBe("bot:regular");
        expect(pinnedWith(drop?.pinnedOrder, drop?.itemOrder)).toEqual(expected);
      }
    }
  });

  it("still refuses a drop between the pins and the Chief of Staff", () => {
    const withChief = { ...priorities, "bot:one": "chief" as const };
    const chief = { key: "bot:one", sectionId: "section:A" };
    const team = { key: "group:team", sectionId: "section:A" };
    expect(sidebarRowDrop(items, team, chief, withChief, ["group:team", "bot:two"])).toBeNull();
    expect(sidebarRowDrop(items, chief, team, withChief, ["group:team", "bot:two"])).toBeNull();
  });

  it("gives chat swipes and startup the same order", () => {
    const bots = [{ id: "one", section: "A", pinned: true }, { id: "two", section: "B", pinned: true }];
    const groups = [{ id: "team", section: "A", pinned: true }];
    const order = { sectionOrder: sections, itemOrder: items, pinnedOrder: ["bot:two", "group:team", "bot:one"] };
    expect(sidebarOrderedItems(bots, groups, order).map((item) => item.id)).toEqual(["two", "team", "one"]);
    expect(preferredStartupSelectionId(bots, groups, order)).toBe("two");
  });

  it("counts a changed pinned order as a change", () => {
    const order = { sectionOrder: sections, itemOrder: items };
    expect(sameSidebarOrder(order, { ...order, pinnedOrder: ["bot:two", "group:team"] })).toBe(false);
    expect(sameSidebarOrder({ ...order, pinnedOrder: ["bot:two"] }, { ...order, pinnedOrder: ["bot:two"] })).toBe(true);
  });
});

describe("listedGroups", () => {
  it("drops bot-to-bot channels and keeps rooms in order", () => {
    const groups = [{ id: "r1" }, { id: "dm", dm: true }, { id: "r2", dm: false }];
    expect(listedGroups(groups).map((group) => group.id)).toEqual(["r1", "r2"]);
  });

  it("keeps a bot-to-bot channel listed while a card there waits on the person", () => {
    const approval: Message = {
      id: "approval",
      role: "bot",
      kind: "options",
      at: 1,
      card: { title: "Approval needed", subtitle: "rm -rf build", options: ["Allow", "Deny"], requestId: "r1", tool: "Bash" },
    };
    const answered: Message = { ...approval, card: { ...approval.card!, answered: "Allow" } };
    expect(listedGroups([{ id: "dm", dm: true, messages: [approval] }]).map((group) => group.id)).toEqual(["dm"]);
    expect(listedGroups([{ id: "dm", dm: true, messages: [answered] }])).toEqual([]);
  });

  it("lists a bot-to-bot channel once the person has posted there", () => {
    const sent: Message = { id: "m1", role: "user", kind: "text", at: 1, text: "hello" };
    const mirrored: Message = { id: "m2", role: "bot", kind: "text", at: 2, text: "hi", from: { botId: "wink", name: "Wink", color: "blue" } };
    const activity: Message = { id: "m3", role: "bot", kind: "activity", at: 3, text: "Read" };
    expect(listedGroups([{ id: "dm", dm: true, messages: [mirrored, sent] }]).map((group) => group.id)).toEqual(["dm"]);
    expect(listedGroups([{ id: "dm", dm: true, messages: [mirrored, activity] }])).toEqual([]);
  });
});

describe("listedSearchHits", () => {
  const sent: Message = { id: "m1", role: "user", kind: "text", at: 1, text: "hello" };
  const mirrored: Message = { id: "m2", role: "bot", kind: "text", at: 2, text: "hi", from: { botId: "wink", name: "Wink", color: "blue" } };
  const groups = [
    { id: "room" },
    { id: "hidden", dm: true, messages: [mirrored] },
    { id: "joined", dm: true, messages: [mirrored, sent] },
  ];

  it("drops hits inside a hidden bot-to-bot channel only", () => {
    const hits = [{ botId: "b1" }, { groupId: "room" }, { groupId: "hidden" }, { groupId: "joined" }, { groupId: "unknown" }];
    expect(listedSearchHits(hits, groups)).toEqual([{ botId: "b1" }, { groupId: "room" }, { groupId: "joined" }, { groupId: "unknown" }]);
  });
});

describe("preferredStartupSelectionId", () => {
  const EMPTY_ORDER = { sectionOrder: [], itemOrder: {} };

  it("picks a pinned group before a regular group and bot", () => {
    const groups = [{ id: "regular" }, { id: "pinned", pinned: true }];
    expect(preferredStartupSelectionId([{ id: "bot" }], groups, EMPTY_ORDER)).toBe("pinned");
  });

  it("picks a chief bot before a pinned group", () => {
    expect(preferredStartupSelectionId([{ id: "chief", chiefOfStaff: true }], [{ id: "group", pinned: true }], EMPTY_ORDER)).toBe("chief");
  });

  it("merges saved built-in labels before choosing the first row", () => {
    const order = { sectionOrder: [UNASSIGNED_SECTION_ID], itemOrder: { [UNASSIGNED_SECTION_ID]: ["bot:career", "bot:a"] } };
    expect(preferredStartupSelectionId([{ id: "a" }, { id: "career", section: "Others" }], [], order)).toBe("career");
  });

  it("skips a bot-to-bot channel that leads the saved order", () => {
    const order = {
      sectionOrder: [UNASSIGNED_SECTION_ID],
      itemOrder: { [UNASSIGNED_SECTION_ID]: ["group:dm", "bot:a"] },
    };
    expect(preferredStartupSelectionId([{ id: "a" }], [{ id: "dm", dm: true }], order)).toBe("a");
  });

  it("picks the chief of staff bot over server creation order", () => {
    const bots = [{ id: "b1" }, { id: "chief", chiefOfStaff: true }, { id: "b2" }];
    expect(preferredStartupSelectionId(bots, [], EMPTY_ORDER)).toBe("chief");
  });

  it("falls back to the first ordered item when there is no chief", () => {
    const bots = [{ id: "a" }, { id: "b" }];
    const order = {
      sectionOrder: [UNASSIGNED_SECTION_ID],
      itemOrder: { [UNASSIGNED_SECTION_ID]: ["bot:b", "bot:a"] },
    };
    expect(preferredStartupSelectionId(bots, [], order)).toBe("b");
  });

  it("falls back to a first ordered group when it leads a pinless, chiefless sidebar", () => {
    const bots = [{ id: "a" }];
    const groups = [{ id: "g1" }];
    const order = {
      sectionOrder: [UNASSIGNED_SECTION_ID],
      itemOrder: { [UNASSIGNED_SECTION_ID]: ["group:g1", "bot:a"] },
    };
    expect(preferredStartupSelectionId(bots, groups, order)).toBe("g1");
  });

  it("falls back to bots[0] with no saved order and no chief", () => {
    const bots = [{ id: "a" }, { id: "b" }];
    expect(preferredStartupSelectionId(bots, [], EMPTY_ORDER)).toBe("a");
  });

  it("skips hidden bots when picking the first item", () => {
    const bots = [{ id: "a", hidden: true }, { id: "b" }];
    expect(preferredStartupSelectionId(bots, [], EMPTY_ORDER)).toBe("b");
  });
});
