import { reducedMotion } from "./reduced-motion";

export const SWIPE_SLOP = 10;
export const SWIPE_EDGE = 24;
const SWIPE_DISTANCE = 0.3;
export const SWIPE_VELOCITY = 0.4;
export const SWIPE_MOTION_MS = 260;
// critically damped spring: fast start, no overshoot
export const SWIPE_SPRING = "cubic-bezier(0.22, 1, 0.36, 1)";
export const FLICK_STILL_MS = 100;

export type SwipeAxis = "x" | "y" | null;
export type SwipeStep = -1 | 0 | 1;

export { reducedMotion };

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

// Settings accepts starts at either edge, unlike chat navigation.
export const settingsSwipeBlocked = (target: Element) => Boolean(target.closest('[role="slider"], .dial-stage, [data-mi-zoom]')) || swipeBlocked(target, window.innerWidth / 2);

/** Chromium starts a motion from the style it kept at the last one, so a page switched off behind a picture since then slides in dead to touch.
 * A write to the page's own style makes it look again. */
function dropKeptStyle({ style }: Partial<ElementCSSInlineStyle>) {
  if (!style) return;
  const { willChange } = style;
  style.willChange = willChange === "auto" ? "" : "auto";
  style.willChange = willChange;
}

export function slidePage(node: Element & Partial<ElementCSSInlineStyle>, from: number, to: number, opacity = 1) {
  if (reducedMotion() || !("animate" in node)) return;
  dropKeptStyle(node);
  return node.animate(
    [{ transform: `translateX(${from}px)`, opacity }, { transform: `translateX(${to}px)`, opacity: 1 }],
    { duration: SWIPE_MOTION_MS, easing: SWIPE_SPRING },
  );
}
