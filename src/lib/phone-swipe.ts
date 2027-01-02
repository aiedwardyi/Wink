import { sidebarOrderedItems, type SidebarOrder, type SidebarStartupBot, type SidebarStartupGroup } from "./sidebar-order";
import { SIDEBAR_INLINE_BREAKPOINT, type SidebarSide } from "./sidebar-preferences";
import { trackSetting } from "./usage-stats";
import { reducedMotion, swipeStep } from "./swipe-motion";
export { SWIPE_SLOP, SWIPE_EDGE, SWIPE_VELOCITY, SWIPE_MOTION_MS, SWIPE_SPRING, dragOffset, lockAxis, neighborId, reducedMotion, swipeBlocked, swipeBlockedInput, swipeStep, type SwipeAxis, type SwipeStep } from "./swipe-motion";

export const VIBRATION_KEY = "omb-vibration";

export const PHONE_QUERY = `(max-width: ${SIDEBAR_INLINE_BREAKPOINT - 0.02}px)`;
// Wider than any phone: a phone-layout sheet keeps this width, centered, in a narrow desktop window.
export const PHONE_SHEET_MAX = 448;

export function isPhone(win: typeof window = window): boolean {
  return win.matchMedia?.(PHONE_QUERY).matches ?? false;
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
