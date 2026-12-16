import { turnMedia, turnWords } from "../../shared/turn-index";
import { chatMessageId } from "./chat-message-id";
import type { Turns } from "./turn-index";

type Row = { kind: string; message?: { id: string; role: string; text: string; createdAt: string } };
const targetOffset = 24;
type History = {
  hasMoreHistory: boolean;
  loading: boolean;
  error?: string;
  gaps?: { cursor: string; seamItemId: string }[];
  onLoadEarlier(entry?: string): void;
};

declare global {
  interface Document {
    winkLatest?: () => void;
    winkHistoryAfter?: (cursor: string) => string | null | undefined;
  }
}
type Child = { props: {
  data?: Row[];
  ListHeaderComponent?: { props: { children: ({ props: History } | null)[] } };
  items?: { rowIndex: number }[];
  currentIndex?: number | null;
  onSelect?(item: { rowIndex: number }): void;
} };

// The pinned page exposes no DOM target for an unmounted row. Read the list and
// its minimap from the same viewport render, so their row indices always agree.
function controls(list: HTMLElement) {
  type Viewport = HTMLElement & Record<string, { children?: (Child | null)[] }>;
  const viewport = list.closest<Viewport>("[data-assistant-citation-viewport]");
  if (!viewport) return;
  const key = Object.keys(viewport).find(name => name.startsWith("__reactProps$"));
  const children = key && viewport[key]?.children;
  if (!Array.isArray(children)) return;
  const rows = children.find(child => child?.props.data)?.props;
  const map = children.find(child => child?.props.onSelect && child.props.items)?.props;
  const header = rows?.ListHeaderComponent?.props.children;
  const history = header?.find(child => child?.props.onLoadEarlier)?.props;
  if (rows?.data && map?.items && map.onSelect) {
    return { rows: rows.data, items: map.items, current: map.currentIndex, select: map.onSelect, history };
  }
}

export const messageList = (doc: Document) => doc.querySelector<HTMLDivElement>(".messages-timeline-scroll");

// Keep the selected message in place as rows change height or get recycled.
type Position = { id: string; top: number; rows?: Row[]; match?: number };
const positions = new WeakMap<HTMLElement, Position>();

export function keepMessage(row: HTMLElement) {
  const list = row.closest<HTMLElement>(".messages-timeline-scroll");
  const id = row.dataset.messageId;
  if (list && id) positions.set(list, { id, top: row.getBoundingClientRect().top - list.getBoundingClientRect().top });
}

function selectRow(view: Window, select: (item: { rowIndex: number }) => void, rowIndex: number) {
  // Skip the animation through every intervening screen.
  const media = view.matchMedia;
  view.matchMedia = query => media.call(view, query === "(prefers-reduced-motion: reduce)" ? "all" : query);
  try {
    select({ rowIndex });
  } finally {
    view.matchMedia = media;
  }
}

const activeHit = (doc: Document) => doc.defaultView?.CSS.highlights?.get("t3-thread-find-active")?.values().next().value;

function maintainPosition(list: HTMLElement, finding = false) {
  const doc = list.ownerDocument;
  const view = doc.defaultView;
  const position = positions.get(list);
  if (!view || doc.documentElement.inert || (!position && !finding)) return;
  const origin = list.getBoundingClientRect().top;
  // In a long paste the hit can be several screens below the message's top.
  if (finding || position?.match != null) {
    const range = activeHit(doc);
    const row = range?.startContainer.parentElement?.closest<HTMLElement>("[data-message-id]");
    if (range instanceof view.Range && row?.dataset.messageId && list.contains(row)) {
      const match = range.getBoundingClientRect().top - origin;
      const top = row.getBoundingClientRect().top - origin;
      if (!position && match >= Math.min(96, list.scrollTop) && match < list.clientHeight) {
        positions.set(list, { id: row.dataset.messageId, top, match, rows: controls(list)?.rows });
        return;
      }
      if (position?.id === row.dataset.messageId && position.match != null) position.top = top + position.match - match;
    }
  }
  if (!position) return;
  const row = list.querySelector(`[data-message-id="${CSS.escape(position.id)}"]`);
  if (row) {
    const delta = row.getBoundingClientRect().top - origin - position.top;
    if (Math.abs(delta) >= 1) list.scrollTop += delta;
    return;
  }
  const page = controls(list);
  if (!page || page.rows === position.rows) return;
  position.rows = page.rows;
  const index = page.rows.findIndex(row => row.message?.id === position.id);
  if (index >= 0) selectRow(view, page.select, index);
}

export function watchPosition(list: HTMLElement) {
  const doc = list.ownerDocument;
  const input = new AbortController();
  let finding = false;
  let previous: AbstractRange | undefined;
  function release(event: Event) {
    positions.delete(list);
    const view = doc.defaultView!;
    finding = event.target instanceof view.Element && !!event.target.closest("[data-thread-find-bar]") &&
      !(event instanceof view.KeyboardEvent && event.key === "Escape");
    previous = finding ? activeHit(doc) : undefined;
  }
  for (const type of ["input", "wink:jump", "pointerdown", "wheel", "touchstart", "keydown"]) {
    doc.addEventListener(type, release, { capture: true, passive: true, signal: input.signal });
  }
  function update() {
    if (doc.documentElement.inert) {
      positions.delete(list);
      finding = false;
      previous = undefined;
      return;
    }
    // Find can leave the old highlight painted until the next query returns.
    if (previous && previous === activeHit(doc)) return;
    previous = undefined;
    maintainPosition(list, finding);
    if (positions.has(list)) finding = false;
  }
  const resize = new ResizeObserver(update);
  if (list.firstElementChild) resize.observe(list.firstElementChild);
  const changes = new MutationObserver(update);
  changes.observe(list, { subtree: true, childList: true, attributeFilter: ["data-message-id"] });
  changes.observe(doc.documentElement, { attributeFilter: ["inert"] });
  list.addEventListener("scroll", update, { passive: true, signal: input.signal });
  return () => {
    positions.delete(list);
    changes.disconnect();
    resize.disconnect();
    input.abort();
  };
}

