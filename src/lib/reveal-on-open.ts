import { REVEALED_EVENT, STOP_FOLLOW_EVENT } from "./bottom-follow";
import { reducedMotion } from "./phone-swipe";

/** Ref for a box that opens under its button: scrolls it into view once it mounts, a no-op when it already shows. */
export function revealOnOpen(node: HTMLElement | null): void {
  node?.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "instant" : "smooth" });
}

/** Calls `aim` each time the box changes size, until the reader scrolls `view` or the box closes; `done` runs then. */
function whileOpen(node: HTMLElement, view: HTMLElement, aim: () => void, done?: () => void): () => void {
  let held = true, reading = false;
  const release = () => {
    if (!held) return;
    held = false;
    sized.disconnect();
    for (const [target, type, on] of listeners) target.removeEventListener(type, on, { capture: true });
    done?.();
  };
  const read = () => (reading = true), rest = () => (reading = false), doc = view.ownerDocument;
  // only a scroll during the reader's gesture hands the view back: focus, layout and a swipe an inner scroller takes do not
  const listeners: [EventTarget, string, (e: Event) => void][] = [
    [doc, "wheel", read], [doc, "touchmove", read], [doc, "pointerdown", read], [doc, "keydown", read],
    [doc, "touchend", rest], [doc, "touchcancel", rest], [doc, "pointerup", rest],
    [view, "scroll", (e) => e.target === view && reading && release()],
  ];
  const sized = new ResizeObserver(aim);
  for (const [target, type, on] of listeners) target.addEventListener(type, on, { capture: true, passive: true });
  sized.observe(node);
  return release;
}

/** Ref for a box around a button and the Fold it opens, in a pane that scrolls: the pane moves as one with the fold until all of
 * the box shows, its top at most at the pane's top, and does so again when the box grows. */
export function revealInPane(node: HTMLElement | null): (() => void) | undefined {
  const pane = node?.closest<HTMLElement>(".overflow-y-auto");
  if (!node || !pane) return;
  let left = 1; // the share of the fold still to open
  let seen = false; // one opened from afar comes in from below the edge, one left behind later stays put
  return whileOpen(node, pane, () => {
    const fold = node.querySelector<HTMLElement>("[data-fold]"), full = fold?.firstElementChild?.scrollHeight;
    if (!fold || !full) return;
    const opening = fold.dataset.fold === "opening", was = left;
    const hidden = opening ? full - fold.clientHeight : 0;
    left = hidden / full;
    const box = node.getBoundingClientRect(), view = pane.getBoundingClientRect();
    const by = Math.min(box.bottom + hidden - view.bottom, box.top - view.top - (parseFloat(getComputedStyle(pane).scrollPaddingTop) || 0));
    if (by < 1 || (seen && box.top > view.bottom)) return;
    seen ||= box.top <= view.bottom;
    pane.scrollBy({ top: by * (1 - (was && left / was)), behavior: opening || reducedMotion() ? "instant" : "smooth" });
  });
}

/** Ref for a box that opens under its button in a chat: the chat stops following its newest row and holds older rows until the
 * reader scrolls or the box closes, and the first time the box runs past the chat's edge, its top scrolls to the chat's top. */
export function revealInChat(node: HTMLElement | null): (() => void) | undefined {
  const chat = node?.closest<HTMLElement>("[data-orbit-transcript]");
  if (!node || !chat) return;
  node.dispatchEvent(new Event(STOP_FOLLOW_EVENT, { bubbles: true }));
  let aiming = false, landed = false;
  const land = (e: Event) => { if (e.target === chat) landed = aiming; };
  chat.addEventListener("scrollend", land, { capture: true, passive: true });
  // The box grows as its view loads, and a smooth scroll stops at the room there was when it began: re-aim until it lands.
  // Landed, it keeps its bottom in view at once, as a followed newest row does, but only while its top shows: a box left behind stays put.
  return whileOpen(node, chat, () => {
    const box = node.getBoundingClientRect(), view = chat.getBoundingClientRect();
    if (!box.height || (box.top >= view.top && box.bottom <= view.bottom)) return;
    if (landed && (box.top < view.top - 1 || box.top > view.bottom)) return;
    const top = Math.min(chat.scrollTop + box.top - view.top, chat.scrollHeight - chat.clientHeight);
    if (Math.abs(top - chat.scrollTop) < 1) return;
    aiming = true;
    chat.scrollTo({ top, behavior: landed || reducedMotion() ? "instant" : "smooth" });
  }, () => {
    chat.removeEventListener("scrollend", land, { capture: true });
    // Older rows loading right after landing shift the scroll by the bottom, which reads as the reader resuming follow.
    chat.dispatchEvent(new Event(REVEALED_EVENT));
  });
}
