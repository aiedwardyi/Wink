import { describe, expect, it, vi } from "vitest";

import {
  CHAT_MIN_WIDTH,
  DETAILS_PANEL_WIDTH,
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_COLLAPSED_SECTIONS_KEY,
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_ORDER_KEY,
  SIDEBAR_SECTION_ORDER_KEY,
  SIDEBAR_SIDE_KEY,
  SIDEBAR_SNAP_DISTANCE,
  SIDEBAR_WIDTH_KEY,
  clampSidebarWidth,
  displaySidebarWidth,
  dockedDetailsWidth,
  fitSidebarWidth,
  loadCollapsedSections,
  loadSidebarCollapsed,
  loadSidebarOrder,
  loadSidebarSide,
  loadSidebarWidth,
  parseSidebarCollapsed,
  parseSidebarSide,
  parseSidebarWidth,
  saveCollapsedSections,
  saveSidebarCollapsed,
  saveSidebarOrder,
  saveSidebarSide,
  restoreSidebarDragWidth,
  saveSidebarWidth,
  snapSidebarDrag,
  stepSidebarLayout,
} from "./sidebar-preferences";

describe("sidebar side preferences", () => {
  it("accepts left and right and rejects stale values", () => {
    expect(parseSidebarSide("left")).toBe("left");
    expect(parseSidebarSide("right")).toBe("right");
    expect(parseSidebarSide("top")).toBe("left");
    expect(parseSidebarSide(null)).toBe("left");
  });

  it("loads and saves without making storage availability a launch dependency", () => {
    const setItem = vi.fn();
    saveSidebarSide("right", { setItem });
    expect(setItem).toHaveBeenCalledWith(SIDEBAR_SIDE_KEY, "right");
    expect(loadSidebarSide({ getItem: () => "right" })).toBe("right");
    expect(loadSidebarSide({ getItem: () => "left" })).toBe("left");
    expect(loadSidebarSide({ getItem: () => { throw new Error("blocked"); } })).toBe("left");
    expect(() => saveSidebarSide("left", { setItem: () => { throw new Error("blocked"); } })).not.toThrow();
  });
});

describe("sidebar order preferences", () => {
  it("keeps a move below row 100 after reload", () => {
    const saved = new Map<string, string>();
    const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value) };
    const rows = Array.from({ length: 100 }, (_, i) => "bot:" + (i + 1));
    rows.push("bot:102", "bot:101");
    const order = { sectionOrder: ["unassigned"], itemOrder: { unassigned: rows }, pinnedOrder: ["bot:1"] };
    saveSidebarOrder(order, storage);
    expect(loadSidebarOrder(storage)).toStrictEqual(order);
  });

  it("migrates the old section list and round-trips mixed item keys", () => {
    expect(loadSidebarOrder({ getItem: (key) => key === SIDEBAR_SECTION_ORDER_KEY ? JSON.stringify(["section:Work"]) : null })).toEqual({
      sectionOrder: ["section:Work"],
      itemOrder: {},
    });
    const setItem = vi.fn();
    saveSidebarOrder({
      sectionOrder: ["unassigned", "section:Work", "section:Work"],
      itemOrder: { unassigned: ["group:g1", "bot:b1", "bot:b1"], "section:Work": ["bot:b2"] },
    }, { setItem });
    expect(setItem).toHaveBeenCalledWith(
      SIDEBAR_ORDER_KEY,
      JSON.stringify({
        sectionOrder: ["unassigned", "section:Work"],
        itemOrder: { unassigned: ["group:g1", "bot:b1"], "section:Work": ["bot:b2"] },
      }),
    );
    expect(setItem).toHaveBeenCalledWith(SIDEBAR_SECTION_ORDER_KEY, JSON.stringify(["section:Work"]));
    expect(loadSidebarOrder({
      getItem: (key) => key === SIDEBAR_ORDER_KEY
        ? JSON.stringify({ sectionOrder: ["section:Work", "section:Work"], itemOrder: { "section:Work": ["group:g1", "group:g1", "bot:b1"] } })
        : null,
    })).toEqual({
      sectionOrder: ["section:Work"],
      itemOrder: { "section:Work": ["group:g1", "bot:b1"] },
    });
  });

  it("round-trips the pinned order and reads a record without one unchanged", () => {
    const saved = new Map<string, string>();
    const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value) };
    const order = { sectionOrder: ["unassigned"], itemOrder: { unassigned: ["group:g1", "bot:b1"] } };
    saveSidebarOrder(order, storage);
    expect(loadSidebarOrder(storage)).toStrictEqual(order);
    saveSidebarOrder({ ...order, pinnedOrder: ["bot:b1", "group:g1", "bot:b1", ""] }, storage);
    expect(loadSidebarOrder(storage)).toStrictEqual({ ...order, pinnedOrder: ["bot:b1", "group:g1"] });
    saved.set(SIDEBAR_ORDER_KEY, JSON.stringify({ ...order, pinnedOrder: "junk" }));
    expect(loadSidebarOrder(storage)).toStrictEqual(order);
  });
});

