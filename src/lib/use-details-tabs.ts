import { useLayoutEffect, useRef, useState, type RefObject } from "react";

import { EASE_STANDARD, MOTION_LARGE_MS } from "./motion";
import { reducedMotion } from "./phone-swipe";
import { useTabSwipe } from "./use-tab-swipe";

const PASS_PX = 40;

// SAFETY: the stage renders exactly the Settings and Memory pages, in that order.
const tabPages = (stage: HTMLElement) => [...stage.children] as [HTMLElement, HTMLElement];

/** Passes between the Settings and Memory pages, the two children of `pages`, and swipes them on a phone. True while both pages must stay up. */
export function useDetailsTabs(panel: RefObject<HTMLElement | null>, pages: RefObject<HTMLElement | null>, phone: boolean, closing: boolean, memory: boolean, show: (memory: boolean) => void): boolean {
  const [shown, setShown] = useState(memory);
  const [paging, setPaging] = useState(false);
  if (shown !== memory) {
    setShown(memory);
    setPaging(true);
  }
  const running = useRef<Animation[]>([]);
  const was = useRef(memory);

  useLayoutEffect(() => {
    if (was.current === memory || !pages.current) return;
    was.current = memory;
    const [settings, map] = tabPages(pages.current);
    const incoming = memory ? map : settings, outgoing = memory ? settings : map;
    incoming.scrollTop = 0;
    if (reducedMotion() || !incoming.animate) { setPaging(false); return; }
    if (phone && running.current.length) { for (const each of running.current) each.reverse(); return; }
    for (const each of running.current) each.cancel();
    const sign = memory ? 1 : -1;
    const pass = { duration: MOTION_LARGE_MS, easing: EASE_STANDARD, fill: "both" } as const;
    const from = { transform: `translate3d(${sign * PASS_PX}px, 0, 0)`, opacity: 0 };
    // waits past the outgoing page's 0.5, plus the frame it starts late, so the two never show together
    const moving = [incoming.animate(phone ? [from, { ...from, offset: 0.6 }, { transform: "none", opacity: 1 }] : [from, { transform: "none", opacity: 1 }], pass)];
    running.current = moving;
    void moving[0]!.finished.then(() => setPaging(false), () => undefined);
    // a wide window's cover fades the outgoing page itself; a frame late, so the commit that mounts the map doesn't also promote this page
    if (phone) requestAnimationFrame(() => {
      if (running.current === moving) moving.push(outgoing.animate([{ transform: "none", opacity: 1 }, { opacity: 0, offset: 0.5 }, { transform: `translate3d(${-sign * PASS_PX}px, 0, 0)`, opacity: 0 }], pass));
    });
  }, [memory]);

  // after the commit that hides the outgoing page, so it never flashes back at rest
  useLayoutEffect(() => {
    if (paging || !pages.current) return;
    for (const each of running.current) each.cancel();
    running.current = [];
  }, [paging]);

  useTabSwipe(panel, phone && !closing ? memory ? "memory" : "settings" : null, step => {
    if (!pages.current || step !== (memory ? -1 : 1)) return;
    const [settings, map] = tabPages(pages.current);
    const next = memory ? settings : map;
    return { page: memory ? map : settings, next, open: () => {
      next.scrollTop = 0;
      was.current = !memory;
      setShown(!memory);
      show(!memory);
    } };
  }, setPaging);

  return phone && paging;
}
