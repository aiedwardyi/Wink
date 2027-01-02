import { useEffect } from "react";

export type HoldMenu = {
  open: (pressed: HTMLElement, x: number, y: number) => boolean;
  close: () => void;
};

const touchGuards = new WeakMap<Document, () => void>();
/** A touch's click comes no later than this after the finger is up. */
export const LATE_CLICK_MS = 1000;

function swallow(event: Event) {
  if (event.cancelable) event.preventDefault();
  event.stopImmediatePropagation();
}

// The closing menu can unmount before this touch ends and sends its compatibility click.
export function guardMenuTouch(doc: Document, released = false): () => void {
  touchGuards.get(doc)?.();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  const cleanup = () => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    for (const name of ["pointerdown", "touchstart"]) doc.removeEventListener(name, start, true);
    for (const name of ["pointerup", "pointercancel", "touchend", "touchcancel"]) doc.removeEventListener(name, end, true);
    for (const name of ["pointermove", "touchmove", "mousedown", "mouseup", "click", "contextmenu"]) doc.removeEventListener(name, swallow, true);
    doc.defaultView?.removeEventListener("blur", cleanup);
    if (touchGuards.get(doc) === cleanup) touchGuards.delete(doc);
  };
  const start = (event: Event) => {
    if (released) cleanup();
    else swallow(event);
  };
  const end = (event: Event) => {
    swallow(event);
    released = true;
    clearTimeout(timer);
    timer = setTimeout(cleanup, LATE_CLICK_MS);
  };
  for (const name of ["pointerdown", "touchstart"]) doc.addEventListener(name, start, { capture: true, passive: false });
  for (const name of ["pointerup", "pointercancel", "touchend", "touchcancel"]) doc.addEventListener(name, end, { capture: true, passive: false });
  for (const name of ["pointermove", "touchmove", "mousedown", "mouseup", "click", "contextmenu"]) doc.addEventListener(name, swallow, { capture: true, passive: false });
  doc.defaultView?.addEventListener("blur", cleanup);
  if (released) timer = setTimeout(cleanup, LATE_CLICK_MS);
  touchGuards.set(doc, cleanup);
  return cleanup;
}

export function scrollsAnchor(event: Event, anchor: Node | null | undefined) {
  return !(event.target instanceof Node) || (!!anchor && event.target.contains(anchor));
}

/** Whether what scrolled shows nothing of the anchor any more. */
export function scrollsAway(event: Event, anchor: Element) {
  const box = anchor.getBoundingClientRect();
  const view = event.target instanceof Element ? event.target.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
  return box.bottom <= view.top || box.top >= view.bottom;
}

/** Escape closes only this: what lies under it leaves a taken key alone. */
export function ownEscape(close: () => void): () => void {
  // Taken on the way in, as the side pane listens on the window from before; closed on the way out, after the menu's own keys.
  const take = (event: KeyboardEvent) => { if (event.key === "Escape") event.preventDefault(); };
  const onKey = (event: KeyboardEvent) => event.key === "Escape" && close();
  window.addEventListener("keydown", take, true);
  window.addEventListener("keydown", onKey);
  return () => {
    window.removeEventListener("keydown", take, true);
    window.removeEventListener("keydown", onKey);
  };
}

export function useListMenuDismiss(selector: string, anchor: string, closing: boolean, onClose: () => void) {
  useEffect(() => {
    if (closing) return;
    const outside = (event: Event) => !(event.target instanceof Element) || !event.target.closest(selector);
    const onTouch = (event: Event) => {
      if (!outside(event)) return;
      guardMenuTouch(document);
      swallow(event);
      onClose();
    };
    const onPointer = (event: PointerEvent) => {
      if (event.pointerType === "touch") onTouch(event);
    };
    const onDown = (event: MouseEvent) => {
      if (!outside(event)) return;
      onClose();
    };
    const onScroll = (event: Event) => {
      if (scrollsAnchor(event, document.querySelector(anchor))) onClose();
    };
    const freeEscape = ownEscape(onClose);
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("touchstart", onTouch, { capture: true, passive: false });
    window.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("touchstart", onTouch, true);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onScroll, true);
      freeEscape();
      window.removeEventListener("blur", onClose);
    };
  }, [selector, anchor, closing, onClose]);
}
