import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { EASE_STANDARD, MOTION_LARGE_MS } from "./motion";
import type { SidebarSide } from "./sidebar-preferences";
import {
  PHONE_QUERY,
  SWIPE_MOTION_MS,
  SWIPE_SPRING,
  dragOffset,
  drawerOffset,
  drawerSwipeCloses,
  hapticTick,
  isPhone,
  lockAxis,
  neighborId,
  reducedMotion,
  sheetSwipeCloses,
  swipeBlocked,
  swipeBlockedInput,
  swipeStep,
  type SwipeAxis,
  type SwipeStep,
} from "./phone-swipe";
import { FLICK_STILL_MS, slidePage } from "./swipe-motion";
export { FLICK_STILL_MS } from "./swipe-motion";

type Drag = {
  x: number;
  y: number;
  lastX: number;
  lastT: number;
  velocity: number;
  axis: SwipeAxis;
  ids: string[];
};

const TAP_ENTER_PX = 32;

/** Over an animated theme only a tapped chat's parts fade in: the painting is up already, and fading it would show the bare page.
 *  They do not slide, because the scene calms itself under the text column where it stands in this frame. */
function partsOverScene(stage: HTMLElement): Element[] | undefined {
  const scene = stage.querySelector("main[data-scene] > [data-chat-scene]");
  return scene ? [...scene.parentElement!.children].filter((part) => part !== scene) : undefined;
}

function settle(stages: (HTMLElement | null | undefined)[], from: number, to: number, opacity = 1) {
  const animations: Animation[] = [];
  for (const stage of stages) {
    if (!stage) continue;
    stage.style.transform = to ? `translateX(${to}px)` : "";
    const animation = slidePage(stage, from, to, opacity);
    if (animation) animations.push(animation);
  }
  return animations;
}

export type PhoneSwipePeek = { from: string; id: string; step: SwipeStep };

/** A row that goes away under the finger still gets the rest of its touch, but no longer bubbles it to `el`. */
function hearRemoved(el: HTMLElement, row: GlobalEventHandlers & Node, heard: Record<"touchmove" | "touchend" | "touchcancel", (e: TouchEvent) => void>): void {
  const over = new AbortController();
  for (const type of ["touchmove", "touchend", "touchcancel"] as const) {
    row.addEventListener(type, (event) => {
      if (type !== "touchmove") over.abort();
      if (!el.contains(row)) heard[type](event);
    }, { passive: false, signal: over.signal });
  }
}