export function screenTimeline(list: HTMLElement, threadId: string) {
  const ids = new Map<string, string>();
  // The list asks for a gap by its newer edge. When reading down from the older
  // side, keep the last row as the seam so the list can extend that side first.
  list.ownerDocument.winkHistoryAfter = cursor => {
    const page = controls(list);
    const gap = page?.history?.gaps?.find(gap => gap.cursor === cursor);
    if (!page || !gap) return;
    const at = page.rows.findIndex(row => row.message?.id === gap.seamItemId);
    let previous = at - 1;
    while (previous >= 0 && !page.rows[previous]?.message) previous--;
    const after = page.rows[previous]?.message?.id;
    if (!after?.startsWith("saved-")) return;
    // A programmatic jump crosses unrelated gaps. Only fill the one
    // approached from the reader's current window.
    const origin = list.getBoundingClientRect().top;
    const first = [...list.querySelectorAll<HTMLElement>("[data-message-role][data-message-id]")].find(row => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > origin && bounds.top < origin + list.clientHeight;
    });
    const index = first && page.rows.findIndex(row => row.message?.id === first.dataset.messageId);
    if (index == null || index < 0 || Math.abs(at - index) > 40 || list.scrollHeight - list.scrollTop <= list.clientHeight + 1) return null;
    if (index < at) {
      preservePosition();
      return after;
    }
  };
  // Gap loads normally prepend rows. When appending below the reader, undo
  // only the list's height compensation, keeping concurrent wheel movement.
  function preservePosition() {
    const height = list.scrollHeight;
    let top = list.scrollTop;
    const until = performance.now() + 2500;
    function check() {
      const growth = list.scrollHeight - height;
      if (growth > 100 && list.scrollTop - top > growth * .5) {
        list.scrollTop = top;
        return;
      }
      top = list.scrollTop;
      if (list.isConnected && performance.now() < until && controls(list)?.history?.loading) requestAnimationFrame(check);
    }
    requestAnimationFrame(check);
  }
  function messageId(id: string) {
    const linked = list.ownerDocument.winkRows?.get(id)?.id;
    if (linked) return linked;
    let saved = ids.get(id);
    if (!saved) ids.set(id, saved = chatMessageId(threadId, id));
    return saved;
  }

  let frame = 0;
  function cancel() {
    cancelAnimationFrame(frame);
    positions.delete(list);
  }
  function jump(id: string) {
    cancel();
    const until = performance.now() + 2500;
    let requested = false;
    let positioned = false;
    function seek() {
      const page = controls(list);
      const view = list.ownerDocument.defaultView;
      if (!page || !view || list.ownerDocument.documentElement.inert) return;
      const { rows, select, history } = page;
      const index = rows.findIndex(row => row.kind === "message" && row.message && messageId(row.message.id) === id);
      if (index >= 0) {
        // Prepending a page restores its old scroll anchor during layout.
        // Let that commit before selecting the newly available row.
        if (requested && (!positioned || history?.loading && performance.now() < until)) {
          positioned = true;
          frame = requestAnimationFrame(seek);
          return;
        }
        selectRow(view, select, index);
        positions.set(list, { id: rows[index]!.message!.id, top: targetOffset, rows });
        maintainPosition(list);
        return;
      }
      if (!history || (!history.hasMoreHistory && !history.gaps?.length) || history.error || performance.now() >= until) return;
      if (!history.loading && !requested) {
        requested = true;
        let entry = "saved-" + id;
        for (const [key, row] of list.ownerDocument.winkRows ?? []) {
          if (row.id === id) { entry = key; break; }
        }
        history.onLoadEarlier(entry);
      }
      frame = requestAnimationFrame(seek);
    }
    seek();
  }
  function latest() {
    cancel();
    const button = list.ownerDocument.querySelector<HTMLElement>("[data-scroll-to-end]");
    list.scrollTop = list.scrollHeight;
    button?.click();
  }
  function current() {
    // The first row stays pinned in the DOM even thousands of pixels away.
    const origin = list.getBoundingClientRect().top;
    let nearest = -Infinity;
    let user: string | undefined;
    for (const row of list.querySelectorAll<HTMLElement>('[data-message-role="user"][data-message-id]')) {
      const { top, bottom, height } = row.getBoundingClientRect();
      if (height && bottom >= origin - targetOffset && top <= origin + 2 * targetOffset && top > nearest) {
        nearest = top;
        user = row.dataset.messageId;
      }
    }
    if (user) return messageId(user);
    const page = controls(list);
    if (!page || page.current == null) return;
    const item = page.items[page.current];
    const id = item && page.rows[item.rowIndex]?.message?.id;
    return id && messageId(id);
  }
  // The mounted page has recent prompts even when the live list ends in tool rows.
  function preview(): Turns {
    const result: Turns = { ids: [], at: [], words: [], media: [], first: null, version: 0, seen: { count: 0 }, stale: false };
    for (const { message } of controls(list)?.rows ?? []) {
      if (message?.role !== "user") continue;
      result.ids.push(messageId(message.id));
      result.at.push(Date.parse(message.createdAt));
      result.words.push(turnWords(message.text ?? ""));
      result.media.push(turnMedia(message.text ?? ""));
    }
    return result;
  }
  list.ownerDocument.winkLatest = latest;
  return { jump, latest, current, messageId, cancel, preview };
}
