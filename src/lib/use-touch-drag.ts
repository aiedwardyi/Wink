import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { hapticTick } from "./phone-swipe";
import { guardMenuTouch, scrollsAnchor, type HoldMenu } from "./use-hold-menu";

export const LONG_PRESS_MS = 400;
export const LONG_PRESS_SLOP = 8;
/** Under an open menu a row moves only once the finger has left it and come this far: a thumb rolls less when it lets go, and the middle of the next row is further. */
export const MENU_SLOP = 24;
const SCROLL_EDGE = 48;
const SCROLL_STEP = 10;
export const LIFT_SCALE = 1.03;
const LIFTED_STYLE: Record<string, string> = {
  position: "relative",
  // under the z-10 drop marker, so the target edge stays visible beneath the finger
  "z-index": "5",
  scale: String(LIFT_SCALE),
  background: "var(--color-panel)",
  "border-radius": "12px",
  "box-shadow": "0 8px 24px rgb(0 0 0 / 0.35)",
  "pointer-events": "none",
  // own layer, so following the finger doesn't re-raster the blurred shadow every frame
  "will-change": "translate",
  transition: "scale var(--motion-moderate) var(--ease-standard), box-shadow var(--motion-moderate) var(--ease-standard)",
};
const LIST_STYLE = ["user-select", "-webkit-user-select", "-webkit-touch-callout"];
// one overlay moved by translate: marking the target itself relaid out and repainted the page per row crossed
const MARKER_STYLE: Record<string, string> = {
  position: "absolute",
  top: "0",
  left: "0",
  "z-index": "10",
  "pointer-events": "none",
  "border-radius": "9999px",
  background: "var(--color-accent)",
  "will-change": "translate, opacity",
  opacity: "0",
};
const MARK_INSET: Record<TouchDropMark, number> = { top: 8, bottom: 8, into: 4 };
const MARK_HEIGHT: Record<TouchDropMark, number> = { top: 2, bottom: 2, into: 4 };

export type TouchDropMark = "top" | "bottom" | "into";

// how far before an end a lifted row starts to slow
const GIVE = 24;
export type Travel = [min: number, max: number];

/** How far up and down a lifted node may be translated, scale included: past the top its scroller clips it, past the bottom it grows the scroller, whose edge scroll then chases it and whose new scrollbar rewraps every row. */
export function travel(node: HTMLElement, scroller: HTMLElement | null): Travel {
  if (!scroller) return [-Infinity, Infinity];
  const box = scroller.getBoundingClientRect();
  const rect = node.getBoundingClientRect();
  const top = rect.top - box.top - scroller.clientTop + scroller.scrollTop;
  const grow = (rect.height * (LIFT_SCALE - 1)) / 2;
  return [grow - top, scroller.scrollHeight - top - rect.height - grow];
}

/** Follows `dy`, then slows into either end of `travel` instead of stopping dead there. */
export function soften(dy: number, [min, max]: Travel) {
  const sign = dy < 0 ? -1 : 1;
  // the give never reaches back past the resting spot, so a lift alone never moves the row
  const end = Math.max(0, dy < 0 ? -min : max);
  const give = Math.min(GIVE, end);
  const start = end - give;
  const d = sign * dy - start;
  return d > 0 ? sign * (start + (give && give * (1 - Math.exp(-d / give)))) : dy;
}

export type TouchDragHandlers = {
  /** The element to lift for a pressed `selector` match, or null when it can't move. */
  lift: (pressed: HTMLElement) => HTMLElement | null;
  /** The element to mark with `data-touch-drop` and the drop marker, so a move never re-renders the list. */
  over: (target: Element | null, y: number) => [HTMLElement, TouchDropMark] | null;
  drop: (target: Element | null, y: number) => void;
  cancel: () => void;
  /** The window or the browser took a row that had moved; without it that cancels. */
  leave?: () => void;
  /** The element that really scrolls, when it is not the list. */
  scroller?: () => HTMLElement | null;
  /** A press starting here is the control's own, never a drag. */
  skip?: string;
  /** Holds the no-select styles on the pressed node, so a touch that only scrolls never restyles the whole list. */
  selectPressed?: boolean;
  holdMenu?: HoldMenu;
};

