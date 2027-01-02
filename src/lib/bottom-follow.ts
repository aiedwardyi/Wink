/** Subpixel slack for "at the rest position" - not a magnet zone. Handles
 * high-DPI fractional scaling without creating a wide snap zone. */
export const BOTTOM_FOLLOW_THRESHOLD = 16;
/** A phone chat a finger scrolled this far off its end is being read, until it is back this close. */
export const FINGER_LEAVES_BOTTOM = 4;

const followScrollTops = new WeakMap<HTMLElement, number>();
const keyScrollTops = new WeakMap<HTMLElement, number>();
const followScrollEvents = new WeakSet<Event>();
/** A chat under a finger, and whether its way to the end waits for the lift. */
const touchHeld = new WeakMap<HTMLElement, boolean>();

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
export function holdFollowForTouch(el: HTMLElement, event: TouchEvent, lifted: (waited: boolean) => void): void {
  keyScrollTops.delete(el);
  const target = event.target ?? el;
  const lift = () => {
    target.removeEventListener("touchend", lift);
    target.removeEventListener("touchcancel", lift);
    const waited = touchHeld.get(el) === true;
    touchHeld.delete(el);
    lifted(waited);
  };
  touchHeld.set(el, false);
  target.addEventListener("touchend", lift);
  target.addEventListener("touchcancel", lift);
}

/** Less than this in one turn of the wheel is a brush of the hand, or the up in a sideways swipe. */
const WHEEL_SLACK = 8;
const WHEEL_PAUSE_MS = 200;
/** A turn has glided out by then, on a busy PC too. */
const WHEEL_GLIDE_MS = 3000;
const wheelTurns = new WeakMap<HTMLElement, { at: number; up: number; turn: number; top: number; off: number }>();

/** Whether a wheel turned up takes the chat itself off its end, in one go or by small turns that add up. A box in a row scrolls first; the chat moves once that box is at its top. */
export function wheelLeavesBottom(el: HTMLElement, event: WheelEvent): boolean {
  // a menu opened from a row sits outside the chat, but React still sends its wheel here
  const { target } = event;
  if (!(target instanceof Element) || !el.contains(target)) return false;
  keyScrollTops.delete(el);
  const turn = -event.deltaY * (event.deltaMode ? 16 : 1);
  // a sideways swipe is no turn up, and the turns before it no longer add up
  if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
    wheelTurns.delete(el);
    stayFor(el, event.timeStamp, turn);
    return false;
  }
  for (let box = target; box !== el; box = box.parentElement!) {
    if (box.scrollTop > 0 && /auto|scroll/.test(getComputedStyle(box).overflowY)) return false;
  }
  const last = wheelTurns.get(el);
  const up = (last && event.timeStamp - last.at < WHEEL_PAUSE_MS ? last.up : 0) + turn;
  const top = el.scrollTop;
  // How far earlier turns left the chat off its end: never more than they turned, so text that comes or goes is not taken for scrolling.
  const off = last ? Math.max(0, Math.min(last.off + Math.min(last.top - top, last.turn), el.scrollHeight - el.clientHeight - top)) : 0;
  const leaves = up >= WHEEL_SLACK || off + turn >= BOTTOM_FOLLOW_THRESHOLD;
  wheelTurns.set(el, { at: event.timeStamp, up, turn: leaves ? 0 : turn, top, off: leaves ? 0 : off });
  if (!leaves) stayFor(el, event.timeStamp, turn);
  return leaves;
}

const lastScrolls = new WeakMap<HTMLElement, { top: number; height: number; viewport: number; width: number }>();
const wheelStays = new WeakMap<HTMLElement, { at: number; by: number }>();
const endStay = ({ currentTarget: el }: Event) => { if (el instanceof HTMLElement) wheelStays.delete(el); };

/** A turn that keeps the chat at its end still moves it that far, and a swipe the browser keeps level moves it not at all. */
function stayFor(el: HTMLElement, at: number, turn: number): void {
  const last = wheelStays.get(el);
  wheelStays.set(el, { at, by: Math.max(0, (last && at - last.at < WHEEL_PAUSE_MS ? last.by : 0) + turn) });
  // the scrollbar or the text is held now, and what moves is the reader's
  el.addEventListener("pointerdown", endStay, { capture: true, once: true });
}

function noteScroll(el: HTMLElement): void {
  lastScrolls.set(el, { top: el.scrollTop, height: el.scrollHeight, viewport: el.clientHeight, width: el.clientWidth });
}

