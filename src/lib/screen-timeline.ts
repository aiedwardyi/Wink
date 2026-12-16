import { chatMessageId } from "./chat-message-id";

type Row = { kind: string; message?: { id: string } };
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
  const cancel = () => cancelAnimationFrame(frame);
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
        // The minimap checks this synchronously before scrollToIndex. A rail
        // jump should skip the animation through every intervening screen.
        const media = view.matchMedia;
        view.matchMedia = query => media.call(view, query === "(prefers-reduced-motion: reduce)" ? "all" : query);
        try {
          select({ rowIndex: index });
        } finally {
          view.matchMedia = media;
        }
        if (requested) align(rows[index]!.message!.id);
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
  // The virtual list estimates new row heights until the target is painted.
  function align(target: string) {
    const selector = `[data-message-id="${CSS.escape(target)}"]`;
    let stable = 0;
    let attempts = 0;
    function check() {
      if (list.ownerDocument.documentElement.inert) return;
      const row = list.querySelector(selector);
      if (row) {
        const y = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
        if (y < 0 || y > 2 * targetOffset) {
          list.scrollTop += y - targetOffset;
          stable = 0;
        } else if (++stable === 6) return;
      }
      if (++attempts < 20) frame = requestAnimationFrame(check);
    }
    frame = requestAnimationFrame(check);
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
  list.ownerDocument.winkLatest = latest;
  return { jump, latest, current, messageId, cancel };
}
