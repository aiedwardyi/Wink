import { useEffect, useState } from "react";
import { z } from "zod";

import { UNASSIGNED_SECTION_ID, type SidebarOrder } from "./sidebar-order";
import { CHAT_MIN_WIDTH } from "./pane-width";
import { trackSetting } from "./usage-stats";
import { CREATED_SECTION_LIMIT, isUnassignedSection } from "../../shared/section-names";

export type SidebarDensity = "comfortable" | "compact" | "icons";
export type SidebarSide = "left" | "right";

export type SidebarLayout = {
  collapsed: boolean;
  width: number;
};

export const SIDEBAR_WIDTH_KEY = "openmausbot.sidebarWidth";
export const SIDEBAR_COLLAPSED_KEY = "openmausbot.sidebarCollapsed";
export const SIDEBAR_COLLAPSED_SECTIONS_KEY = "openmausbot.sidebarCollapsedSections.v1";
export const SIDEBAR_SIDE_KEY = "openmausbot.sidebarSide";
/** Fired on the same window that just saved the side, since `storage` events never do. */
export const SIDEBAR_SIDE_EVENT = "orbit-sidebar-side";
export const SIDEBAR_SECTION_ORDER_KEY = "openmausbot.sidebarSectionOrder.v1";
export const SIDEBAR_ORDER_KEY = "openmausbot.sidebarOrder.v1";
export const SIDEBAR_EXTRA_SECTIONS_KEY = "openmausbot.sidebarExtraSections.v1";
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 480;
export const SIDEBAR_DEFAULT_WIDTH = 320;
export const SIDEBAR_COLLAPSED_WIDTH = 64;
export const SIDEBAR_SNAP_DISTANCE = 24;
const SIDEBAR_WIDTH_STEP = 10;
/** Below this the sidebar is a drawer over the chat, so its width never squeezes the column. */
export const SIDEBAR_INLINE_BREAKPOINT = 768;
export { CHAT_MIN_WIDTH };
/** Mirrors the `w-[400px]` on SettingsPanel's aside; a test keeps the two in step. */
export const DETAILS_PANEL_WIDTH = 400;

export function clampSidebarWidth(value: number): number {
  if (!Number.isFinite(value)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(value)));
}

export function displaySidebarWidth(layout: SidebarLayout): number {
  return layout.collapsed ? SIDEBAR_COLLAPSED_WIDTH : layout.width;
}

/** Bot details renders for a bot only, so a selected room must reserve nothing.
 * Selecting a room leaves settingsOpen set while the panel unmounts. */
export function dockedDetailsWidth(settingsOpen: boolean, selectedIsGroup: boolean, botCount: number): number {
  return settingsOpen && !selectedIsGroup && botCount > 0 ? DETAILS_PANEL_WIDTH : 0;
}

/** The saved width, given up only as far as the chat column needs, or as the drawer's screen is wide.
 * A docked aside takes it from the same viewport, so it belongs in the budget. */
export function fitSidebarWidth(width: number, viewportWidth: number, asideWidth = 0): number {
  if (!Number.isFinite(viewportWidth)) return width;
  if (viewportWidth < SIDEBAR_INLINE_BREAKPOINT) return Math.min(width, viewportWidth);
  const aside = Number.isFinite(asideWidth) ? Math.max(0, asideWidth) : 0;
  return Math.min(width, Math.max(SIDEBAR_MIN_WIDTH, viewportWidth - CHAT_MIN_WIDTH - aside));
}

export function snapSidebarDrag(drag: SidebarLayout, deltaX: number): SidebarLayout {
  if (drag.collapsed) {
    if (deltaX >= SIDEBAR_SNAP_DISTANCE) return { collapsed: false, width: drag.width };
    return { collapsed: true, width: drag.width };
  }
  const proposed = drag.width + deltaX;
  if (proposed <= SIDEBAR_MIN_WIDTH - SIDEBAR_SNAP_DISTANCE) {
    return { collapsed: true, width: drag.width };
  }
  return { collapsed: false, width: clampSidebarWidth(proposed) };
}

