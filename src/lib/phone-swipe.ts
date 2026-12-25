import { sidebarOrderedItems, type SidebarOrder, type SidebarStartupBot, type SidebarStartupGroup } from "./sidebar-order";
import { SIDEBAR_INLINE_BREAKPOINT, type SidebarSide } from "./sidebar-preferences";
import { trackSetting } from "./usage-stats";

export const SWIPE_SLOP = 10;
export const SWIPE_EDGE = 24;
const SWIPE_DISTANCE = 0.3;
export const SWIPE_VELOCITY = 0.4;
export const SWIPE_MOTION_MS = 260;
// critically damped spring: fast start, no overshoot
export const SWIPE_SPRING = "cubic-bezier(0.22, 1, 0.36, 1)";
export const VIBRATION_KEY = "omb-vibration";

export type SwipeAxis = "x" | "y" | null;
export type SwipeStep = -1 | 0 | 1;

export const PHONE_QUERY = `(max-width: ${SIDEBAR_INLINE_BREAKPOINT - 0.02}px)`;
// Wider than any phone: a phone-layout sheet keeps this width, centered, in a narrow desktop window.
export const PHONE_SHEET_MAX = 448;

export function isPhone(win: typeof window = window): boolean {
  return win.matchMedia?.(PHONE_QUERY).matches ?? false;
}

export function reducedMotion(win: typeof window = window): boolean {
  return win.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** Ties go to y so a diagonal start keeps scrolling. */
export function lockAxis(dx: number, dy: number): SwipeAxis {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_SLOP) return null;
  return Math.abs(dx) > Math.abs(dy) ? "x" : "y";
}

/** Left swipe goes to the next bot, right swipe to the previous one. `velocity` is px/ms at release, `distance` the share of `width` a slow swipe needs. */
export function swipeStep(dx: number, velocity: number, width: number, distance = SWIPE_DISTANCE): SwipeStep {
  const fast = Math.abs(velocity) >= SWIPE_VELOCITY;
  if (fast && Math.sign(velocity) !== Math.sign(dx)) return 0;
  if (!(fast && Math.abs(dx) >= SWIPE_SLOP * 2) && Math.abs(dx) < width * distance) return 0;
  return dx < 0 ? 1 : -1;
}

/** The phone drawer closes toward its own edge on the same thresholds, measured against its width. */
export function drawerSwipeCloses(dx: number, velocity: number, width: number, side: SidebarSide): boolean {
  return swipeStep(dx, velocity, width) === (side === "left" ? 1 : -1);
}

/** The drawer follows the finger toward its edge only. */
export function drawerOffset(dx: number, side: SidebarSide): number {
  return side === "left" ? Math.min(0, dx) : Math.max(0, dx);
}

/** A phone bottom sheet closes downward on the same thresholds, measured against its height. */
export function sheetSwipeCloses(dy: number, velocity: number, height: number): boolean {
  return swipeStep(dy, velocity, height) === -1;
}

export const BUBBLE_ARM = 56;
export const BUBBLE_FOLLOW = 64;
export const BUBBLE_MAX = 96;
const BUBBLE_PAST_FOLLOW = 0.3;

export type BubbleSide = "right" | "left";

/** A room bubble follows the finger 1:1 to 64 px, then 0.3x, stopping at 96. Arms at 56 px; a side that isn't allowed doesn't move. */
export function bubbleSwipe(dx: number, allowed: Record<BubbleSide, boolean>): { offset: number; armed: BubbleSide | null } {
  const side: BubbleSide = dx < 0 ? "left" : "right";
  if (!allowed[side]) return { offset: 0, armed: null };
  const pull = Math.abs(dx);
  const travel = Math.min(BUBBLE_MAX, pull <= BUBBLE_FOLLOW ? pull : BUBBLE_FOLLOW + (pull - BUBBLE_FOLLOW) * BUBBLE_PAST_FOLLOW);
  return { offset: Math.sign(dx) * travel, armed: pull >= BUBBLE_ARM ? side : null };
}

/** Stops at both ends, no wrap. */
export function neighborId(ids: readonly string[], currentId: string, step: SwipeStep): string | null {
  const index = ids.indexOf(currentId);
  if (index < 0 || step === 0) return null;
  return ids[index + step] ?? null;
}

/** Rubber band past the first or last bot. */
export function dragOffset(dx: number, canMove: boolean): number {
  return canMove ? dx : dx / 3;
}

/** Swipe order: the sidebar's chats whatever search or folded sections hide; from an archived bot, the Archived list. */
export function swipeChatIds(
  bots: readonly SidebarStartupBot[],
  groups: readonly SidebarStartupGroup[],
  order: SidebarOrder,
  currentId: string | undefined,
): string[] {
  if (bots.some((bot) => bot.id === currentId && bot.hidden)) return bots.filter((bot) => bot.hidden).map((bot) => bot.id);
  return sidebarOrderedItems(bots, groups, order).map((item) => item.id);
}

export function swipeBlockedInput(target: Element): boolean {
  return Boolean(target.closest("input"));
}

export function swipeBlocked(target: EventTarget | null, startX: number, win: typeof window = window): boolean {
  if (startX < SWIPE_EDGE || startX > win.innerWidth - SWIPE_EDGE) return true;
  const selection = win.getSelection?.();
  if (selection && !selection.isCollapsed) return true;
  if (!(target instanceof win.Element)) return true;
  if (swipeBlockedInput(target) || target.closest('textarea, select, [contenteditable="true"], [data-orbit-composer-frame], [data-no-swipe]')) return true;
  // Tables and code blocks block only when they actually scroll sideways, via the overflow walk below.
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth) continue;
    const overflow = win.getComputedStyle(node).overflowX;
    if (overflow === "auto" || overflow === "scroll") return true;
  }
  return false;
}

// This session's choice wins; storage may not hold it (e.g. private browsing).
let sessionVibration: boolean | null = null;

export function vibrationEnabled(storage?: Pick<Storage, "getItem"> | null): boolean {
  if (sessionVibration !== null) return sessionVibration;
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    return target?.getItem(VIBRATION_KEY) !== "off";
  } catch {
    return true;
  }
}

export function saveVibration(on: boolean, storage?: Pick<Storage, "setItem"> | null): void {
  trackSetting("vibration", vibrationEnabled() ? "on" : "off", on ? "on" : "off", "settings", VIBRATION_KEY);
  sessionVibration = on;
  try {
    const target = storage === undefined ? (globalThis.localStorage ?? null) : storage;
    target?.setItem(VIBRATION_KEY, on ? "on" : "off");
  } catch {
    // Private browsing may reject localStorage; the toggle still works this session.
  }
}

export function hapticTick(win: typeof window = window, storage?: Pick<Storage, "getItem"> | null, pattern: VibratePattern = 10): void {
  if (!isPhone(win) || reducedMotion(win) || !vibrationEnabled(storage)) return;
  try {
    win.navigator.vibrate?.(pattern);
  } catch {
    /* ignore */
  }
}
