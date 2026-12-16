/** Subpixel slack for "at the rest position" - not a magnet zone. Handles
 * high-DPI fractional scaling without creating a wide snap zone. */
export const BOTTOM_FOLLOW_THRESHOLD = 16;

const followScrollTops = new WeakMap<HTMLElement, number>();
const followScrollEvents = new WeakSet<Event>();
const touchHeld = new WeakSet<HTMLElement>();

/** Bubbles from a box opening in place: following the bottom would push it out of view. */
export const STOP_FOLLOW_EVENT = "orbit:stop-follow";
/** Sent to the chat once the reader scrolls or that box closes: older rows held until then may load. */
export const REVEALED_EVENT = "orbit:revealed";

export function onStopFollow(el: HTMLElement | null, stop: () => void, revealed: () => void): () => void {
  el?.addEventListener(STOP_FOLLOW_EVENT, stop);
  el?.addEventListener(REVEALED_EVENT, revealed);
  return () => {
    el?.removeEventListener(STOP_FOLLOW_EVENT, stop);
    el?.removeEventListener(REVEALED_EVENT, revealed);
  };
}

/** Only the finger moves a touched chat. The lift is heard on the touch's own target: a row re-rendered under the finger still gets its touchend. */
export function holdFollowForTouch(el: HTMLElement, event: TouchEvent, lifted: () => void): void {
  const target = event.target ?? el;
  const lift = () => {
    target.removeEventListener("touchend", lift);
    target.removeEventListener("touchcancel", lift);
    touchHeld.delete(el);
    lifted();
  };
  touchHeld.add(el);
  target.addEventListener("touchend", lift);
  target.addEventListener("touchcancel", lift);
}

export function scrollToFollowBottom(el: HTMLElement): number {
  if (touchHeld.has(el)) return el.scrollTop;
  const previousTop = el.scrollTop;
  el.scrollTo({ top: el.scrollHeight });
  const top = el.scrollTop;
  if (top !== previousTop) followScrollTops.set(el, top);
  return top;
}

export function isBottomFollowScroll(event: Event): boolean {
  if (followScrollEvents.has(event)) return true;
  const el = event.target;
  if (!(el instanceof HTMLElement)) return false;
  const top = followScrollTops.get(el);
  followScrollTops.delete(el);
  if (top !== el.scrollTop) return false;
  followScrollEvents.add(event);
  return true;
}

/**
 * Resume automatic bottom-follow only when the reader is already at the
 * rest position and still moving toward it. Re-pinning must not imply a
 * snap; the scroll effect follows new content, it does not yank the viewport.
 */
export function shouldResumeBottomFollow({
  following,
  previousScrollTop,
  scrollTop,
  distanceFromBottom,
}: {
  following: boolean;
  previousScrollTop: number;
  scrollTop: number;
  distanceFromBottom: number;
}): boolean {
  return !following && scrollTop > previousScrollTop && distanceFromBottom < BOTTOM_FOLLOW_THRESHOLD;
}

type ScrollBox = Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">;

export type TranscriptScroll = Pick<HTMLElement, "scrollHeight" | "scrollTop">;

export function captureTranscriptScroll(el: TranscriptScroll | null): TranscriptScroll | null {
  return el ? { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop } : null;
}

export function restoreTranscriptScroll(el: TranscriptScroll, before: TranscriptScroll) {
  // Native anchoring may already have moved the viewport after the prepend.
  el.scrollTop = before.scrollTop + el.scrollHeight - before.scrollHeight;
}

export type TranscriptAnchor = { attribute: "data-mid" | "data-run"; id: string; top: number };

function rowBox(row: Element): DOMRect | undefined {
  if (row.hasAttribute("data-team-room-line")) {
    const box = row.getBoundingClientRect();
    return box.height ? box : undefined;
  }
  return [row, ...row.children].map((el) => el.getBoundingClientRect()).filter((box) => box.height > 0).at(-1);
}

export function captureTranscriptAnchor(el: HTMLElement | null): TranscriptAnchor | null {
  if (!el) return null;
  const pane = el.getBoundingClientRect();
  for (const row of el.querySelectorAll("[data-mid], [data-run]")) {
    const box = rowBox(row);
    if (!box || box.bottom <= pane.top || box.top >= pane.bottom) continue;
    const attribute = row.hasAttribute("data-mid") ? "data-mid" : "data-run";
    return { attribute, id: row.getAttribute(attribute)!, top: box.top - pane.top };
  }
  return null;
}

function transcriptAnchorRow(el: HTMLElement, anchor: TranscriptAnchor): Element | undefined {
  return Array.from(el.querySelectorAll(`[${anchor.attribute}]`)).find((row) => row.getAttribute(anchor.attribute) === anchor.id);
}

export function restoreTranscriptAnchor(el: HTMLElement, anchor: TranscriptAnchor): boolean {
  const row = transcriptAnchorRow(el, anchor);
  const box = row && rowBox(row);
  if (box) el.scrollTop += box.top - el.getBoundingClientRect().top - anchor.top;
  return Boolean(box);
}

export function distanceFromTranscriptEdge(el: HTMLElement): number {
  const rows = el.querySelectorAll("[data-mid], [data-run]");
  const row = rows[rows.length - 1];
  const box = row && rowBox(row);
  return box ? box.bottom - el.getBoundingClientRect().bottom : el.scrollHeight - el.scrollTop - el.clientHeight;
}

/** The newest row is under the fold, so Jump to latest has somewhere to go. `after` is what
 * follows that row (presence row, padding), which can sit under the fold while the row shows. */
export function newestBelowView(el: ScrollBox, after = 0): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight - after >= BOTTOM_FOLLOW_THRESHOLD;
}

/** Height of the transcript below its newest message row or folded run. Rows are display:contents wrappers, so their children carry the boxes. */
export function spaceAfterNewestRow(content: HTMLElement): number {
  const rows = content.querySelectorAll("[data-mid], [data-run]");
  const newest = rows[rows.length - 1];
  if (!newest) return 0;
  const bottoms = [newest, ...newest.children].map((el) => el.getBoundingClientRect()).filter((box) => box.height > 0).map((box) => box.bottom);
  return bottoms.length ? Math.max(0, content.getBoundingClientRect().bottom - Math.max(...bottoms)) : 0;
}

/** Too little to scroll back far enough to break follow; a transcript that isn't laid out (hidden, test DOM) reads 0 and never counts. */
export function transcriptUnderfilled(el: ScrollBox): boolean {
  return el.clientHeight > 0 && el.scrollHeight - el.clientHeight < BOTTOM_FOLLOW_THRESHOLD;
}