/** The scrollbar and text being marked only scroll. A way up from the end is the reader's unless it is ours, the wheel or the finger was judged, or the chat got shorter. */
export function readerLeavesBottom(event: React.UIEvent<HTMLElement>): boolean {
  const el = event.currentTarget;
  const last = lastScrolls.get(el);
  noteScroll(el);
  if (!last || touchHeld.has(el) || isBottomFollowScroll(event.nativeEvent)) return false;
  const up = last.top - el.scrollTop;
  const turn = wheelStays.get(el);
  // zoomed out, a turn moves the chat further than it says
  if (turn && event.timeStamp - turn.at < WHEEL_GLIDE_MS && up <= 2 * turn.by + 1) {
    turn.by = Math.max(0, turn.by - Math.max(0, up));
    return false;
  }
  return up > 0 && el.scrollHeight >= last.height && el.clientHeight === last.viewport && el.clientWidth === last.width
    && el.scrollHeight - el.clientHeight - el.scrollTop >= BOTTOM_FOLLOW_THRESHOLD;
}

/** A control inside a row can take the key itself or pass it to the chat. Only the chat's scroll tells which. */
export function keyLeavesBottom(event: React.KeyboardEvent<HTMLElement> | React.UIEvent<HTMLElement>): boolean {
  const { currentTarget: el, target } = event;
  const before = keyScrollTops.get(el);
  if (before !== undefined) keyScrollTops.delete(el);
  if (!("key" in event)) return before !== undefined && el.scrollTop < before && el.scrollHeight - el.clientHeight > el.scrollTop;
  if (event.defaultPrevented || !(target instanceof Element) || !el.contains(target)) return false;
  if (event.key !== "PageUp" && event.key !== "Home" && event.key !== "ArrowUp" && !(event.key === " " && event.shiftKey)) return false;
  if (target === el) return true;
  keyScrollTops.set(el, el.scrollTop);
  return false;
}

const boxSize = (el: HTMLElement) => `${el.scrollHeight} ${el.clientHeight}`;
const settledSizes = new WeakMap<HTMLElement, string>();

/** The saved words took the live ones' place, and only their mark came under them: the chat keeps its place until its size changes again. */
export function settleInPlace(el: HTMLElement | null): void {
  if (el) settledSizes.set(el, boxSize(el));
}

export const underFinger = (el: HTMLElement | null) => Boolean(el && touchHeld.has(el));

export function scrollToFollowBottom(el: HTMLElement): number {
  if (touchHeld.has(el)) {
    touchHeld.set(el, true);
    return el.scrollTop;
  }
  if (settledSizes.get(el) === boxSize(el)) return el.scrollTop;
  settledSizes.delete(el);
  const previousTop = el.scrollTop;
  el.scrollTo({ top: el.scrollHeight });
  const top = el.scrollTop;
  if (top !== previousTop) followScrollTops.set(el, top);
  noteScroll(el);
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
  within = BOTTOM_FOLLOW_THRESHOLD,
}: {
  following: boolean;
  previousScrollTop: number;
  scrollTop: number;
  distanceFromBottom: number;
  within?: number;
}): boolean {
  return !following && scrollTop > previousScrollTop && distanceFromBottom < within;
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

export type TranscriptAnchor = { attribute: "data-mid" | "data-run"; id: string; top: number; line?: { range: Range; top: number } };

function rowBox(row: Element): DOMRect | undefined {
  if (row.hasAttribute("data-team-room-line")) {
    const box = row.getBoundingClientRect();
    return box.height ? box : undefined;
  }
  return [row, ...row.children].map((el) => el.getBoundingClientRect()).filter((box) => box.height > 0).at(-1);
}

/** `whole`: a row that starts in view, so one cut off at the top grows upward. */
export function captureTranscriptAnchor(el: HTMLElement | null, whole: boolean | "line" = false): TranscriptAnchor | null {
  if (!el) return null;
  const pane = el.getBoundingClientRect();
  for (const row of el.querySelectorAll("[data-mid], [data-run]")) {
    const box = rowBox(row);
    if (!box || box.bottom <= pane.top || box.top >= pane.bottom) continue;
    const attribute = row.hasAttribute("data-mid") ? "data-mid" : "data-run";
    const anchor: TranscriptAnchor = { attribute, id: row.getAttribute(attribute)!, top: box.top - pane.top };
    if (!whole || box.top >= pane.top) return anchor;
    if (whole === true) continue;
    const walk = document.createTreeWalker(row.querySelector("[data-orbit-message-content]") ?? row, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node; (node = walk.nextNode());) for (const word of node.textContent!.matchAll(/\S+/g)) {
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      const at = range.getClientRects()[0];
      if (at?.height && at.top >= pane.top - 0.5 && at.bottom <= pane.bottom) return { ...anchor, line: { range, top: at.top - pane.top } };
    }
  }
  return null;
}

export function restoreTranscriptAnchor(el: HTMLElement, anchor: TranscriptAnchor): boolean {
  const row = el.querySelector(`[${anchor.attribute}="${CSS.escape(anchor.id)}"]`);
  const line = anchor.line?.range.getClientRects()[0];
  const box = line ?? (row && rowBox(row));
  if (box) el.scrollTop += box.top - el.getBoundingClientRect().top - (line ? anchor.line!.top : anchor.top);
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
