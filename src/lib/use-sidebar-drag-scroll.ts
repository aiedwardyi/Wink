import { useCallback, useLayoutEffect, useRef } from "react";

const EDGE = 28;
const PIXELS_PER_SECOND = 600;
const TARGET = "[data-sidebar-row], [data-sidebar-item-drop-zone]";
export const BOT_DRAG_TYPE = "application/x-orbit-bot";

function eventTarget(event: DragEvent) {
  return event.target instanceof Element ? event.target.closest(TARGET) : null;
}

export function useSidebarDragScroll(
  touchRef: (node: HTMLElement | null) => void,
  active: boolean,
  over: (target: Element | null) => void,
  drop: (target: Element | null) => void,
) {
  const ref = useRef<HTMLElement | null>(null);
  // Not useEffectEvent: inside a memo component React 19.2 keeps calling the first render's callback.
  const latest = useRef({ over, drop });
  latest.current = { over, drop };
  useLayoutEffect(() => {
    const list = ref.current;
    if (!active || !list) return;
    const controller = new AbortController();
    const { signal } = controller;
    const anchor = list.style.overflowAnchor;
    let frame: number | null = null;
    let last: number | null = null;
    let x = 0;
    let y = 0;
    let scrolled = false;
    let marked: Element | null = null;
    const stop = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      last = null;
    };
    const end = () => {
      stop();
      controller.abort();
    };
    const cancel = () => {
      if (frame === null && !scrolled) return;
      end();
      latest.current.drop(null);
    };
    const direction = () => {
      const rect = list.getBoundingClientRect();
      if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return 0;
      const edge = Math.min(EDGE, rect.height / 4);
      if (y < rect.top + edge && list.scrollTop > 0) return -1;
      if (y > rect.bottom - edge && list.scrollTop < list.scrollHeight - list.clientHeight) return 1;
      return 0;
    };
    const hit = (clientX: number, clientY: number) => {
      const target = list.ownerDocument.elementFromPoint(clientX, clientY);
      return target && list.contains(target) ? target.closest(TARGET) : null;
    };
    const tick = (now: number) => {
      const move = direction();
      if (!move) return stop();
      const elapsed = last === null ? 0 : Math.min(now - last, 50);
      last = now;
      if (elapsed > 0) {
        const before = list.scrollTop;
        const max = list.scrollHeight - list.clientHeight;
        const next = before + move * PIXELS_PER_SECOND * elapsed / 1000;
        list.scrollTop = Math.max(0, Math.min(next, max));
        if (list.scrollTop === before) return stop();
        if (!scrolled) list.style.overflowAnchor = "none";
        scrolled = true;
        const target = hit(x, y);
        if (target !== marked) latest.current.over(target);
        marked = target;
        if (next <= 0 || next >= max) return stop();
      }
      frame = requestAnimationFrame(tick);
    };
    const track = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes(BOT_DRAG_TYPE)) return stop();
      x = event.clientX;
      y = event.clientY;
      marked = eventTarget(event);
      if (!direction()) return stop();
      if (frame === null) frame = requestAnimationFrame(tick);
    };
    list.addEventListener("dragenter", track, { signal });
    list.addEventListener("dragover", track, { signal });
    list.addEventListener("dragleave", (event) => {
      if (!(event.relatedTarget instanceof Node && list.contains(event.relatedTarget))) stop();
    }, { signal });
    list.addEventListener("drop", (event) => {
      end();
      if (!scrolled || !event.dataTransfer?.types?.includes(BOT_DRAG_TYPE)) return;
      const target = hit(event.clientX, event.clientY);
      if (target === eventTarget(event)) return;
      // A stationary pointer can still deliver the drop to the row that scrolled away.
      event.preventDefault();
      event.stopPropagation();
      latest.current.drop(target);
    }, { signal });
    window.addEventListener("drop", end, { signal });
    window.addEventListener("dragend", end, { signal });
    window.addEventListener("blur", cancel, { signal });
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape") cancel();
    }, { signal });
    return () => {
      end();
      if (scrolled) {
        // Lay out the reorder before anchoring can pull the last row out of view.
        void list.scrollHeight;
        list.style.overflowAnchor = anchor;
      }
    };
  }, [active]);
  return useCallback((node: HTMLElement | null) => {
    ref.current = node;
    touchRef(node);
  }, [touchRef]);
}