/** Phone-only paging between the chats `order` lists. `rider` moves with the stage; `onPeek` retains the neighbor through the spring. */
export function usePhoneSwipe(
  botId: string | undefined,
  enabled: boolean,
  select: (id: string) => void,
  rider: RefObject<HTMLElement | null> | undefined,
  order: () => string[],
  onPeek?: (peek: PhoneSwipePeek | null) => void,
): (node: HTMLElement | null) => void {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const stage = useCallback((node: HTMLElement | null) => setEl(node), []);

  const enterFrom = useRef<number | null>(null);
  const landed = useRef<string | null>(null);
  const shownBot = useRef(botId);
  const latest = useRef({ botId, select, order, onPeek });
  const resetMotion = useRef(() => {});
  useLayoutEffect(() => {
    latest.current = { botId, select, order, onPeek };
  });

  useLayoutEffect(() => {
    const from = shownBot.current;
    shownBot.current = botId;
    if (!from || !botId || from === botId || !el || !isPhone()) return;
    hapticTick();
    resetMotion.current();
    if (landed.current === botId) {
      landed.current = null;
      return;
    }
    landed.current = null;
    if (enterFrom.current !== null) {
      settle([el, rider?.current], enterFrom.current, 0);
      enterFrom.current = null;
      return;
    }
    const ids = latest.current.order();
    const dir = Math.sign(ids.indexOf(botId) - ids.indexOf(from));
    const parts = partsOverScene(el);
    if (!parts) {
      settle([el, rider?.current], ids.includes(from) && ids.includes(botId) ? dir * TAP_ENTER_PX : 0, 0, 0);
      return;
    }
    settle([rider?.current], 0, 0, 0);
    el.style.transform = "";
    for (const part of parts) slidePage(part, 0, 0, 0);
  }, [botId, el, rider]);

  const hasBot = Boolean(botId);
  useEffect(() => {
    if (!el || !hasBot || !enabled) return;
    let drag: Drag | null = null;
    let startX = 0;
    let width = 0;
    let peek: PhoneSwipePeek | null = null;
    let frame = 0;
    let offset = 0;
    let animations: Animation[] = [];
    let motion = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stages = () => [el, rider?.current];
    const move = (transform: string) => {
      for (const stage of stages()) if (stage) stage.style.transform = transform;
    };
    const paint = () => {
      frame = 0;
      move(offset ? `translateX(${offset}px)` : "");
    };
    const showPeek = (id: string | null, step: SwipeStep) => {
      const from = latest.current.botId;
      if ((peek?.id ?? null) === id && (!id || peek?.from === from)) return;
      peek = id && from ? { from, id, step } : null;
      latest.current.onPeek?.(peek);
    };
    const stopMotion = () => {
      motion++;
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      frame = 0;
      for (const animation of animations) animation.cancel();
      animations = [];
    };
    const clear = () => {
      stopMotion();
      drag = null;
      offset = 0;
      move("");
      for (const stage of stages()) stage?.style.removeProperty("will-change");
      showPeek(null, 0);
    };
    resetMotion.current = clear;
    const spring = (from: number, to: number, done: () => void) => {
      stopMotion();
      const version = motion;
      const finish = () => {
        if (version !== motion) return;
        for (const animation of animations) animation.cancel();
        animations = [];
        done();
      };
      offset = to;
      animations = settle(stages(), from, to);
      // Some animate implementations lack the finished promise and need the timer fallback.
      if (animations.length && animations.every((animation) => animation.finished)) {
        void Promise.all(animations.map((animation) => animation.finished)).then(finish, () => {});
      } else if (animations.length) {
        timer = setTimeout(finish, SWIPE_MOTION_MS);
      } else {
        finish();
      }
    };
    const preview = (dx: number) => {
      const step = dx === 0 ? 0 : dx < 0 ? 1 : -1;
      const id = neighborId(drag!.ids, latest.current.botId ?? "", step);
      showPeek(id, step);
      offset = dragOffset(dx, id !== null);
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const onStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      const bubble = e.target instanceof Element && e.target.closest("[data-bubble-swipe]");
      if (e.touches.length !== 1 || !touch || !isPhone() || bubble || swipeBlocked(e.target, touch.clientX)) {
        clear();
        return;
      }
      // A new gesture catches the spring where it is, before cancelling its animation.
      const transform = animations.length ? getComputedStyle(el).transform : "";
      const matrix = transform.match(/^matrix(3d)?\((.+)\)$/);
      const caught = matrix ? Number(matrix[2].split(",")[matrix[1] ? 12 : 4]) || 0 : 0;
      stopMotion();
      offset = caught;
      move(caught ? `translateX(${caught}px)` : "");
      width = el.clientWidth || window.innerWidth;
      stages().forEach((stage) => stage?.getAnimations?.().forEach((animation) => animation.cancel()));
      const ids = latest.current.order();
      const canMove = neighborId(ids, latest.current.botId ?? "", caught < 0 ? 1 : -1) !== null;
      startX = touch.clientX;
      drag = { x: touch.clientX - caught * (canMove ? 1 : 3), y: touch.clientY, lastX: touch.clientX, lastT: e.timeStamp, velocity: 0, axis: null, ids };
      const row = e.target;
      if (row instanceof HTMLElement || row instanceof SVGElement) hearRemoved(el, row, { touchmove: onMove, touchend: onEnd, touchcancel: onCancel });
    };
    const onMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!drag || !touch) return;
      if (e.touches.length !== 1) {
        finish(false);
        return;
      }
      const dx = touch.clientX - drag.x;
      const horizontal = drag.axis === "x";
      drag.axis ??= lockAxis(touch.clientX - startX, touch.clientY - drag.y);
      if (drag.axis !== "x") {
        if (drag.axis === "y") {
          drag = null;
          if (offset) spring(offset, 0, clear);
          else clear();
        }
        return;
      }
      if (e.cancelable) e.preventDefault();
      const dt = e.timeStamp - drag.lastT;
      if (dt > 0) drag.velocity = (touch.clientX - drag.lastX) / dt;
      drag.lastX = touch.clientX;
      drag.lastT = e.timeStamp;
      preview(dx);
      if (horizontal) return;
      for (const stage of stages()) if (stage) stage.style.willChange = "transform";
      // The lock frame moves in the handler and never waits for the neighbor to mount.
      cancelAnimationFrame(frame);
      paint();
    };
    const finish = (commit: boolean, at = 0) => {
      if (!drag) return;
      if (drag.axis !== "x") {
        drag = null;
        if (offset) spring(offset, 0, clear);
        else clear();
        return;
      }
      const { botId: current = "", select: go } = latest.current;
      const dx = drag.lastX - drag.x;
      const velocity = at - drag.lastT > FLICK_STILL_MS ? 0 : drag.velocity;
      const step = commit ? swipeStep(dx, velocity, width) : 0;
      const target = neighborId(drag.ids, current, step);
      const canMove = neighborId(drag.ids, current, dx < 0 ? 1 : -1) !== null;
      const from = dragOffset(dx, canMove);
      drag = null;
      if (!target) {
        spring(from, 0, clear);
        return;
      }
      if (latest.current.onPeek) {
        spring(from, -step * width, () => {
          // Rebase the retained page before removing the outgoing one or yielding a paint.
          flushSync(() => {
            landed.current = target;
            go(target);
            showPeek(null, 0);
          });
          if (landed.current === target) {
            landed.current = null;
            clear();
          }
        });
        return;
      }
      enterFrom.current = dx + step * width;
      stopMotion();
      offset = 0;
      move("");
      go(target);
    };
    const onEnd = (e: TouchEvent) => finish(true, e.timeStamp);
    const onCancel = () => finish(false);
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onCancel);
    const media = window.matchMedia?.(PHONE_QUERY);
    const onResize = () => {
      if (!isPhone() || (drag || animations.length || frame) && (el.clientWidth || window.innerWidth) !== width) clear();
    };
    media?.addEventListener?.("change", onResize);
    window.addEventListener("resize", onResize);
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onCancel);
      media?.removeEventListener?.("change", onResize);
      window.removeEventListener("resize", onResize);
      clear();
      resetMotion.current = () => {};
    };
  }, [el, hasBot, enabled, rider]);

  return stage;
}