type Press = {
  pressed: HTMLElement;
  lifted: HTMLElement | null;
  x: number;
  y: number;
  lastX: number;
  lastY: number;
  scrollTop: number;
  travel: Travel;
  moved: boolean;
  menu: boolean;
  menuDismissed: boolean;
  dirty: boolean;
  restoreStyle: () => void;
  marked: [HTMLElement, TouchDropMark] | null;
  marker: HTMLElement | null;
  // in scroll content coordinates, dropped when the list's DOM changes
  targets: { el: HTMLElement; left: number; right: number; top: number; bottom: number }[] | null;
  timer: ReturnType<typeof setTimeout>;
  frame: number;
  unbind: () => void;
};

/** Long-press then drag for touch inside the returned scroll list ref; mouse and pen never start it. Moves aim at the innermost `targets` match. */
export function useTouchDrag(selector: string, targets: string, handlers: TouchDragHandlers): (node: HTMLElement | null) => void {
  const [list, setList] = useState<HTMLElement | null>(null);
  const listRef = useCallback((node: HTMLElement | null) => setList(node), []);
  const latest = useRef(handlers);
  const aimAgain = useRef(() => {});
  useLayoutEffect(() => {
    latest.current = handlers;
    aimAgain.current();
  });

  useEffect(() => {
    if (!list) return;
    let press: Press | null = null;
    let clearTouchTail: (() => void) | undefined;
    const hit = (x: number, y: number) => {
      const target = list.ownerDocument.elementFromPoint(x, y);
      return target && list.contains(target) ? target : null;
    };
    // not elementFromPoint: it walks every layer painted after the point, so rows high in a long list lagged
    const under = (current: Press, x: number, y: number) => {
      const box = list.getBoundingClientRect();
      if (x < box.left || x >= box.right || y < box.top || y >= box.bottom) return null;
      current.targets ??= [...list.querySelectorAll<HTMLElement>(targets)]
        .filter((el) => !current.lifted?.contains(el))
        .map((el) => {
          const rect = el.getBoundingClientRect();
          return { el, left: rect.left, right: rect.right, top: rect.top + list.scrollTop, bottom: rect.bottom + list.scrollTop };
        });
      const top = y + list.scrollTop;
      // innermost wins: a descendant always follows its ancestor
      for (let i = current.targets.length - 1; i >= 0; i--) {
        const target = current.targets[i]!;
        if (x >= target.left && x < target.right && top >= target.top && top < target.bottom) return target.el;
      }
      return null;
    };
    const observer = new MutationObserver(() => {
      if (press) press.targets = null;
    });
    const scroller = () => latest.current.scroller?.() ?? list;
    const follow = (current: Press) => {
      current.lifted?.style.setProperty("translate", `0 ${soften(current.lastY - current.y + scroller().scrollTop - current.scrollTop, current.travel)}px`);
    };
    const draw = (marker: HTMLElement, next: [HTMLElement, TouchDropMark] | null) => {
      // an unchanged write can still invalidate paint, and most crossings only move the marker
      const set = (key: string, value: string) => {
        if (marker.style.getPropertyValue(key) !== value) marker.style.setProperty(key, value);
      };
      if (!next) {
        set("opacity", "0");
        return;
      }
      const [el, mark] = next;
      const box = list.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      const top = rect.top - box.top - list.clientTop + list.scrollTop;
      const y = mark === "bottom" ? top + rect.height - MARK_HEIGHT[mark] : top;
      set("width", `${rect.width - 2 * MARK_INSET[mark]}px`);
      set("height", `${MARK_HEIGHT[mark]}px`);
      set("translate", `${rect.left - box.left - list.clientLeft + MARK_INSET[mark]}px ${y}px`);
      set("box-shadow", mark === "into" ? "0 0 8px color-mix(in oklab, var(--color-accent) 60%, transparent)" : "none");
      set("opacity", "1");
    };
    const aim = (current: Press) => {
      const next = latest.current.over(under(current, current.lastX, current.lastY), current.lastY);
      if (next?.[0] === current.marked?.[0] && next?.[1] === current.marked?.[1]) return;
      current.marked?.[0].removeAttribute("data-touch-drop");
      next?.[0].setAttribute("data-touch-drop", next[1]);
      current.marked = next;
      if (current.marker) draw(current.marker, next);
    };
    // the owner learns what it lifted only with its next render
    aimAgain.current = () => {
      if (press) press.dirty = true;
    };
    const release = () => {
      const done = press;
      if (!done) return null;
      press = null;
      clearTimeout(done.timer);
      if (done.menu) list.ownerDocument.defaultView?.removeEventListener("scroll", onScroll, true);
      cancelAnimationFrame(done.frame);
      done.unbind();
      observer.disconnect();
      done.marked?.[0].removeAttribute("data-touch-drop");
      if (done.marker) {
        done.marker.remove();
        list.style.removeProperty("position");
      }
      if (done.lifted) {
        for (const key of [...Object.keys(LIFTED_STYLE), "translate"]) done.lifted.style.removeProperty(key);
        done.lifted.removeAttribute("data-touch-lifted");
      }
      done.restoreStyle();
      return done;
    };
    // one hit test and style write per frame, however many touchmoves arrive
    const tick = () => {
      if (!press?.lifted) return;
      const box = scroller();
      const rect = box.getBoundingClientRect();
      // a pickup that starts inside the edge band must not scroll before the finger moves
      const step = !press.moved ? 0 : press.lastY < rect.top + SCROLL_EDGE ? -SCROLL_STEP : press.lastY > rect.bottom - SCROLL_EDGE ? SCROLL_STEP : 0;
      const before = box.scrollTop;
      if (step) box.scrollTop += step;
      if (press.dirty || box.scrollTop !== before) {
        press.dirty = false;
        aim(press);
        follow(press);
      }
      press.frame = requestAnimationFrame(tick);
    };
    const lift = (buzz = true) => {
      if (!press) return;
      const lifted = latest.current.lift(press.pressed);
      if (!lifted) {
        release();
        return;
      }
      press.lifted = lifted;
      press.travel = travel(lifted, scroller());
      for (const [key, value] of Object.entries(LIFTED_STYLE)) lifted.style.setProperty(key, value);
      lifted.setAttribute("data-touch-lifted", "");
      const marker = list.ownerDocument.createElement("div");
      for (const [key, value] of Object.entries(MARKER_STYLE)) marker.style.setProperty(key, value);
      marker.setAttribute("data-touch-drop-marker", "");
      list.style.setProperty("position", "relative");
      list.append(marker);
      press.marker = marker;
      observer.observe(list, { childList: true, subtree: true });
      if (buzz) hapticTick();
      press.frame = requestAnimationFrame(tick);
    };
    const hold = () => {
      if (!press) return;
      if (latest.current.holdMenu?.open(press.pressed, press.x, press.y)) {
        press.menu = true;
        list.ownerDocument.defaultView?.addEventListener("scroll", onScroll, { capture: true, passive: true });
        hapticTick();
      } else lift();
    };
    const cancel = () => {
      const done = release();
      if (done?.menu) latest.current.holdMenu?.close();
      if (done?.lifted) latest.current.cancel();
    };
    const leave = () => {
      if (!press?.lifted || !press.moved || !latest.current.leave) return cancel();
      release();
      latest.current.leave();
    };
    const onMoreTouches = (event: TouchEvent) => {
      if (event.touches.length > 1) cancel();
    };
    const onVisibility = () => {
      if (doc.hidden) leave();
    };
    // the browser took the touch, not the person: a menu that already opened stays, as after a release
    const onTouchCancel = () => {
      if (!press?.menu || press.lifted) return leave();
      release();
      clearTouchTail = guardMenuTouch(list.ownerDocument, true);
    };
    const onStart = (e: TouchEvent) => {
      cancel();
      const touch = e.touches[0];
      const pressed = e.target instanceof Element ? e.target.closest<HTMLElement>(selector) : null;
      if (e.touches.length !== 1 || !touch || !pressed || !list.contains(pressed)) return;
      if (latest.current.skip && e.target instanceof Element && e.target.closest(latest.current.skip)) return;
      const styled = latest.current.selectPressed ? pressed : list;
      const previous = LIST_STYLE.map((key) => ({ key, value: styled.style.getPropertyValue(key), priority: styled.style.getPropertyPriority(key) }));
      for (const key of LIST_STYLE) styled.style.setProperty(key, "none");
      press = {
        pressed,
        lifted: null,
        x: touch.clientX,
        y: touch.clientY,
        lastX: touch.clientX,
        lastY: touch.clientY,
        scrollTop: scroller().scrollTop,
        travel: [-Infinity, Infinity],
        moved: false,
        menu: false,
        menuDismissed: false,
        dirty: false,
        restoreStyle: () => {
          for (const { key, value, priority } of previous) styled.style.setProperty(key, value, priority);
        },
        marked: null,
        marker: null,
        targets: null,
        timer: setTimeout(hold, LONG_PRESS_MS),
        frame: 0,
        unbind: () => {},
      };
      // React removing the pressed node stops its touches bubbling to the list
      const node = e.target instanceof Element ? (e.target as HTMLElement) : null;
      if (node && node !== list) {
        node.addEventListener("touchmove", onMove, { passive: false });
        node.addEventListener("touchend", onEnd);
        node.addEventListener("touchcancel", onTouchCancel);
        press.unbind = () => {
          node.removeEventListener("touchmove", onMove);
          node.removeEventListener("touchend", onEnd);
          node.removeEventListener("touchcancel", onTouchCancel);
        };
      }
    };
    const onMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!press || !touch) return;
      const dy = touch.clientY - press.y;
      let far = Math.hypot(touch.clientX - press.x, dy) > LONG_PRESS_SLOP;
      if (press.menu && !press.lifted && far) {
        const row = press.pressed.getBoundingClientRect();
        far = Math.abs(dy) > MENU_SLOP && (touch.clientY < row.top || touch.clientY > row.bottom);
      }
      if (!press.lifted) {
        if (!press.menu) {
          if (far) release();
          return;
        }
        if (press.menuDismissed) return;
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        if (!far) return;
        latest.current.holdMenu?.close();
        lift(false);
        if (!press) return;
      }
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      press.lastX = touch.clientX;
      press.lastY = touch.clientY;
      press.moved ||= far;
      press.dirty = true;
    };
    const onEnd = (e: TouchEvent) => {
      if (!press?.lifted && !press?.menu) {
        release();
        return;
      }
      // cancelling the touchend is what stops the tap's click from opening the chat
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      const done = release()!;
      if (done.menu) clearTouchTail = guardMenuTouch(list.ownerDocument, true);
      if (!done.lifted) return;
      if (done.moved) {
        latest.current.drop(under(done, done.lastX, done.lastY), done.lastY);
        return;
      }
      latest.current.cancel();
      // a hold without a move is still the long-press menu
      if (!done.menu) hit(done.x, done.y)?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: done.x, clientY: done.y }),
      );
    };
    // the browser's own answers to a long press, also on the menu that opened under the finger: its drag takes the touch away, its text selection opens a toolbar over the menu
    const refuse = (e: Event) => {
      if (!press) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const onScroll = (e: Event) => {
      if (!scrollsAnchor(e, list)) return;
      if (press?.menu && !press.lifted) {
        if (!press.menuDismissed) {
          press.menuDismissed = true;
          latest.current.holdMenu?.close();
        }
        return;
      }
      if (press && !press.lifted) release();
    };
    list.addEventListener("touchstart", onStart, { passive: true });
    list.addEventListener("touchmove", onMove, { passive: false });
    list.addEventListener("touchend", onEnd);
    list.addEventListener("touchcancel", onTouchCancel);
    const doc = list.ownerDocument;
    // Menu dismissal can consume the second touch at document capture.
    doc.defaultView?.addEventListener("touchstart", onMoreTouches, { capture: true, passive: true });
    doc.defaultView?.addEventListener("blur", leave);
    doc.addEventListener("visibilitychange", onVisibility);
    for (const name of ["contextmenu", "dragstart", "selectstart"]) doc.addEventListener(name, refuse, true);
    list.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      list.removeEventListener("touchstart", onStart);
      list.removeEventListener("touchmove", onMove);
      list.removeEventListener("touchend", onEnd);
      list.removeEventListener("touchcancel", onTouchCancel);
      doc.defaultView?.removeEventListener("touchstart", onMoreTouches, true);
      doc.defaultView?.removeEventListener("blur", leave);
      doc.removeEventListener("visibilitychange", onVisibility);
      for (const name of ["contextmenu", "dragstart", "selectstart"]) doc.removeEventListener(name, refuse, true);
      list.removeEventListener("scroll", onScroll);
      cancel();
      clearTouchTail?.();
    };
  }, [list, selector, targets]);

  return listRef;
}