describe("sidebar width preferences", () => {
  it("clamps to a readable named-list range and rejects junk", () => {
    expect(clampSidebarWidth(320)).toBe(320);
    expect(clampSidebarWidth(SIDEBAR_MIN_WIDTH - 40)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(SIDEBAR_MAX_WIDTH + 80)).toBe(SIDEBAR_MAX_WIDTH);
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(parseSidebarWidth("272.4")).toBe(272);
    expect(parseSidebarWidth("")).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(parseSidebarWidth(null)).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(parseSidebarWidth("wide")).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  it("loads and saves without making storage availability a launch dependency", () => {
    const setItem = vi.fn();
    saveSidebarWidth(410, { setItem });
    expect(setItem).toHaveBeenCalledWith(SIDEBAR_WIDTH_KEY, "410");
    expect(loadSidebarWidth({ getItem: () => "240" })).toBe(240);
    expect(loadSidebarWidth({ getItem: () => { throw new Error("blocked"); } })).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  it("gives up width only as far as the chat column needs", () => {
    expect(fitSidebarWidth(SIDEBAR_MAX_WIDTH, 1440)).toBe(SIDEBAR_MAX_WIDTH);
    expect(fitSidebarWidth(SIDEBAR_MAX_WIDTH, 900)).toBe(900 - CHAT_MIN_WIDTH);
    expect(fitSidebarWidth(320, 768)).toBe(320);
    expect(fitSidebarWidth(SIDEBAR_MAX_WIDTH, 768)).toBe(768 - CHAT_MIN_WIDTH);
    // below 768 the sidebar is a drawer over the chat, so it never squeezes the column
    expect(fitSidebarWidth(SIDEBAR_MAX_WIDTH, 600)).toBe(SIDEBAR_MAX_WIDTH);
    expect(fitSidebarWidth(SIDEBAR_MAX_WIDTH, Number.NaN)).toBe(SIDEBAR_MAX_WIDTH);
  });

  it.each([[320, 260], [420, 360]])("fits a %i px saved drawer into %i px", (saved, width) => {
    expect(fitSidebarWidth(saved, width)).toBeLessThanOrEqual(width);
    expect(fitSidebarWidth(saved, 600)).toBe(saved);
  });

  it("counts a docked details panel in the width it budgets for the chat", () => {
    const chat = (viewportWidth: number) =>
      viewportWidth - fitSidebarWidth(SIDEBAR_DEFAULT_WIDTH, viewportWidth, DETAILS_PANEL_WIDTH) - DETAILS_PANEL_WIDTH;
    // 786 and 886 are the viewports behind an 800px and 900px window
    expect(chat(786)).toBe(166);
    expect(chat(886)).toBe(266);
    expect(chat(1140)).toBe(CHAT_MIN_WIDTH);
    expect(fitSidebarWidth(SIDEBAR_MAX_WIDTH, 1440, DETAILS_PANEL_WIDTH)).toBe(SIDEBAR_MAX_WIDTH);
    // a closed panel budgets exactly as it did before
    expect(fitSidebarWidth(SIDEBAR_DEFAULT_WIDTH, 786, 0)).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  it("reserves the details width only when a bot is the selected conversation", () => {
    expect(dockedDetailsWidth(true, false, 3)).toBe(DETAILS_PANEL_WIDTH);
    // a room renders no details panel, so reserving its width strands the chat
    expect(dockedDetailsWidth(true, true, 3)).toBe(0);
    expect(dockedDetailsWidth(true, false, 0)).toBe(0);
    expect(dockedDetailsWidth(false, false, 3)).toBe(0);
  });

  it("restores the pre-drag labeled width and collapsed flag when a pointer drag is cancelled", () => {
    expect(restoreSidebarDragWidth({ width: 320, collapsed: false })).toEqual({ width: 320, collapsed: false });
    expect(restoreSidebarDragWidth({ width: 410, collapsed: true })).toEqual({ width: 410, collapsed: true });
    expect(restoreSidebarDragWidth(null)).toBe(null);
  });
});

describe("sidebar icon-rail snap", () => {
  it("keeps the collapsed rail inside the Grok-style 56–72px band", () => {
    expect(SIDEBAR_COLLAPSED_WIDTH).toBeGreaterThanOrEqual(56);
    expect(SIDEBAR_COLLAPSED_WIDTH).toBeLessThanOrEqual(72);
    expect(SIDEBAR_COLLAPSED_WIDTH).toBeLessThan(SIDEBAR_MIN_WIDTH);
    expect(displaySidebarWidth({ width: 320, collapsed: false })).toBe(320);
    expect(displaySidebarWidth({ width: 320, collapsed: true })).toBe(SIDEBAR_COLLAPSED_WIDTH);
  });

  it("snaps into the icon rail a little past the labeled minimum and keeps that labeled width", () => {
    const labeled = { width: SIDEBAR_MIN_WIDTH, collapsed: false };
    expect(snapSidebarDrag(labeled, -(SIDEBAR_SNAP_DISTANCE - 1))).toEqual(labeled);
    expect(snapSidebarDrag(labeled, -SIDEBAR_SNAP_DISTANCE)).toEqual({
      width: SIDEBAR_MIN_WIDTH,
      collapsed: true,
    });
    expect(snapSidebarDrag({ width: 320, collapsed: false }, -(320 - SIDEBAR_MIN_WIDTH + SIDEBAR_SNAP_DISTANCE))).toEqual({
      width: 320,
      collapsed: true,
    });
  });

  it("snaps back to the last labeled width when dragged out of the rail", () => {
    const rail = { width: 360, collapsed: true };
    expect(snapSidebarDrag(rail, SIDEBAR_SNAP_DISTANCE - 1)).toEqual(rail);
    expect(snapSidebarDrag(rail, SIDEBAR_SNAP_DISTANCE)).toEqual({ width: 360, collapsed: false });
  });

  it("still live-resizes inside the labeled min/max range", () => {
    expect(snapSidebarDrag({ width: 320, collapsed: false }, 40)).toEqual({ width: 360, collapsed: false });
    expect(snapSidebarDrag({ width: 320, collapsed: false }, -40)).toEqual({ width: 280, collapsed: false });
    expect(snapSidebarDrag({ width: SIDEBAR_MAX_WIDTH, collapsed: false }, 80)).toEqual({
      width: SIDEBAR_MAX_WIDTH,
      collapsed: false,
    });
  });

  it("persists collapsed separately from the last labeled width", () => {
    const setItem = vi.fn();
    saveSidebarCollapsed(true, { setItem });
    expect(setItem).toHaveBeenCalledWith(SIDEBAR_COLLAPSED_KEY, "1");
    saveSidebarCollapsed(false, { setItem });
    expect(setItem).toHaveBeenCalledWith(SIDEBAR_COLLAPSED_KEY, "0");
    expect(parseSidebarCollapsed("1")).toBe(true);
    expect(parseSidebarCollapsed("true")).toBe(true);
    expect(parseSidebarCollapsed("0")).toBe(false);
    expect(parseSidebarCollapsed(null)).toBe(false);
    expect(loadSidebarCollapsed({ getItem: () => "1" })).toBe(true);
    expect(loadSidebarCollapsed({ getItem: () => "0" })).toBe(false);
    expect(loadSidebarCollapsed({ getItem: () => { throw new Error("blocked"); } })).toBe(false);
  });

  it("round-trips collapsed section ids and survives bad storage", () => {
    const setItem = vi.fn();
    saveCollapsedSections(["section:Work", "section:Work", "unassigned"], { setItem });
    expect(setItem).toHaveBeenCalledWith(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(["section:Work", "unassigned"]));
    expect(loadCollapsedSections({ getItem: () => JSON.stringify(["unassigned", "unassigned"]) })).toEqual(["unassigned"]);
    expect(loadCollapsedSections({ getItem: () => "not-json" })).toEqual([]);
    expect(loadCollapsedSections({ getItem: () => { throw new Error("blocked"); } })).toEqual([]);
    expect(() => saveCollapsedSections(["unassigned"], { setItem: () => { throw new Error("blocked"); } })).not.toThrow();
  });

  it("steps Home/End/arrows across the rail snap without dropping the last labeled width", () => {
    expect(stepSidebarLayout({ width: 320, collapsed: false }, "Home")).toEqual({ width: 320, collapsed: true });
    expect(stepSidebarLayout({ width: 320, collapsed: true }, "End")).toEqual({
      width: SIDEBAR_MAX_WIDTH,
      collapsed: false,
    });
    expect(stepSidebarLayout({ width: SIDEBAR_MIN_WIDTH, collapsed: false }, "ArrowLeft")).toEqual({
      width: SIDEBAR_MIN_WIDTH,
      collapsed: true,
    });
    expect(stepSidebarLayout({ width: 230, collapsed: false }, "ArrowLeft")).toEqual({
      width: 220,
      collapsed: false,
    });
    expect(stepSidebarLayout({ width: 360, collapsed: true }, "ArrowRight")).toEqual({
      width: 360,
      collapsed: false,
    });
    expect(stepSidebarLayout({ width: 360, collapsed: true }, "ArrowLeft")).toBe(null);
    expect(stepSidebarLayout({ width: 320, collapsed: true }, "Home")).toBe(null);
    expect(stepSidebarLayout({ width: SIDEBAR_MAX_WIDTH, collapsed: false }, "End")).toBe(null);
    expect(stepSidebarLayout({ width: SIDEBAR_MAX_WIDTH, collapsed: false }, "ArrowRight")).toBe(null);
    expect(stepSidebarLayout({ width: 320, collapsed: false }, "ArrowRight")).toEqual({
      width: 330,
      collapsed: false,
    });
    expect(stepSidebarLayout({ width: 320, collapsed: false }, "ArrowUp")).toBe(null);
  });
});