/** Reactive isPhone: true while below the breakpoint, so below-md controls can hide with it. */
export function useIsPhone(): boolean {
  // a server render has no window to ask
  const [phone, setPhone] = useState(() => typeof window !== "undefined" && isPhone());
  useEffect(() => {
    const media = window.matchMedia?.(PHONE_QUERY);
    const flip = () => setPhone(isPhone());
    media?.addEventListener?.("change", flip);
    return () => media?.removeEventListener?.("change", flip);
  }, []);
  return phone;
}

type DrawerDrag = Omit<Drag, "ids"> & { drawer: HTMLElement; scrim: HTMLElement | null };

const DRAWER_STYLE = ["translate", "opacity", "transition"];

function clearDrawerStyle(...els: (HTMLElement | null)[]) {
  for (const node of els) for (const key of DRAWER_STYLE) node?.style.removeProperty(key);
}

/** Phone-only swipe on the open drawer or its scrim toward the drawer's edge, closing it through `close`. The returned ref goes on their shared parent. */
export function useDrawerSwipe(open: boolean, side: SidebarSide, close: () => void): (node: HTMLElement | null) => void {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const shell = useCallback((node: HTMLElement | null) => setEl(node), []);
  const latest = useRef({ side, close });
  useLayoutEffect(() => {
    latest.current = { side, close };
  });

  useEffect(() => {
    if (!el || !open) return;
    const drawer = el.querySelector<HTMLElement>("[data-phone-drawer]");
    const scrim = el.querySelector<HTMLElement>("[data-phone-drawer-scrim]");
    if (!drawer) return;
    let drag: DrawerDrag | null = null;
    let springTimer: ReturnType<typeof setTimeout> | undefined;
    const onStart = (e: TouchEvent) => {
      clearTimeout(springTimer);
      clearDrawerStyle(drawer, scrim);
      drag = null;
      const touch = e.touches[0];
      if (e.touches.length !== 1 || !touch || !isPhone() || !(e.target instanceof Node)) return;
      if (!drawer.contains(e.target) && !scrim?.contains(e.target)) return;
      if (swipeBlocked(e.target, touch.clientX)) return;
      drag = { x: touch.clientX, y: touch.clientY, lastX: touch.clientX, lastT: e.timeStamp, velocity: 0, axis: null, drawer, scrim };
    };
    const onMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!drag || !touch) return;
      const dx = touch.clientX - drag.x;
      drag.axis ??= lockAxis(dx, touch.clientY - drag.y);
      if (drag.axis !== "x") {
        if (drag.axis === "y") drag = null;
        return;
      }
      if (e.cancelable) e.preventDefault();
      const dt = e.timeStamp - drag.lastT;
      if (dt > 0) drag.velocity = (touch.clientX - drag.lastX) / dt;
      drag.lastX = touch.clientX;
      drag.lastT = e.timeStamp;
      if (reducedMotion()) return;
      const offset = drawerOffset(dx, latest.current.side);
      drawer.style.transition = "none";
      drawer.style.translate = `${offset}px`;
      if (scrim) {
        scrim.style.transition = "none";
        scrim.style.opacity = String(1 - Math.abs(offset) / (drawer.offsetWidth || window.innerWidth));
      }
    };
    const finish = (commit: boolean, e: TouchEvent) => {
      if (drag?.axis !== "x") {
        drag = null;
        return;
      }
      // cancelling the touchend is what keeps a drag from ending in a click
      if (e.cancelable) e.preventDefault();
      const { side: edge, close: shut } = latest.current;
      const width = drawer.offsetWidth || window.innerWidth;
      // a finger that stopped before lifting is no flick
      const velocity = e.timeStamp - drag.lastT > FLICK_STILL_MS ? 0 : drag.velocity;
      const closes = commit && drawerSwipeCloses(drag.lastX - drag.x, velocity, width, edge);
      drag = null;
      if (reducedMotion()) {
        clearDrawerStyle(drawer, scrim);
      } else {
        const motion = `${SWIPE_MOTION_MS}ms ${SWIPE_SPRING}`;
        drawer.style.transition = `translate ${motion}`;
        drawer.style.translate = closes ? (edge === "left" ? "-100%" : "100%") : "0px";
        if (scrim) {
          scrim.style.transition = `opacity ${motion}`;
          scrim.style.opacity = closes ? "0" : "1";
        }
        if (!closes) springTimer = setTimeout(() => clearDrawerStyle(drawer, scrim), SWIPE_MOTION_MS);
      }
      if (!closes) return;
      hapticTick();
      shut();
    };
    const onEnd = (e: TouchEvent) => finish(true, e);
    const onCancel = (e: TouchEvent) => finish(false, e);
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onCancel);
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onCancel);
      clearTimeout(springTimer);
      // the closed class already sits where a swipe-close left the drawer, so this never jumps
      clearDrawerStyle(drawer, scrim);
    };
  }, [el, open]);

  return shell;
}