export function stepSidebarLayout(layout: SidebarLayout, key: string): SidebarLayout | null {
  let next: SidebarLayout;
  if (key === "Home") next = { collapsed: true, width: layout.width };
  else if (key === "End") next = { collapsed: false, width: SIDEBAR_MAX_WIDTH };
  else if (key === "ArrowLeft") {
    if (layout.collapsed) return null;
    next = layout.width <= SIDEBAR_MIN_WIDTH
      ? { collapsed: true, width: layout.width }
      : { collapsed: false, width: clampSidebarWidth(layout.width - SIDEBAR_WIDTH_STEP) };
  } else if (key === "ArrowRight") {
    next = layout.collapsed
      ? { collapsed: false, width: layout.width }
      : { collapsed: false, width: clampSidebarWidth(layout.width + SIDEBAR_WIDTH_STEP) };
  } else {
    return null;
  }
  if (next.collapsed === layout.collapsed && next.width === layout.width) return null;
  return next;
}

export function restoreSidebarDragWidth(drag: SidebarLayout | null): SidebarLayout | null {
  return drag ? { width: drag.width, collapsed: drag.collapsed } : null;
}

export function parseSidebarWidth(value: string | null): number {
  if (value == null || value.trim() === "") return SIDEBAR_DEFAULT_WIDTH;
  return clampSidebarWidth(Number(value));
}

export function parseSidebarCollapsed(value: string | null): boolean {
  return value === "1" || value === "true";
}

export function loadSidebarWidth(storage?: Pick<Storage, "getItem"> | null): number {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    return parseSidebarWidth(target?.getItem(SIDEBAR_WIDTH_KEY) ?? null);
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

export function saveSidebarWidth(
  width: number,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    target?.setItem(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)));
  } catch {
    // Same localStorage failure mode as density — width still applies this session.
  }
}

export function loadSidebarCollapsed(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    return parseSidebarCollapsed(target?.getItem(SIDEBAR_COLLAPSED_KEY) ?? null);
  } catch {
    return false;
  }
}

export function saveSidebarCollapsed(
  collapsed: boolean,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    target?.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // Same localStorage failure mode as width — collapse still applies this session.
  }
}

export function loadCollapsedSections(storage?: Pick<Storage, "getItem"> | null): string[] {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    return parseStringList(target?.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY) ?? null);
  } catch {
    return [];
  }
}

export function saveCollapsedSections(
  ids: string[],
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    const safe = [...new Set(ids.filter((id) => id.length > 0))].slice(0, 100);
    target?.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(safe));
  } catch {
    // Same localStorage failure mode as collapsed - sections still fold this session.
  }
}

export function loadExtraSections(storage?: Pick<Storage, "getItem"> | null): string[] {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    return parseSectionNames(target?.getItem(SIDEBAR_EXTRA_SECTIONS_KEY) ?? null);
  } catch {
    return [];
  }
}

export function saveExtraSections(
  names: string[],
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    const safe = [...new Set(names.map((name) => name.trim()).filter((name) => !isUnassignedSection(name)))].slice(0, CREATED_SECTION_LIMIT);
    target?.setItem(SIDEBAR_EXTRA_SECTIONS_KEY, JSON.stringify(safe));
  } catch {
    // Same localStorage failure mode as collapsed - sections still show this session.
  }
}

export function parseSidebarSide(value: string | null): SidebarSide {
  return value === "right" ? "right" : "left";
}

export function loadSidebarSide(storage?: Pick<Storage, "getItem"> | null): SidebarSide {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    return parseSidebarSide(target?.getItem(SIDEBAR_SIDE_KEY) ?? null);
  } catch {
    return "left";
  }
}

export function saveSidebarSide(
  side: SidebarSide,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  trackSetting("sidebarSide", loadSidebarSide(), side, "settings", SIDEBAR_SIDE_KEY);
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    target?.setItem(SIDEBAR_SIDE_KEY, side);
  } catch {
    // Same localStorage failure mode as collapsed - side still applies this session.
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SIDEBAR_SIDE_EVENT));
}

