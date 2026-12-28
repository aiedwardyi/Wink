import { useLayoutEffect, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";
import { dragOffset, FLICK_STILL_MS, lockAxis, reducedMotion, settingsSwipeBlocked, slidePage, swipeStep } from "./swipe-motion";

export type Step = -1 | 1;
export type Turn = { page: HTMLElement; next?: HTMLElement | null; open?: () => void };
type Drag = { x: number; y: number; lastX: number; lastT: number; velocity: number; width: number; reduced: boolean; turn?: Turn & { step: Step } };

/** A missing turn leaves the drag to the enclosing pane. A turn without a destination pulls back at the end of the row. */
export function useTabSlide(panel: RefObject<HTMLElement | null>, active: string | null, turn: (step: Step) => Turn | undefined, moving?: (on: boolean) => void, tick?: () => void) {
  const pick = useRef(turn);
  useLayoutEffect(() => { pick.current = turn; });

  useLayoutEffect(() => {
    const node = panel.current;
    if (!node || !active) return;
    let drag: Drag | null = null;
    let animations: Animation[] = [];
    const clear = () => {
      const pair = drag?.turn;
      drag = null;
      for (const animation of animations) animation.cancel();
      animations = [];
      if (!pair) return;
      for (const page of [pair.page, pair.next]) {
        if (!page) continue;
        page.style.removeProperty("transform");
        page.style.removeProperty("will-change");
        page.removeAttribute("data-swiping");
      }
      moving?.(false);
    };
    const offset = (at: Drag, turn: Turn & { step: Step }) => {
      const dx = at.lastX - at.x;
      return dragOffset(turn.step === 1 ? Math.min(0, dx) : Math.max(0, dx), Boolean(turn.open));
    };
    const finish = (commit: boolean, event: TouchEvent) => {
      const done = drag;
      if (animations.length) return;
      if (!done?.turn) { drag = null; return; }
      if (event.cancelable && event.type !== "touchstart") event.preventDefault();
      const { page, next, step, open } = done.turn;
      const velocity = event.timeStamp - done.lastT > FLICK_STILL_MS ? 0 : done.velocity;
      const goes = commit && open && swipeStep(done.lastX - done.x, velocity, done.width) === step;
      const land = () => {
        if (drag !== done) return;
        clear();
        if (goes) { tick?.(); open(); }
      };
      if (done.reduced) { land(); return; }
      const from = offset(done, done.turn);
      const to = goes ? -step * done.width : 0;
      const slide = (el: HTMLElement, start: number) => {
        const animation = slidePage(el, from + start, to + start);
        if (animation) animations.push(animation);
      };
      slide(page, 0);
      if (next) slide(next, step * done.width);
      if (!animations.length) { land(); return; }
      void Promise.all(animations.map(each => each.finished)).then(() => flushSync(land), () => { if (drag === done) clear(); });
    };
    const start = (event: TouchEvent) => {
      if (animations.length) return;
      if (drag?.turn) { finish(false, event); return; }
      drag = null;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || !touch || !(event.target instanceof Element) || settingsSwipeBlocked(event.target) || event.target.closest("video")) return;
      if (event.target.closest("img") && !event.target.closest("[data-show-media], .show-stage")) return;
      drag = { x: touch.clientX, y: touch.clientY, lastX: touch.clientX, lastT: event.timeStamp, velocity: 0, width: node.clientWidth || window.innerWidth, reduced: reducedMotion() };
    };
    const move = (event: TouchEvent) => {
      if (!drag || animations.length) return;
      if (event.touches.length !== 1) { finish(false, event); return; }
      const touch = event.touches[0]!;
      const dx = touch.clientX - drag.x;
      if (!drag.turn) {
        const selection = window.getSelection();
        const axis = lockAxis(dx, touch.clientY - drag.y);
        if (!event.cancelable || event.defaultPrevented || selection && !selection.isCollapsed || axis === "y") { drag = null; return; }
        if (!axis) return;
        const step = dx < 0 ? 1 : -1;
        const pair = pick.current(step);
        if (!pair) { drag = null; return; }
        drag.turn = { ...pair, step };
        if (!drag.reduced) {
          for (const page of [pair.page, pair.next]) {
            if (!page) continue;
            page.style.willChange = "transform";
            page.setAttribute("data-swiping", "");
          }
          moving?.(true);
        }
      }
      if (event.cancelable) event.preventDefault();
      const dt = event.timeStamp - drag.lastT;
      if (dt > 0) drag.velocity = (touch.clientX - drag.lastX) / dt;
      drag.lastX = touch.clientX;
      drag.lastT = event.timeStamp;
      if (drag.reduced) return;
      const x = offset(drag, drag.turn);
      const { page, next, step } = drag.turn;
      page.style.transform = `translate3d(${x}px, 0, 0)`;
      if (next) next.style.transform = `translate3d(${x + step * drag.width}px, 0, 0)`;
    };
    const end = (event: TouchEvent) => finish(true, event);
    const cancel = (event: TouchEvent) => finish(false, event);
    const resize = () => { if (drag && (node.clientWidth || window.innerWidth) !== drag.width) clear(); };
    node.addEventListener("touchstart", start, { passive: true });
    node.addEventListener("touchmove", move, { passive: false });
    node.addEventListener("touchend", end, { passive: false });
    node.addEventListener("touchcancel", cancel);
    window.addEventListener("resize", resize);
    return () => {
      node.removeEventListener("touchstart", start);
      node.removeEventListener("touchmove", move);
      node.removeEventListener("touchend", end);
      node.removeEventListener("touchcancel", cancel);
      window.removeEventListener("resize", resize);
      clear();
    };
  }, [panel, active, moving, tick]);
}