type SheetDrag = { x: number; y: number; lastY: number; lastT: number; velocity: number; pulling: boolean; from: number; room?: number };

/** Puts a sheet a swipe moved back at rest at once. */
export function clearSheetMotion(sheet: HTMLElement | null | undefined): void {
  for (const key of ["translate", "transition", "will-change"]) sheet?.style.removeProperty(key);
  sheet?.removeAttribute("data-sheet-moving");
}

/** Where a sheet's spring has it now, so a new touch catches it there. */
function sheetOffset(sheet: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(sheet).translate?.split(" ")[1] ?? "") || 0;
}

const followed = new WeakSet<HTMLElement>();

/** The chat, and what stands between it and a docked card, goes down with the card, so no hole opens over it. Read each frame off the card itself, so it also ends with a card that goes away mid-pull. */
function followSheet(sheet: HTMLElement): void {
  const chat = sheet.closest("main")?.querySelector<HTMLElement>("[data-orbit-transcript]");
  const column = chat?.parentElement;
  if (!chat || !column?.contains(sheet) || followed.has(sheet)) return;
  followed.add(sheet);
  const between: HTMLElement[] = [];
  for (let node = sheet; node.parentElement && node.parentElement !== column; node = node.parentElement) {
    for (const other of node.parentElement.children) {
      if (other === node) break;
      if (other instanceof HTMLElement) between.push(other);
    }
  }
  let top = chat.scrollTop;
  const follow = () => {
    // a chat this made taller is cut off at its end, so only a reader clear of the end tells where they are
    if (chat.scrollHeight - chat.clientHeight - chat.scrollTop > 1) top = chat.scrollTop;
    const moving = sheet.isConnected && sheet.hasAttribute("data-sheet-moving");
    const by = moving ? Math.max(0, Math.min(sheetOffset(sheet), sheet.offsetHeight)) : 0;
    chat.style.marginBottom = by ? `${-by}px` : "";
    for (const each of between) each.style.translate = by ? `0 ${by}px` : "";
    if (chat.scrollTop < top) chat.scrollTop = top;
    if (moving) requestAnimationFrame(follow);
    else followed.delete(sheet);
  };
  requestAnimationFrame(follow);
}