/** Reads the saved side and stays in sync with settings changes, since a
 * `storage` event never fires on the window that made the change. */
export function useSidebarSide(): SidebarSide {
  const [side, setSide] = useState<SidebarSide>(() => loadSidebarSide());
  useEffect(() => {
    const onSideChange = () => setSide(loadSidebarSide());
    window.addEventListener(SIDEBAR_SIDE_EVENT, onSideChange);
    return () => window.removeEventListener(SIDEBAR_SIDE_EVENT, onSideChange);
  }, []);
  return side;
}

function parseStringList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = z.array(z.string().min(1).max(240)).safeParse(JSON.parse(raw));
    return parsed.success ? [...new Set(parsed.data)].slice(0, 100) : [];
  } catch {
    return [];
  }
}

function parseSectionNames(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = z.array(z.string().min(1).max(60)).safeParse(JSON.parse(raw));
    return parsed.success ? [...new Set(parsed.data.map((name) => name.trim()).filter((name) => !isUnassignedSection(name)))].slice(0, CREATED_SECTION_LIMIT) : [];
  } catch {
    return [];
  }
}

function parseSidebarOrder(raw: string | null): SidebarOrder | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as { sectionOrder?: unknown; itemOrder?: unknown; pinnedOrder?: unknown };
    const sectionOrder = Array.isArray(record.sectionOrder)
      ? [...new Set(record.sectionOrder.filter((id): id is string => typeof id === "string" && id.length > 0))].slice(0, 100)
      : [];
    const itemOrder: Record<string, string[]> = {};
    if (record.itemOrder && typeof record.itemOrder === "object" && !Array.isArray(record.itemOrder)) {
      for (const [sectionId, rawItems] of Object.entries(record.itemOrder)) {
        if (sectionId.length === 0 || !Array.isArray(rawItems)) continue;
        const items = rawItems.filter((id): id is string => typeof id === "string" && id.length > 0);
        itemOrder[sectionId] = [...new Set(items)];
      }
    }
    const pinned = z.array(z.string().min(1)).safeParse(record.pinnedOrder);
    if (!pinned.success) return { sectionOrder, itemOrder };
    return { sectionOrder, itemOrder, pinnedOrder: [...new Set(pinned.data)].slice(0, 100) };
  } catch {
    return null;
  }
}

export function loadSidebarOrder(storage?: Pick<Storage, "getItem"> | null): SidebarOrder {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    const current = parseSidebarOrder(target?.getItem(SIDEBAR_ORDER_KEY) ?? null);
    if (current) return current;
    return { sectionOrder: parseStringList(target?.getItem(SIDEBAR_SECTION_ORDER_KEY) ?? null), itemOrder: {} };
  } catch {
    return { sectionOrder: [], itemOrder: {} };
  }
}

export function saveSidebarOrder(
  order: SidebarOrder,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    const sectionOrder = [...new Set(order.sectionOrder.filter((id) => id.length > 0))].slice(0, 100);
    const itemOrder: Record<string, string[]> = {};
    for (const [sectionId, ids] of Object.entries(order.itemOrder)) {
      if (!sectionId) continue;
      itemOrder[sectionId] = [...new Set(ids.filter((id) => id.length > 0))];
    }
    const pinnedOrder = order.pinnedOrder && [...new Set(order.pinnedOrder.filter((id) => id.length > 0))].slice(0, 100);
    target?.setItem(SIDEBAR_ORDER_KEY, JSON.stringify({ sectionOrder, itemOrder, pinnedOrder }));
    // Keep the pre-v1.0.25 section preference readable by older builds.
    target?.setItem(
      SIDEBAR_SECTION_ORDER_KEY,
      JSON.stringify(sectionOrder.filter((id) => id !== UNASSIGNED_SECTION_ID)),
    );
  } catch {
    // The in-memory React state still makes ordering useful this session.
  }
}
