import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";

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
  return { heights, release: () => {
    observer.disconnect();
    for (const [box, height] of previous) box.style.height = height;
  } };
}

type Held<T> = NonNullable<ReturnType<typeof measure>> & { layout: T; query: string; density: string; folded: Set<string> };

/** Keep row positions while badges, messages and actions update. */
export function useSidebarLayout<T>(layout: T, query: string, density: string, folded: Set<string>, dragging: boolean) {
  const over = useRef(new Map<number, HTMLElement>());
  const held = useRef<Held<T> | null>(null);
  const [, draw] = useState(0);
  const current = held.current;
  const active = !dragging && current?.query === query && current.density === density && current.folded === folded ? current : null;
  const hold = () => {
    if (dragging || !over.current.size || held.current) return;
    const sizes = measure(over.current.values().next().value!);
    if (sizes) held.current = { ...sizes, layout, query, density, folded };
  };
  useLayoutEffect(() => {
    if (held.current !== active) {
      held.current?.release();
      held.current = null;
    }
    hold();
  });
  useLayoutEffect(() => () => held.current?.release(), []);
  const enter = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    over.current.set(event.pointerId, event.currentTarget);
    hold();
  };
  const leave = (event: PointerEvent<HTMLElement>) => {
    over.current.delete(event.pointerId);
    if (over.current.size || !held.current) return;
    held.current.release();
    held.current = null;
    draw((n) => n + 1);
  };
  return {
    layout: active?.layout ?? layout,
    heights: active?.heights,
    events: { onPointerEnter: enter, onPointerLeave: leave, onPointerCancel: leave },
  };
}
