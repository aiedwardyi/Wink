import { useLayoutEffect, useRef, useState, type DragEvent, type PointerEvent, type RefObject } from "react";

export function useSidebarChoices<T>(items: T[], key: (item: T) => string) {
  const [held, setHeld] = useState<T[] | null>(null);
  const live = held && new Set(items.map(key));
  const release = () => setHeld(null);
  const over = (event: PointerEvent) => {
    if (!held && event.pointerType !== "touch") setHeld(items);
  };
  return {
    items: held ?? items,
    missing: (item: T) => live && !live.has(key(item)),
    events: { onPointerOver: over, onPointerLeave: release, onPointerCancel: release, onClick: release },
  };
}

function measure(list: HTMLElement) {
  const boxes = [...list.querySelectorAll<HTMLElement>("[data-sidebar-row], [data-sidebar-section-header], h2")];
  if (!boxes.length) return;
  for (let node = list.previousElementSibling; node instanceof HTMLElement; node = node.previousElementSibling) {
    if (getComputedStyle(node).position !== "absolute") boxes.push(node);
  }
  const heights = new Map<string, number>();
  const previous = new Map<HTMLElement, string>();
  const pin = (box: HTMLElement, height: number) => {
    previous.set(box, box.style.height);
    box.style.height = `${height}px`;
  };
  const sizes = boxes.map((box) => box.getBoundingClientRect().height);
  boxes.forEach((box, index) => {
    const height = sizes[index]!;
    if (box.dataset.sidebarRowId) heights.set(box.dataset.sidebarRowId, height);
    pin(box, height);
  });
  // A hidden or pending deletion can come back as a new element in the same place.
  const observer = new MutationObserver((changes) => {
    for (const change of changes) for (const node of change.addedNodes) {
      if (!(node instanceof HTMLElement) || !node.dataset.sidebarRowId || previous.has(node)) continue;
      const height = heights.get(node.dataset.sidebarRowId);
      if (height !== undefined) pin(node, height);
    }
  });
  for (const section of list.querySelectorAll("[data-sidebar-section-id], [data-sidebar-priority-tier]")) {
    observer.observe(section, { childList: true });
  }
  return { list, heights, release: () => {
    observer.disconnect();
    for (const [box, height] of previous) box.style.height = height;
  } };
}

export type HeldSidebarLayout<T> = NonNullable<ReturnType<typeof measure>> & { layout: T; query: string; density: string; folded: Set<string>; order: object };

function approaching(list: HTMLElement, event: globalThis.PointerEvent, held: boolean) {
  const { clientX: x, clientY: y, movementX: dx, movementY: dy } = event;
  const { left, right, top, bottom } = list.getBoundingClientRect();
  if (x < left || x >= right) {
    const step = x < left ? dx : -dx;
    // Start when one more step reaches the list. Slowing down is still an approach.
    return y >= top && y < bottom && step > 0 && (held || step >= (x < left ? left - x : x - right));
  }
  return held || x - dx < left || x - dx >= right || (y < top && dy > 0) || (y >= bottom && dy < 0);
}

/** Keep row positions while badges, messages and actions update. */
export function useSidebarLayout<T>(aside: RefObject<HTMLElement | null>, held: RefObject<HeldSidebarLayout<T> | null>, layout: T, query: string, density: string, folded: Set<string>, order: object, dragging: "start" | "over" | null) {
  const over = useRef(new Map<number, HTMLElement>());
  const [, draw] = useState(0);
  const current = held.current;
  const active = dragging !== "over" && current?.query === query && current.density === density && current.folded === folded && current.order === order ? current : null;
  const hold = (list = over.current.values().next().value) => {
    if (dragging || !list || held.current) return;
    const sizes = measure(list);
    if (sizes) held.current = { ...sizes, layout, query, density, folded, order };
  };
  const clear = () => {
    held.current?.release();
    held.current = null;
  };
  useLayoutEffect(() => {
    if (held.current !== active) clear();
    hold(current?.list);
  });
  useLayoutEffect(() => () => held.current?.release(), []);
  const release = () => {
    if (over.current.size || !held.current) return;
    clear();
    draw((n) => n + 1);
  };
  const leave = (event: PointerEvent<HTMLElement>) => {
    over.current.delete(event.pointerId);
    // A native drag sends pointercancel and pointerout even on the same row.
    if (!dragging) release();
  };
  const endDrag = (event: DragEvent<HTMLElement>) => {
    if (held.current && !aside.current?.contains(document.elementFromPoint(event.clientX, event.clientY))) release();
  };
  useLayoutEffect(() => {
    const panel = aside.current;
    const list = panel?.querySelector<HTMLElement>("[data-sidebar-list]");
    if (!panel || !list || dragging) return;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const outside = (event: Event) => {
      if (!(event.target instanceof Node && panel.contains(event.target))) release();
    };
    // React counts menus and dialogs drawn from here as inside, and a layer taken away under the mouse never says "left".
    document.addEventListener("pointerover", (event) => {
      if (event.pointerType === "touch") return;
      if (event.target instanceof Node && panel.contains(event.target)) {
        over.current.set(event.pointerId, list);
        hold();
      } else if (over.current.delete(event.pointerId)) release();
    }, options);
    document.addEventListener("pointermove", (event) => {
      if (over.current.size || event.pointerType !== "mouse" || event.buttons || !(event.movementX || event.movementY)) return;
      if (approaching(list, event, Boolean(held.current))) hold(list);
      else release();
    }, options);
    document.addEventListener("pointerout", (event) => { if (!event.relatedTarget) release(); }, options);
    document.addEventListener("pointercancel", release, options);
    document.addEventListener("click", outside, { signal: controller.signal });
    document.addEventListener("keydown", outside, options);
    document.addEventListener("wheel", release, { ...options, passive: true });
    document.addEventListener("scroll", release, { signal: controller.signal });
    window.addEventListener("blur", release, { signal: controller.signal });
    return () => controller.abort();
  });
  return {
    clear,
    redraw: () => draw((n) => n + 1),
    layout: active?.layout ?? layout,
    heights: active?.heights,
    events: { onPointerLeave: leave, onPointerCancel: leave, onDragEnd: endDrag },
  };
}