/** Swipe down on the open bottom sheet in `sheetRef` (up with `up`, either way with "both") to close it through `close`, told which way it went. A list in it scrolls first: the sheet drags only from the list's end in that direction. It moves as a chat page does: with the finger, caught mid-spring by a new touch, and off the screen on the same spring before `close`. With `stays`, `close` runs at once and the sheet lands from where the finger let go on the large fold motion, for a card that only changes shape. While it is off its rest place it carries data-sheet-moving. With `grow`, a pull up lays the sheet out taller instead (`grow(by)` returns how far it can grow, the finger's rest moves it) and `grow(null)` takes it back when it stays. */
export function useSheetSwipe(sheetRef: RefObject<HTMLElement | null>, open: boolean, close: (up: boolean) => void, up: boolean | "both" = false, stays = false, grow?: (by: number | null) => number): void {
  const latest = useRef(close);
  // read live, so a card the swipe turned around keeps springing home instead of snapping there
  const upward = useRef(up);
  const growth = useRef(grow);
  useLayoutEffect(() => {
    latest.current = close;
    upward.current = up;
    growth.current = grow;
  });

  useEffect(() => {
    const sheet = sheetRef.current;
    if (!sheet || !open) return;
    const clear = () => clearSheetMotion(sheet);
    // a reopen mid-close gets back the sheet a swipe let go of lower down
    clear();
    let drag: SheetDrag | null = null;
    let springTimer: ReturnType<typeof setTimeout> | undefined;
    let leaving = false;
    const move = (offset: number) => {
      sheet.setAttribute("data-sheet-moving", "");
      sheet.style.willChange = "translate";
      sheet.style.translate = `0 ${offset}px`;
      if (stays && offset > 0) followSheet(sheet);
    };
    const spring = (to: number, done: () => void, ms = SWIPE_MOTION_MS, easing = SWIPE_SPRING) => {
      sheet.style.transition = `translate ${ms}ms ${easing}`;
      sheet.style.translate = to ? `0 ${to}px` : "0 0";
      springTimer = setTimeout(done, ms);
    };
    const letGo = () => {
      if (drag?.room !== undefined) growth.current?.(null);
      if (sheet.style.translate) spring(0, clear);
    };
    const onStart = (e: TouchEvent) => {
      const up = upward.current;
      if (leaving) return;
      // a second finger lets go of the drag, so the sheet springs home as a release would take it
      if (drag && e.touches.length > 1) letGo();
      drag = null;
      const touch = e.touches[0];
      if (e.touches.length !== 1 || !touch || !(e.target instanceof Element)) return;
      if (swipeBlockedInput(e.target)) return;
      for (let node: Element | null = e.target; node && node !== sheet.parentElement; node = node.parentElement) {
        if (up === true ? node.scrollHeight - node.clientHeight - node.scrollTop > 1 && /auto|scroll/.test(getComputedStyle(node).overflowY) : node.scrollTop > 0) return;
      }
      // a spring on its way back is caught where it is, not snapped home
      const caught = sheet.style.transition ? sheetOffset(sheet) : 0;
      clearTimeout(springTimer);
      clear();
      if (caught) move(caught);
      // a caught card drags only once the finger moves, so a tap on it still clicks
      drag = { x: touch.clientX, y: touch.clientY, lastY: touch.clientY, lastT: e.timeStamp, velocity: 0, pulling: false, from: caught };
    };
    const onMove = (e: TouchEvent) => {
      const up = upward.current;
      const touch = e.touches[0];
      if (!drag || !touch) return;
      const dx = touch.clientX - drag.x;
      const dy = touch.clientY - drag.y;
      if (!drag.pulling) {
        const axis = lockAxis(dx, dy);
        if (axis === "x" || (axis === "y" && !drag.from && up !== "both" && (up ? dy > 0 : dy < 0))) {
          drag = null;
          letGo();
          return;
        }
        drag.pulling = axis === "y";
        if (!drag.pulling) return;
      }
      if (e.cancelable) e.preventDefault();
      const dt = e.timeStamp - drag.lastT;
      if (dt > 0) drag.velocity = (touch.clientY - drag.lastY) / dt;
      drag.lastY = touch.clientY;
      drag.lastT = e.timeStamp;
      const at = drag.from + dy;
      if (reducedMotion()) return;
      const grows = growth.current;
      if (grows && up === true) {
        drag.room = grows(Math.max(0, -at));
        move(Math.min(0, at + drag.room));
      } else move(up === "both" ? at : up ? Math.min(0, at) : Math.max(0, at));
    };
    const finish = (commit: boolean, e: TouchEvent) => {
      const up = upward.current;
      const done = drag;
      drag = null;
      if (!done) return;
      if (!done.pulling) {
        letGo();
        return;
      }
      // cancelling the touchend is what keeps a drag from ending in a click
      if (e.cancelable) e.preventDefault();
      // a finger that stopped before lifting is no flick
      const velocity = e.timeStamp - done.lastT > FLICK_STILL_MS ? 0 : done.velocity;
      const pulled = done.from + done.lastY - done.y;
      const sign = (up === "both" ? pulled < 0 : up) ? -1 : 1;
      // a sheet that grows opens on the share of its growth the finger gave
      const closes = commit && sheetSwipeCloses(sign * pulled, sign * velocity, done.room || sheet.offsetHeight);
      if (reducedMotion()) {
        clear();
        if (closes) latest.current(sign < 0);
        return;
      }
      if (!closes) {
        if (done.room !== undefined) growth.current?.(null);
        spring(0, clear);
        return;
      }
      if (stays) {
        // the new shape lays out this frame and the card lands on its folds' clock, so it never springs back first
        flushSync(() => latest.current(sign < 0));
        spring(0, clear, MOTION_LARGE_MS, EASE_STANDARD);
        return;
      }
      // like a chat page a swipe commits, the sheet keeps going off the screen before it closes;
      // the close is the one of the card swiped, though another may take its place meanwhile
      const shut = latest.current;
      leaving = true;
      const at = sign < 0 ? Math.min(0, pulled) : Math.max(0, pulled);
      const rect = sheet.getBoundingClientRect();
      spring(sign < 0 ? at - rect.bottom : at + window.innerHeight - rect.top, () => {
        leaving = false;
        shut(sign < 0);
      });
    };
    const onEnd = (e: TouchEvent) => finish(true, e);
    const onCancel = (e: TouchEvent) => finish(false, e);
    sheet.addEventListener("touchstart", onStart, { passive: true });
    sheet.addEventListener("touchmove", onMove, { passive: false });
    sheet.addEventListener("touchend", onEnd);
    sheet.addEventListener("touchcancel", onCancel);
    return () => {
      sheet.removeEventListener("touchstart", onStart);
      sheet.removeEventListener("touchmove", onMove);
      sheet.removeEventListener("touchend", onEnd);
      sheet.removeEventListener("touchcancel", onCancel);
      clearTimeout(springTimer);
      // a finger still down when the swipe turns off (a turn out of the phone layout) gets no touchend
      if (drag?.room !== undefined) growth.current?.(null);
      if (drag) clear();
    };
  }, [sheetRef, open, stays]);
}
