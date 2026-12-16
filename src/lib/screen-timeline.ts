import { chatMessageId } from "./chat-message-id";

type Row = { kind: string; message?: { id: string } };
const targetOffset = 24;
type History = { hasMoreHistory: boolean; loading: boolean; error?: string; onLoadEarlier(): void };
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
    const until = performance.now() + 30000;
    let requested: string | undefined;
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
        if (requested && !positioned) {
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
      if (!history?.hasMoreHistory || history.error || performance.now() >= until) return;
      const first = rows.find(row => row.message)?.message?.id;
      if (!history.loading && first !== requested) {
        requested = first;
        history.onLoadEarlier();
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
      const row = list.querySelector(selector);
      if (row) {
        const y = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
        if (y < 0 || y > 2 * targetOffset) {
          list.scrollTop += y - targetOffset;
          stable = 0;
        } else if (++stable === 3) return;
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
  return { jump, latest, current, messageId, cancel };
}
