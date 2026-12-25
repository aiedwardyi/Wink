import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";

import { lockAxis, reducedMotion, SWIPE_MOTION_MS, SWIPE_SPRING, swipeStep, type SwipeAxis } from "./phone-swipe";
import { FLICK_STILL_MS } from "./use-phone-swipe";

const DISTANCE = 0.25;
// a touchpad never tells that the fingers left, so a pause in its wheel events ends the drag
const WHEEL_STILL_MS = 150;
// details: the raw error text in it stays selectable
const CONTROL = "button, a, details";
const STYLE = ["translate", "will-change", "pointer-events"];

type Drag = { x: number; y: number; lastX: number; lastT: number; velocity: number; axis: SwipeAxis; from: number; control: boolean };

/** Slides `ref` away left or right with a mouse, a finger or two fingers on a touchpad, then calls `close`; without `close` it stays put. A drag ends when `about`, what the card says, changes under it. */
export function useSlideAway(ref: RefObject<HTMLElement | null>, close: (() => void) | undefined, about: string): void {
  const latest = useRef(close);
  useLayoutEffect(() => { latest.current = close; });
  const drop = useRef(() => {});
  useLayoutEffect(() => () => drop.current(), [about]);
  const slides = close !== undefined;

  useEffect(() => {
    const card = ref.current;
    if (!card || !slides) return;
    let drag: Drag | null = null;
    let wheel: { x: number; y: number } | null = null;
    let still: ReturnType<typeof setTimeout> | undefined;
    let motion: Animation | undefined;
    let leaving: (() => void) | undefined;
    let swallow = false;
    // the rest of a dropped touchpad drag moves nothing
    let spent = false;
    let unbind = () => {};

    const clear = () => {
      motion?.cancel();
      motion = undefined;
      for (const key of STYLE) card.style.removeProperty(key);
    };
    const settle = (from: number, to: number, done: () => void) => {
      if (reducedMotion() || !card.animate) { done(); return; }
      motion = card.animate(
        [{ translate: `${from}px`, opacity: 1 }, { translate: `${to}px`, opacity: to ? 0 : 1 }],
        { duration: SWIPE_MOTION_MS, easing: SWIPE_SPRING, fill: "forwards" },
      );
      // cancel() rejects finished
      motion.finished.then(done, () => {});
    };
    const begin = (x: number, y: number, at: number, control: boolean) => {
      let from = 0;
      if (!control) {
        // a card on its way back is caught where it is
        from = Number.parseFloat(getComputedStyle(card).translate) || 0;
        clear();
        if (from) card.style.translate = `${from}px`;
      }
      drag = { x, y, lastX: x, lastT: at, velocity: 0, axis: null, from, control };
    };
    const move = (x: number, y: number, at: number) => {
      if (!drag) return;
      const dt = at - drag.lastT;
      if (dt > 0) drag.velocity = (x - drag.lastX) / dt;
      drag.lastX = x;
      drag.lastT = at;
      drag.axis ??= lockAxis(x - drag.x, y - drag.y);
      if (drag.axis !== "x" || drag.control || reducedMotion()) return;
      card.style.willChange = "translate";
      card.style.translate = `${drag.from + x - drag.x}px`;
    };
    const release = (commit: boolean, at = 0) => {
      const done = drag;
      drag = wheel = null;
      clearTimeout(still);
      unbind();
      if (!done) return;
      swallow = done.axis !== null;
      if (done.control) return;
      const x = done.axis === "x" ? done.from + done.lastX - done.x : done.from;
      const velocity = at - done.lastT > FLICK_STILL_MS ? 0 : done.velocity;
      const step = commit && done.axis === "x" ? swipeStep(x, velocity, card.offsetWidth, DISTANCE) : 0;
      if (!step) {
        if (x) settle(x, 0, clear);
        return;
      }
      // the close of the card that was let go, though another may take its place meanwhile
      const shut = leaving = latest.current!;
      card.style.pointerEvents = "none";
      settle(x, x - step * card.offsetWidth, () => {
        leaving = undefined;
        flushSync(shut);
        // the next card can reuse this element
        clear();
      });
    };

    const rest = () => {
      clearTimeout(still);
      still = setTimeout(() => { spent = false; }, WHEEL_STILL_MS);
    };
    drop.current = () => {
      if (!drag) return;
      spent = wheel !== null;
      release(false);
      if (spent) rest();
    };
    const hold = (id: number) => {
      try { card.setPointerCapture(id); } catch { /* Synthetic pointers have no capture. */ }
    };

    const onDown = (event: PointerEvent) => {
      if (leaving) return;
      // a second finger lets go, and so does a press during a touchpad's drag
      release(false, event.timeStamp);
      if (!event.isPrimary) return;
      swallow = false;
      if (event.button !== 0 || !(event.target instanceof Element)) return;
      const control = event.target.closest(CONTROL) !== null;
      begin(event.clientX, event.clientY, event.timeStamp, control);
      const id = event.pointerId;
      // held from the press on, a button would lose its click, so there only once it is a drag
      if (!control) hold(id);
      const onMove = (next: PointerEvent) => {
        if (next.pointerId !== id) return;
        const began = drag?.axis;
        move(next.clientX, next.clientY, next.timeStamp);
        if (control && !began && drag?.axis) hold(id);
      };
      const onUp = (up: PointerEvent) => { if (up.pointerId === id) release(true, up.timeStamp); };
      const onCancel = (cancel: PointerEvent) => { if (cancel.pointerId === id) release(false); };
      // a touch leaves the element it pressed for the card
      const onLost = (lost: PointerEvent) => { if (lost.target === card) onCancel(lost); };
      const onOther = (other: PointerEvent) => { if (other !== event) release(false); };
      const onBlur = () => release(false);
      const prevent = (start: Event) => { if (!control) start.preventDefault(); };
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onCancel);
      document.addEventListener("lostpointercapture", onLost);
      document.addEventListener("pointerdown", onOther);
      window.addEventListener("blur", onBlur);
      document.addEventListener("selectstart", prevent);
      document.addEventListener("dragstart", prevent);
      unbind = () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onCancel);
        document.removeEventListener("lostpointercapture", onLost);
        document.removeEventListener("pointerdown", onOther);
        window.removeEventListener("blur", onBlur);
        document.removeEventListener("selectstart", prevent);
        document.removeEventListener("dragstart", prevent);
      };
    };
    const onWheel = (event: WheelEvent) => {
      if (leaving || event.ctrlKey || (drag && !wheel)) return;
      if (spent) { rest(); return; }
      if (!wheel) {
        wheel = { x: 0, y: 0 };
        begin(0, 0, event.timeStamp, false);
      }
      wheel.x -= event.deltaX;
      wheel.y -= event.deltaY;
      move(wheel.x, wheel.y, event.timeStamp);
      const { axis, from, lastT } = drag!;
      if (axis === "x") event.preventDefault();
      if (axis === "x" && Math.abs(from + wheel.x) >= card.offsetWidth) { release(true, lastT); return; }
      clearTimeout(still);
      still = setTimeout(() => release(true, lastT), WHEEL_STILL_MS);
    };
    const onClick = (event: MouseEvent) => {
      // detail 0 is the keyboard's
      if (!leaving && !(swallow && event.detail)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    card.addEventListener("pointerdown", onDown);
    card.addEventListener("wheel", onWheel, { passive: false });
    card.addEventListener("click", onClick, true);
    return () => {
      card.removeEventListener("pointerdown", onDown);
      card.removeEventListener("wheel", onWheel);
      card.removeEventListener("click", onClick, true);
      drop.current = () => {};
      clearTimeout(still);
      unbind();
      clear();
      // replaced on its way out: it was still put away
      leaving?.();
    };
  }, [ref, slides]);
}
